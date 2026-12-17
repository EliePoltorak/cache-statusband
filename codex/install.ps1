#Requires -Version 7.2
[CmdletBinding()]
param(
  [string]$CodexHome = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $(if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }) ".codex" }),
  [string]$SeatFile,
  [switch]$SkipCliLink,
  [switch]$KeepExistingFooter,
  # The commit this install must be of: the update notice names it, and the installer refuses
  # (before any change) when the checkout is not clean at exactly that commit.
  [string]$ExpectRevision,
  # Internal: the notice launcher already owns the checkout guard and holds it until this exits.
  [string]$CheckoutGuardToken
)

$ErrorActionPreference = "Stop"
# A profile or caller may set this to $true, which would turn every non-zero exit from Codex
# or npm into a terminating error. The installer reads those exit codes itself.
$PSNativeCommandUseErrorActionPreference = $false

# The installer calls .NET methods and compiles a small native call, neither of which
# PowerShell's Constrained Language Mode allows; stop before anything is touched.
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  throw "install.ps1 needs PowerShell's FullLanguage mode, but this session is in $($ExecutionContext.SessionState.LanguageMode) mode. Nothing was changed. Run the installer from a session that allows FullLanguage."
}

# A relative -CodexHome follows the PowerShell location, not the process working
# directory that Codex and Node would later see.
$CodexHome = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($CodexHome)

# A backup folder name that no earlier run can have used, even within the same second.
function New-BackupFolder([string]$Name) {
  $unique = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8)
  $path = Join-Path (Join-Path $CodexHome "backups") "$Name-$unique"
  if (Test-Path -LiteralPath $path) { throw "Backup folder already exists: $path" }
  New-Item -ItemType Directory -Force -Path $path | Out-Null
  return $path
}

# Writes a copy of a configuration file that is no more readable than the original. A new file
# only inherits its folder's access list, so a config.toml locked down more tightly than its folder
# would be readable through a backup or validation copy. The file is created empty, the original's
# access list (Windows) or mode (elsewhere, where .NET offers it) is put on it, and only then are the
# contents written. If the permissions cannot be copied, nothing is written and the error stops the
# install.
# Puts $From's access list (Windows; its DACL, not its owner) or mode (elsewhere, where .NET offers
# it) on $Path. Throws if that fails.
function Copy-FilePermissions([string]$Path, [string]$From) {
  if (-not $From -or -not (Test-Path -LiteralPath $From -PathType Leaf)) { return }
  if ($IsWindows) {
    $acl = Get-Acl -LiteralPath $Path
    $acl.SetSecurityDescriptorSddlForm((Get-Acl -LiteralPath $From).GetSecurityDescriptorSddlForm("Access"), "Access")
    Set-Acl -LiteralPath $Path -AclObject $acl
  } elseif ([IO.File].GetMethod("SetUnixFileMode", [type[]]@([string], [IO.UnixFileMode]))) {
    [IO.File]::SetUnixFileMode($Path, [IO.File]::GetUnixFileMode($From))
  }
}

function Write-RestrictedCopy([string]$Path, [byte[]]$Bytes, [string]$PermissionsFrom) {
  [IO.File]::WriteAllBytes($Path, [byte[]]@())
  try {
    Copy-FilePermissions $Path $PermissionsFrom
  } catch {
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    throw "Could not give the copy at $Path the permissions of $PermissionsFrom, so nothing was copied: $($_.Exception.Message)"
  }
  [IO.File]::WriteAllBytes($Path, $Bytes)
}

# Replaces $Destination with $Source in one step, so a reader opening $Destination at any
# moment finds the old file or the new one and never a missing file. On Windows that is an
# atomic replace (MoveFileEx with MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
# PowerShell's Move-Item -Force deletes the destination first, and a reader in that gap gets
# "file not found" (measured). Elsewhere a rename already replaces atomically. When the
# native call cannot be compiled it falls back to Move-Item -Force and says once that the
# replace is then not atomic.
# On Windows an EXISTING destination keeps its own access list: the source is a new file that only
# inherits its folder's, so an explicit per-file ACE on the destination would be lost by the replace.
# The destination's access list (its DACL, not its owner) is copied onto the source first; if that
# fails it warns and the replace goes ahead. ([IO.File]::Replace would keep the destination's
# attributes but leaves a window in which the file is missing, measured in round 8.)
$script:nativeMoveWarned = $false
function Move-FileOverExisting([string]$Source, [string]$Destination, [switch]$KeepSourcePermissions) {
  if (-not $IsWindows) {
    Move-Item -LiteralPath $Source -Destination $Destination -Force
    return
  }
  # -KeepSourcePermissions: the source was written by Write-RestrictedCopy and already carries the
  # permissions it should have; the destination's may be broader (Codex rewrites config.toml).
  if (-not $KeepSourcePermissions -and (Test-Path -LiteralPath $Destination -PathType Leaf)) {
    try {
      $acl = Get-Acl -LiteralPath $Source
      $acl.SetSecurityDescriptorSddlForm((Get-Acl -LiteralPath $Destination).GetSecurityDescriptorSddlForm("Access"), "Access")
      Set-Acl -LiteralPath $Source -AclObject $acl
    } catch {
      Write-Warning "Could not copy the access permissions of $Destination onto its replacement ($($_.Exception.Message)); the replacement has the permissions of its folder."
    }
  }
  try {
    if (-not ('CacheStatusband.NativeMove' -as [type])) {
      Add-Type -Namespace CacheStatusband -Name NativeMove -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
private static extern bool MoveFileExW(string existing, string replacement, uint flags);
public static void Replace(string source, string destination) {
  for (int attempt = 1; ; attempt++) {
    if (MoveFileExW(source, destination, 0x1 | 0x8)) { return; }
    int error = System.Runtime.InteropServices.Marshal.GetLastWin32Error();
    // 5 = access denied, 32 = sharing violation: another program (a scanner, a reader that
    // did not allow the replace) briefly has the file open. Try again shortly.
    if ((error == 5 || error == 32) && attempt < 10) { System.Threading.Thread.Sleep(50); continue; }
    throw new System.ComponentModel.Win32Exception(error, "Could not replace " + destination);
  }
}
'@
    }
  } catch {
    if (-not $script:nativeMoveWarned) {
      $script:nativeMoveWarned = $true
      Write-Warning "Could not set up an atomic file replace ($($_.Exception.Message)); replacing files with Move-Item -Force instead, which is not atomic: a program opening the file at that very moment could briefly find it missing."
    }
    Move-Item -LiteralPath $Source -Destination $Destination -Force
    return
  }
  [CacheStatusband.NativeMove]::Replace($Source, $Destination)
}

# A refusal from Resolve-ReplaceTarget. Before Codex has registered the plugin nothing has been
# changed; found after registration it must say that fact first instead (see New-ConfigRefusal).
function New-ReplaceRefusal([string]$Problem, [string]$Advice) {
  if ($script:ConfigRefusalAfterRegistration) { return "$afterRegistrationNotice $Problem $Advice" }
  return "$Problem Nothing was changed. $Advice"
}

# The path a replacement of $Path must be made at. A plain file is itself. A symbolic link
# resolves to the file it points at, so the replacement lands on that file and the link stays
# a link (replacing the link itself would turn it into a regular file and leave the original
# it pointed at behind). Refused, each with its own message: a link whose target is missing, a
# circular or otherwise unfollowable chain of links, a link to a folder, a plain folder, and a
# hard link, whether it is the file itself or what a symbolic link points at (a replacement
# would give this name new content and leave every other name for the old file with the old
# content). Before Codex has registered the plugin a refusal changes nothing and says so; found
# after registration it leads with the "already registered" sentence instead (see
# New-ReplaceRefusal).
function Resolve-ReplaceTarget([string]$Path, [string]$What) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return $Path }
  $final = $Path
  if ($item.PSIsContainer -and $item.LinkType -ne "SymbolicLink") {
    throw (New-ReplaceRefusal "$What ($Path) is a folder, not a file." "Remove or rename the folder and run the installer again.")
  }
  if ($item.LinkType -eq "SymbolicLink") {
    $target = $null
    try {
      $target = [IO.File]::ResolveLinkTarget($Path, $true)
    } catch {
      # A circular chain of links (or one that cannot be followed) has no final target.
      throw (New-ReplaceRefusal "$What ($Path) is a symbolic link that cannot be followed ($($_.Exception.Message))." "Fix or remove the link and run the installer again.")
    }
    if ($target -and (Test-Path -LiteralPath $target.FullName -PathType Container)) {
      throw (New-ReplaceRefusal "$What ($Path) is a symbolic link to the folder $($target.FullName), not to a file." "Fix or remove the link and run the installer again.")
    }
    if ($target) {
      if (-not $target.Exists) {
        throw (New-ReplaceRefusal "$What ($Path) is a symbolic link to $($target.FullName), which does not exist." "Fix or remove the link and run the installer again.")
      }
      $final = $target.FullName
      $item = Get-Item -LiteralPath $final -Force -ErrorAction SilentlyContinue
    }
  }
  if ($item -and $item.LinkType -eq "HardLink") {
    throw (New-ReplaceRefusal "$What ($final) is a hard link, so it has more than one name. Replacing it would leave the other names with the old content." "Replace it with a regular file (or keep only the name you edit) and run the installer again.")
  }
  return $final
}

# Writes $Bytes to $Path through a temporary file beside it and one atomic replace
# (Move-FileOverExisting); a symbolic link is replaced at its target, so it stays a link.
function Write-FileBytesAtomically([string]$Path, [string]$What, [byte[]]$Bytes) {
  $target = Resolve-ReplaceTarget $Path $What
  $candidate = Join-Path (Split-Path -Parent $target) (".$(Split-Path -Leaf $target).cache-statusband-" + [guid]::NewGuid().ToString("N") + ".tmp")
  try {
    Write-RestrictedCopy $candidate $Bytes $(if (Test-Path -LiteralPath $target -PathType Leaf) { $target } else { $null })
    Move-FileOverExisting $candidate $target -KeepSourcePermissions
  } finally {
    if (Test-Path -LiteralPath $candidate) { Remove-Item -LiteralPath $candidate -Force }
  }
}

# The `source` of [marketplaces.<Name>] in config.toml text, or $null when there is no such
# table or its source cannot be read as a plain string. Codex writes a local source as a
# literal string, with a \\?\ prefix on Windows.
function Get-RegisteredMarketplaceSource([AllowNull()][string]$Text, [string]$Name) {
  if ($null -eq $Text) { return $null }
  $escaped = [Regex]::Escape($Name)
  $single = [string][char]39
  $headerPattern = '^\s*\[\s*marketplaces\s*\.\s*(?:' + $escaped + '|"' + $escaped + '"|' + $single + $escaped + $single + ')\s*\]\s*(?:#.*)?$'
  $sourcePattern = '^\s*source\s*=\s*(?:' + $single + '([^' + $single + ']*)' + $single + '|"((?:[^"\\]|\\.)*)")'
  $inSection = $false
  foreach ($line in ($Text -split "`r?`n")) {
    if ($line -match '^\s*\[') { $inSection = $line -cmatch $headerPattern; continue }
    if ($inSection -and $line -cmatch $sourcePattern) {
      if ($Matches.ContainsKey(1)) { return $Matches[1] }
      return ($Matches[2] -replace '\\(.)', '$1')
    }
  }
  return $null
}

# The text of a file, or $null when there is none; and whether two such readings are the same.
# A symbolic link whose target is missing, a circular chain of links, and a folder (or a link
# to one) hold no text either: they read as $null here, and Resolve-ReplaceTarget gives each its
# own refusal when the install reaches a replace.
function Read-TextOrNull([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if ($item -and $item.PSIsContainer -and $item.LinkType -ne "SymbolicLink") { return $null }
  if ($item -and $item.LinkType -eq "SymbolicLink") {
    try {
      $target = [IO.File]::ResolveLinkTarget($Path, $true)
    } catch {
      return $null
    }
    if ($target -and (Test-Path -LiteralPath $target.FullName -PathType Container)) { return $null }
    if ($target -and -not $target.Exists) { return $null }
  }
  return [IO.File]::ReadAllText($Path)
}
function Test-SameText([AllowNull()][string]$A, [AllowNull()][string]$B) {
  if ($null -eq $A -or $null -eq $B) { return ($null -eq $A -and $null -eq $B) }
  return $A -ceq $B
}

# True once Codex has registered the plugin: a config.toml refusal found from then on must not
# say that nothing was installed or registered.
$script:ConfigRefusalAfterRegistration = $false
$afterRegistrationNotice = "Codex had already registered the plugin when this was found, so the install stopped part-way; see the warning above for what was done with config.toml."

function New-ConfigRefusal([string]$Problem, [string]$Advice) {
  if ($script:ConfigRefusalAfterRegistration) { return "$afterRegistrationNotice $Problem $Advice" }
  return "$Problem Nothing was installed or registered, and config.toml was not changed. $Advice"
}

function Set-TomlKey {
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
    [Parameter(Mandatory)][string]$Section,
    [Parameter(Mandatory)][string]$Key,
    [Parameter(Mandatory)][string]$Value
  )

  if ($Text.Contains("'''") -or $Text.Contains('"""')) {
    throw (New-ConfigRefusal "Cannot safely edit config.toml because it contains a TOML multi-line string (written with three quote marks in a row)." "Remove the multi-line string or rewrite it as a single-line string, then run the installer again.")
  }

  $lines = [Collections.Generic.List[string]]::new()
  foreach ($line in ($Text -split "`r?`n")) { $lines.Add($line) }
  while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq "") { $lines.RemoveAt($lines.Count - 1) }
  # A byte-order mark is not whitespace, so left on the first line it would hide a header
  # there from every pattern below and the section would be added a second time.
  if ($lines.Count -gt 0 -and $lines[0].Length -gt 0 -and $lines[0][0] -eq [char]0xFEFF) { $lines[0] = $lines[0].Substring(1) }

  # How deep in brackets each line STARTS: a line inside a multi-line array (such as a
  # nested array's "[1, 2]," line) is a value, never a table header or a top-level key.
  $startDepth = [int[]]::new($lines.Count)
  $depth = 0
  for ($i = 0; $i -lt $lines.Count; $i += 1) {
    $startDepth[$i] = $depth
    $depth = [Math]::Max(0, $depth + (Get-TomlBracketDelta -Line $lines[$i]))
  }

  # A table written some other way than a plain [Section] header (dotted keys or an inline
  # table at the top level, a quoted header) would make the [Section] we append a duplicate
  # table, which Codex rejects. Refuse rather than guess how to merge into it.
  $sectionName = '(?:' + [Regex]::Escape($Section) + '|"' + [Regex]::Escape($Section) + '"|''' + [Regex]::Escape($Section) + ''')'
  $quotedHeaderPattern = '^\s*\[\s*["'']' + [Regex]::Escape($Section) + '["'']\s*\]'
  $topLevelPattern = '^\s*' + $sectionName + '\s*(?:\.|=)'
  $skipHint = if ($Section -eq "tui") { ", or rerun with -KeepExistingFooter to skip the footer edit" } else { "" }
  $inRootTable = $true
  for ($i = 0; $i -lt $lines.Count; $i += 1) {
    $line = $lines[$i]
    if ($startDepth[$i] -gt 0) { continue }
    if ($line -cmatch $quotedHeaderPattern) {
      throw "config.toml defines [$Section] with a quoted header; configure the footer and hooks manually, or rewrite it as a plain [$Section] table first$skipHint"
    }
    if ($line -match '^\s*\[') { $inRootTable = $false }
    if ($inRootTable -and $line -cmatch $topLevelPattern) {
      throw "config.toml defines the $Section table with dotted keys or an inline table; configure the footer and hooks manually, or rewrite it as a plain [$Section] table first$skipHint"
    }
  }

  # TOML table and key names are case-sensitive, so every name match below is too (-cmatch):
  # a [TUI] table is not [tui], and editing it would leave Codex's own setting unchanged.
  $header = "[$Section]"
  $sectionPattern = '^\s*\[\s*' + [Regex]::Escape($Section) + '\s*\]\s*(?:#.*)?$'
  $sectionStarts = @()
  for ($i = 0; $i -lt $lines.Count; $i += 1) {
    if ($startDepth[$i] -eq 0 -and $lines[$i] -cmatch $sectionPattern) { $sectionStarts += $i }
  }
  if ($sectionStarts.Count -gt 1) { throw "config.toml contains more than one [$Section] section" }
  $sectionStart = if ($sectionStarts.Count -eq 1) { $sectionStarts[0] } else { -1 }

  if ($sectionStart -lt 0) {
    if ($lines.Count -gt 0) { $lines.Add("") }
    $lines.Add($header)
    $lines.Add("$Key = $Value")
    return ($lines -join "`n") + "`n"
  }

  $sectionEnd = $lines.Count
  for ($i = $sectionStart + 1; $i -lt $lines.Count; $i += 1) {
    if ($startDepth[$i] -eq 0 -and $lines[$i] -match '^\s*\[{1,2}[^\]]') { $sectionEnd = $i; break }
  }
  $keyPattern = '^\s*' + [Regex]::Escape($Key) + '\s*='
  $keyLines = @()
  for ($i = $sectionStart + 1; $i -lt $sectionEnd; $i += 1) {
    if ($startDepth[$i] -eq 0 -and $lines[$i] -cmatch $keyPattern) { $keyLines += $i }
  }
  if ($keyLines.Count -gt 1) { throw "config.toml contains more than one $Key assignment in [$Section]" }
  if ($keyLines.Count -eq 1) {
    $start = $keyLines[0]
    $equals = $lines[$start].IndexOf('=')
    $end = Find-TomlValueEnd -Lines $lines -Start $start -Equals $equals -Section $Section -Key $Key
    for ($i = $end; $i -ge $start; $i -= 1) { $lines.RemoveAt($i) }
    $lines.Insert($start, "$Key = $Value")
    return ($lines -join "`n") + "`n"
  }
  $lines.Insert($sectionStart + 1, "$Key = $Value")
  return ($lines -join "`n") + "`n"
}

# Net change in bracket depth over one line: [ and ] outside strings and comments. (Multi-line
# strings are refused before this is used, so a quote never stays open past the line.)
function Get-TomlBracketDelta {
  param([Parameter(Mandatory)][AllowEmptyString()][string]$Line)

  $delta = 0
  $quote = [char]0
  $escaped = $false
  foreach ($char in $Line.ToCharArray()) {
    if ($quote -ne [char]0) {
      if ($quote -eq '"' -and $escaped) { $escaped = $false; continue }
      if ($quote -eq '"' -and $char -eq '\') { $escaped = $true; continue }
      if ($char -eq $quote) { $quote = [char]0 }
      continue
    }
    if ($char -eq '#') { break }
    if ($char -eq '"' -or $char -eq "'") { $quote = $char; continue }
    if ($char -eq '[') { $delta += 1 } elseif ($char -eq ']') { $delta -= 1 }
  }
  return $delta
}

function Find-TomlValueEnd {
  param(
    [Collections.Generic.List[string]]$Lines,
    [Parameter(Mandatory)][int]$Start,
    [Parameter(Mandatory)][int]$Equals,
    [Parameter(Mandatory)][string]$Section,
    [Parameter(Mandatory)][string]$Key
  )

  $first = $Lines[$Start].Substring($Equals + 1).TrimStart()
  if ($first -match '^(true|false)\s*(?:#.*)?$') { return $Start }
  if (-not $first.StartsWith('[')) {
    throw "Cannot safely replace [$Section].$Key because its existing value is not a boolean or array"
  }

  $depth = 0
  $seenArray = $false
  $quote = [char]0
  $escaped = $false
  for ($lineIndex = $Start; $lineIndex -lt $Lines.Count; $lineIndex += 1) {
    $line = $Lines[$lineIndex]
    $column = if ($lineIndex -eq $Start) { $Equals + 1 } else { 0 }
    for (; $column -lt $line.Length; $column += 1) {
      $char = $line[$column]
      if ($quote -ne [char]0) {
        if ($quote -eq '"' -and $escaped) { $escaped = $false; continue }
        if ($quote -eq '"' -and $char -eq '\') { $escaped = $true; continue }
        if ($char -eq $quote) { $quote = [char]0 }
        continue
      }
      if ($char -eq '#') { break }
      if ($char -eq '"' -or $char -eq "'") { $quote = $char; continue }
      if ($char -eq '[') { $depth += 1; $seenArray = $true; continue }
      if ($char -eq ']') {
        $depth -= 1
        if ($depth -lt 0) { throw "Malformed array in [$Section].$Key" }
        if ($seenArray -and $depth -eq 0) {
          $rest = $line.Substring($column + 1)
          if ($rest -notmatch '^\s*(?:#.*)?$') { throw "Unexpected text after [$Section].$Key" }
          return $lineIndex
        }
      }
    }
    if ($quote -ne [char]0) {
      throw (New-ConfigRefusal "Cannot safely replace [$Section].$Key because it contains a multi-line string, which the installer cannot edit." "Rewrite that value on one line (or remove it), then run the installer again.")
    }
  }
  throw "Unterminated array in [$Section].$Key"
}

# Codex's reason for a failed startup check: its JSON error's data.detail (else message)
# when the output holds one, otherwise the output itself minus "WARNING:" lines; only then
# shortened to 500 characters.
function Get-CodexFailureDetail {
  param([AllowNull()]$Output)

  $lines = @(@($Output) | ForEach-Object { "$_" } | Where-Object { $_ -notmatch '^\s*WARNING:' })
  foreach ($line in $lines) {
    if ($line -notmatch '^\s*\{') { continue }
    try {
      $parsed = $line | ConvertFrom-Json -ErrorAction Stop
      $reason = if ($parsed.error.data.detail) { [string]$parsed.error.data.detail } elseif ($parsed.error.message) { [string]$parsed.error.message } else { "" }
      if ($reason.Trim()) { return ($reason.Trim() -replace '\s+', ' ') }
    } catch { }
  }
  $detail = (($lines | Out-String).Trim() -replace '\s+', ' ')
  if ($detail.Length -gt 500) { $detail = $detail.Substring(0, 500) }
  return $detail
}

# Runs Codex's startup config check on $Text in a throwaway CODEX_HOME: strict
# (--strict-config, which also rejects unknown keys) or plain. Returns Passed, CouldNotRun
# (the check itself did not run: spawn failure or Codex does not know the flag, which says
# nothing about the config) and Detail (Codex's reason).
function Test-CodexConfig {
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
    [Parameter(Mandatory)][string]$CodexCommand,
    [switch]$Strict
  )

  $validationHome = Join-Path ([IO.Path]::GetTempPath()) ("cache-statusband-config-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $validationHome | Out-Null
  $previousCodexHome = $env:CODEX_HOME
  $previousNoCurrentFolder = $env:NoDefaultCurrentDirectoryInExePath
  try {
    # Codex's own registration rewrites config.toml and drops an explicit permission entry, so once
    # the backup exists it, not the live file, carries the original file's permissions.
    $backupCopy = Get-Variable -Name backupConfig -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $permissionSource = if ($backupCopy) { $backupCopy } else { Get-Variable -Name configPath -Scope Script -ValueOnly -ErrorAction SilentlyContinue }
    Write-RestrictedCopy (Join-Path $validationHome "config.toml") ([Text.UTF8Encoding]::new($false).GetBytes($Text)) $permissionSource
    $env:CODEX_HOME = $validationHome
    # npm's codex.cmd runs a bare "node", which cmd.exe would look for in the current PowerShell location first.
    $env:NoDefaultCurrentDirectoryInExePath = "1"
    try {
      $checkArguments = @("app-server") + $(if ($Strict) { @("--strict-config") } else { @() }) + @("--print-startup-config")
      $validationOutput = & $CodexCommand @checkArguments 2>&1
    } catch {
      return [pscustomobject]@{ Passed = $false; CouldNotRun = $true; Detail = $_.Exception.Message }
    }
    if ($LASTEXITCODE -eq 0) { return [pscustomobject]@{ Passed = $true; CouldNotRun = $false; Detail = "" } }
    $detail = Get-CodexFailureDetail -Output $validationOutput
    # Matches Codex's own English error text, checked against codex-cli 0.169. A reworded
    # release makes this miss, and the install then stops and restores config.toml.
    $couldNotRun = $detail -match 'unexpected argument|unrecognized (option|subcommand)|Usage: codex'
    return [pscustomobject]@{ Passed = $false; CouldNotRun = $couldNotRun; Detail = $detail }
  } finally {
    $env:CODEX_HOME = $previousCodexHome
    $env:NoDefaultCurrentDirectoryInExePath = $previousNoCurrentFolder
    if (Test-Path -LiteralPath $validationHome) {
      $resolved = (Resolve-Path -LiteralPath $validationHome).Path
      if ($resolved -eq $validationHome) {
        # Cleanup must never replace the validation's own result: a file Codex or a scanner still
        # holds open is retried briefly, then the folder is left behind with a warning.
        for ($attempt = 1; ; $attempt++) {
          try { [IO.Directory]::Delete($resolved, $true); break } catch {
            if ($attempt -ge 5) {
              Write-Warning "Could not remove the temporary validation folder $resolved ($($_.Exception.Message)); it holds a copy of config.toml and can be deleted by hand."
              break
            }
            Start-Sleep -Milliseconds 200
          }
        }
      }
    }
  }
}

# Validates by difference. A config.toml that Codex's strict check already rejects (for
# example one holding a retired key, which plain startup tolerates) must not block the
# install, so the original is checked first: when it passes, the candidate has to pass the
# strict check too. When the original already fails the strict check, the candidate is
# checked with plain startup instead (no --strict-config): a candidate Codex cannot even
# load, such as a duplicate table, is still refused when the original loaded.
$script:strictCheckWarned = $false
function Assert-CodexConfig {
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string]$Text,
    [Parameter(Mandatory)][string]$CodexCommand,
    [AllowNull()]$Original
  )

  if ($null -ne $Original) {
    $before = Test-CodexConfig -Text $Original -CodexCommand $CodexCommand -Strict
    if ($before.CouldNotRun) { throw "Codex could not run its strict config check, so config.toml was not validated: $($before.Detail)" }
    if (-not $before.Passed) {
      if (-not $script:strictCheckWarned) {
        $script:strictCheckWarned = $true
        Write-Warning "Codex's strict config check already rejects the current config.toml, so the plugin's edit to it is only checked against plain Codex startup: $($before.Detail)"
      }
      $plainBefore = Test-CodexConfig -Text $Original -CodexCommand $CodexCommand
      $plainAfter = Test-CodexConfig -Text $Text -CodexCommand $CodexCommand
      if ($plainBefore.CouldNotRun -or $plainAfter.CouldNotRun) {
        throw "Codex could not run its startup config check, so the candidate config.toml was not validated: $($plainAfter.Detail)"
      }
      if ($plainBefore.Passed -and -not $plainAfter.Passed) { throw "Codex rejected the candidate config.toml: $($plainAfter.Detail)" }
      if (-not $plainBefore.Passed) {
        Write-Warning "Codex cannot load the current config.toml at all, so the plugin's edit to it could not be validated: $($plainBefore.Detail)"
      }
      return
    }
  }
  $after = Test-CodexConfig -Text $Text -CodexCommand $CodexCommand -Strict
  if ($after.CouldNotRun) { throw "Codex could not run its strict config check, so the candidate config.toml was not validated: $($after.Detail)" }
  if (-not $after.Passed) { throw "Codex rejected the candidate config.toml: $($after.Detail)" }
}

$repositoryRoot = $PSScriptRoot
$pluginRoot = Join-Path $repositoryRoot "plugins\cache-statusband-codex"
$configPath = Join-Path $CodexHome "config.toml"
$codexCommand = Get-Command codex -All -ErrorAction Stop | Where-Object { $_.CommandType -eq "Application" } | Select-Object -First 1 -ExpandProperty Source
if (-not $codexCommand) { throw "The Codex CLI executable was not found on PATH" }
# npm installs Codex as codex.cmd, which PowerShell runs through cmd.exe. cmd.exe reads % & ^ | < >
# in an argument as its own syntax (%VAR% even inside quotes; ! too when delayed expansion is on), so the checkout path given to
# `codex plugin marketplace add` would arrive cut or changed. Refuse before anything is touched.
if ($codexCommand -match '\.(cmd|bat)$' -and $repositoryRoot -match '[%&^|<>!]') {
  throw "Cannot register this checkout through ${codexCommand}: cmd.exe would misread the characters % & ^ | < > ! in its path ($repositoryRoot). Move the checkout to a folder whose path has none of them, or put codex.exe ahead of codex.cmd on PATH. Nothing was changed."
}

if (-not (Test-Path -LiteralPath $pluginRoot -PathType Container)) {
  throw "Plugin folder not found: $pluginRoot"
}

# An explicit install trusts this checkout's own scripts. Both probes run the launcher's guarded
# Git commands: the lock probe does not inspect files, so nothing reads a moving tree for status.
$cloneRoot = Split-Path -Parent $repositoryRoot
function Get-CheckoutProbe([string]$Probe) {
  $node = Get-Command node -All -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -eq "Application" -and (-not $IsWindows -or $_.Source -match '\.exe$') } | Select-Object -First 1 -ExpandProperty Source
  if (-not $node) { return @{ Problem = "node was not found on PATH" } }
  $previousNoCurrentFolder = $env:NoDefaultCurrentDirectoryInExePath
  try {
    $env:NoDefaultCurrentDirectoryInExePath = "1"
    $output = & $node (Join-Path $pluginRoot "src\update.mjs") $Probe $cloneRoot 2>$null
    if ($LASTEXITCODE -eq 0) { return ($output | ConvertFrom-Json) }
  } catch {
    # A missing or unusable probe cannot certify a revision.
  } finally {
    $env:NoDefaultCurrentDirectoryInExePath = $previousNoCurrentFolder
  }
  return @{ Problem = "could not verify the checkout" }
}

function Test-CheckoutGuard([string]$Path, [string]$Token) {
  try { return [IO.File]::ReadAllText($Path) -ceq $Token } catch { return $false }
}

if ($PSBoundParameters.ContainsKey("ExpectRevision") -and $ExpectRevision -notmatch '^[0-9a-fA-F]{40}$') {
  throw "-ExpectRevision needs a full 40-character commit id, not '$ExpectRevision'. Nothing was changed."
}
$guardInfo = Get-CheckoutProbe "--checkout-lock"
$guardPath = $guardInfo.GuardPath
$ownedToken = $null
try {
  if ($PSBoundParameters.ContainsKey("CheckoutGuardToken")) {
    if (-not $PSBoundParameters.ContainsKey("ExpectRevision") -or -not $guardPath -or $CheckoutGuardToken -cnotmatch '^[0-9a-f-]{36}$' -or -not (Test-CheckoutGuard $guardPath $CheckoutGuardToken)) {
      throw "The update launcher's checkout lock is no longer valid. Nothing was changed."
    }
  } elseif ($guardPath) {
    # Same exclusive-create rule as the launcher and Grok worker. Keep it until registration, the
    # preferences and installed revision are settled, and any link work depending on the clone is done.
    $token = [guid]::NewGuid().ToString()
    try {
      $lockFile = [IO.File]::Open($guardPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } catch {
      throw "Cannot lock the checkout at $guardPath. Another cache-statusband update or installation may be using it. Nothing was changed."
    }
    try {
      try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($token)
        $lockFile.Write($bytes, 0, $bytes.Length)
      } finally {
        $lockFile.Dispose()
      }
    } catch {
      [IO.File]::Delete($guardPath)
      throw
    }
    $ownedToken = $token
  }
  $sourceCheckout = if ($guardPath) { Get-CheckoutProbe "--checkout-state" } else { $guardInfo }
  if ($PSBoundParameters.ContainsKey("ExpectRevision")) {
    if ($sourceCheckout.Problem -or $sourceCheckout.Head -cnotmatch '^[0-9a-f]{40}$') {
      $reason = if ($sourceCheckout.Problem) { $sourceCheckout.Problem } else { "the source commit could not be verified" }
      throw "-ExpectRevision $ExpectRevision was given, but $reason, so nothing was changed."
    }
    if ($sourceCheckout.Head -ne $ExpectRevision.ToLowerInvariant()) { throw "-ExpectRevision $ExpectRevision was given, but this checkout is at $($sourceCheckout.Head), so nothing was changed. The checkout moved since the update was checked; wait for the next notice." }
  }

# Validate and resolve -SeatFile first: a bad value must fail before Codex's config is
# touched or the plugin is registered, not after.
$expandedSeatFile = $null
if ($PSBoundParameters.ContainsKey("SeatFile")) {
  if ([string]::IsNullOrWhiteSpace($SeatFile)) { throw "-SeatFile requires a non-empty path" }
  $expandedSeatFile = $SeatFile
  if ($expandedSeatFile -match '^~[\\/]') {
    $expandedSeatFile = Join-Path $(if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }) $expandedSeatFile.Substring(2)
  }
  $expandedSeatFile = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($expandedSeatFile)
  if (-not (Test-Path -LiteralPath $expandedSeatFile -PathType Leaf)) {
    Write-Warning "Seat label file does not exist yet: $expandedSeatFile (until it holds a label no account, email or usage is shown, and sessions started in the meantime never show usage)"
  }
}

# A hard-linked config.toml or settings.json cannot be replaced safely; refuse before anything
# is changed or registered.
[void](Resolve-ReplaceTarget $configPath "config.toml")
if ($PSBoundParameters.ContainsKey("SeatFile")) {
  [void](Resolve-ReplaceTarget (Join-Path $CodexHome "cache-statusband-codex\settings.json") "settings.json")
}

function Set-StatusbandPreferences([string]$Text) {
  $Text = Set-TomlKey -Text $Text -Section "features" -Key "hooks" -Value "true"
  if (-not $KeepExistingFooter) {
    $footer = '["model-with-reasoning", "context-remaining", "five-hour-limit", "weekly-limit", "estimated-thread-cost", "current-dir", "git-branch"]'
    $Text = Set-TomlKey -Text $Text -Section "tui" -Key "status_line" -Value $footer
    $Text = Set-TomlKey -Text $Text -Section "tui" -Key "status_line_use_colors" -Value "true"
  }
  return $Text
}
New-Item -ItemType Directory -Force -Path $CodexHome | Out-Null
$originalConfigText = if (Test-Path -LiteralPath $configPath) { [IO.File]::ReadAllText($configPath) } else { $null }
$configText = Set-StatusbandPreferences -Text $(if ($null -ne $originalConfigText) { $originalConfigText } else { "" })
Assert-CodexConfig -Text $configText -CodexCommand $codexCommand -Original $originalConfigText

$backupConfig = $null
# Puts the original config.toml's permissions (carried by the backup) back on the live file. A
# failure warns: the contents are unaffected, and the install's own outcome is reported separately.
function Restore-ConfigPermissions {
  if (-not $script:backupConfig -or -not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return }
  try {
    Copy-FilePermissions (Resolve-ReplaceTarget $configPath "config.toml") $script:backupConfig
  } catch {
    Write-Warning "Could not put the original permissions back on config.toml after Codex rewrote it; they are on the backup at $($script:backupConfig): $($_.Exception.Message)"
  }
}
if (Test-Path -LiteralPath $configPath) {
  $backupRoot = New-BackupFolder "cache-statusband-codex"
  $backupConfig = Join-Path $backupRoot "config.toml"
  Write-RestrictedCopy $backupConfig ([IO.File]::ReadAllBytes($configPath)) $configPath
  Write-Host "Backed up config.toml to $backupRoot"
}

# settings.json (with -SeatFile) is written before Codex's configuration is touched, so a
# failure writing it changes nothing in config.toml. It is written to a temporary file beside it
# and replaced in one step (Move-FileOverExisting), so a session starting at that moment reads
# either the old settings.json or the new one, never a half-written or missing file. A
# symbolic link is replaced at its target. If a later step fails, it is put back below.
$settingsPath = Join-Path (Join-Path $CodexHome "cache-statusband-codex") "settings.json"
$settingsWrittenText = $null
$settingsBackupFile = $null
if ($PSBoundParameters.ContainsKey("SeatFile")) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $settingsPath) | Out-Null
  if (Test-Path -LiteralPath $settingsPath) {
    $settingsBackupFile = Join-Path (New-BackupFolder "cache-statusband-codex-settings") "settings.json"
    Write-RestrictedCopy $settingsBackupFile ([IO.File]::ReadAllBytes($settingsPath)) $settingsPath
  }
  $settingsWrittenText = (@{ version = 1; seatFile = $expandedSeatFile } | ConvertTo-Json) + "`n"
  Write-FileBytesAtomically $settingsPath "settings.json" ([Text.UTF8Encoding]::new($false).GetBytes($settingsWrittenText))
}

# Registration writes the live config.toml before the final merge is validated.
# If anything fails from here until the merged file is in place, put the original back (unless
# something else has changed config.toml since: see the catch below), and put settings.json back.
$registrationDone = $false
$lastSeenConfigText = $null
$foreignEditSeen = $false
try {
  $previousCodexHome = $env:CODEX_HOME
  $previousNoCurrentFolder = $env:NoDefaultCurrentDirectoryInExePath
  try {
    $env:CODEX_HOME = $CodexHome
    # npm's codex.cmd runs a bare "node", which cmd.exe would look for in the current PowerShell location first.
    $env:NoDefaultCurrentDirectoryInExePath = "1"
    # Codex refuses to add a marketplace name that is already registered from another folder.
    # So the add is tried first, and only that refusal triggers a re-point: the old registration
    # is removed and the add repeated (Codex keeps the plugin's own enabled setting). Paths are
    # never compared here, so a junction, symbolic link or subst drive to the same checkout
    # never re-points falsely.
    $registeredSource = Get-RegisteredMarketplaceSource (Read-TextOrNull $configPath) "cache-statusband-codex-local"
    $addOutput = @(& $codexCommand plugin marketplace add $repositoryRoot 2>&1 | ForEach-Object { "$_" })
    $addExit = $LASTEXITCODE
    $addOutput
    # Codex's English refusal text, checked against codex-cli 0.169. If a release rewords it,
    # re-pointing a moved checkout fails closed: config.toml is restored and the error is shown.
    if ($addExit -ne 0 -and (($addOutput -join "`n") -match 'already added from a different source')) {
      if ($registeredSource) {
        $registeredShown = if ($registeredSource.StartsWith('\\?\')) { $registeredSource.Substring(4) } else { $registeredSource }
        Write-Host "Re-pointing the cache-statusband-codex-local marketplace registration: $registeredShown -> $repositoryRoot"
      } else {
        Write-Host "Re-pointing the cache-statusband-codex-local marketplace registration to $repositoryRoot"
      }
      & $codexCommand plugin marketplace remove cache-statusband-codex-local
      if ($LASTEXITCODE -ne 0) { throw "codex plugin marketplace remove failed ($LASTEXITCODE)" }
      & $codexCommand plugin marketplace add $repositoryRoot
      $addExit = $LASTEXITCODE
    }
    if ($addExit -ne 0) { throw "codex plugin marketplace add failed ($addExit)" }
    & $codexCommand plugin add "cache-statusband-codex@cache-statusband-codex-local"
    if ($LASTEXITCODE -ne 0) { throw "codex plugin add failed ($LASTEXITCODE)" }
  } finally {
    $env:CODEX_HOME = $previousCodexHome
    $env:NoDefaultCurrentDirectoryInExePath = $previousNoCurrentFolder
    # Codex's registration rewrites config.toml as a new file, which takes its folder's permissions
    # and drops any stricter ones the original had. Put the original's back at once, whether
    # registration succeeded or failed, so the live file is not left more readable than it was
    # while the installer validates or rolls back. (While Codex's own commands run, the file is as
    # Codex writes it; any Codex command that writes config.toml does the same.)
    Restore-ConfigPermissions
  }
  # What config.toml holds once Codex has finished registering. Any later read that differs
  # from the previous one is an edit by something else, which a failure must not undo. It is
  # also the first "last seen" text, and is taken before $registrationDone is set, so a read
  # that fails is never mistaken for an edit by something else.
  $expectedConfigText = Read-TextOrNull $configPath
  $lastSeenConfigText = $expectedConfigText
  $registrationDone = $true
  $script:ConfigRefusalAfterRegistration = $true

  # Registration writes marketplace/plugin settings. Merge into its result rather than
  # overwriting those writes with the pre-registration configuration. Validating takes a
  # while, so config.toml is read again just before the replace: if something else changed
  # it meanwhile, the candidate is rebuilt from the new text rather than written over that
  # change. The replace itself cannot be made conditional, so a change in the last instant
  # between that check and the replace is the one window left.
  $replaced = $false
  for ($attempt = 1; $attempt -le 3 -and -not $replaced; $attempt += 1) {
    $registeredConfigText = Read-TextOrNull $configPath
    $lastSeenConfigText = $registeredConfigText
    if (-not (Test-SameText $registeredConfigText $expectedConfigText)) { $foreignEditSeen = $true }
    $expectedConfigText = $registeredConfigText
    try {
      $configText = Set-StatusbandPreferences -Text $(if ($null -ne $registeredConfigText) { $registeredConfigText } else { "" })
    } catch {
      # Codex has already registered the plugin here. The refusals that carry advice already
      # say so first (New-ConfigRefusal); any other refusal gets the same sentence put before
      # it. The warning from the catch below, printed above the error, says what became of
      # config.toml.
      $refusal = $_.Exception.Message
      if ($refusal.StartsWith($afterRegistrationNotice)) { throw $refusal }
      throw "$afterRegistrationNotice $refusal"
    }
    Assert-CodexConfig -Text $configText -CodexCommand $codexCommand -Original $registeredConfigText
    # A symbolic link is replaced at its target, with the candidate beside it (same folder,
    # so the replace stays atomic); the link remains a link.
    $configTarget = Resolve-ReplaceTarget $configPath "config.toml"
    $configCandidate = Join-Path (Split-Path -Parent $configTarget) (".config.toml.cache-statusband-" + [guid]::NewGuid().ToString("N") + ".tmp")
    try {
      # Codex's own registration rewrites config.toml and so drops an explicit permission entry; the
      # backup still carries the original file's permissions, so those are what the result gets.
      Write-RestrictedCopy $configCandidate ([Text.UTF8Encoding]::new($false).GetBytes($configText)) $(if ($backupConfig) { $backupConfig } else { $configTarget })
      if (Test-SameText (Read-TextOrNull $configPath) $registeredConfigText) {
        Move-FileOverExisting $configCandidate $configTarget -KeepSourcePermissions
        $replaced = $true
      }
    } finally {
      if (Test-Path -LiteralPath $configCandidate) { Remove-Item -LiteralPath $configCandidate -Force }
    }
  }
  if (-not $replaced) {
    throw "config.toml kept changing while the installer was checking it (3 attempts), so the plugin's edit to it was not written and the file is left as it is now. Rerun the installer when nothing else is editing config.toml."
  }
} catch {
  if ($null -ne $settingsWrittenText) {
    $earlierSettings = if ($settingsBackupFile) { " The earlier copy is at $settingsBackupFile" } else { "" }
    try {
      if (Test-SameText (Read-TextOrNull $settingsPath) $settingsWrittenText) {
        if ($settingsBackupFile) {
          Write-FileBytesAtomically $settingsPath "settings.json" ([IO.File]::ReadAllBytes($settingsBackupFile))
          Write-Warning "Installation failed; settings.json was put back as it was before the install.$earlierSettings"
        } else {
          Remove-Item -LiteralPath (Resolve-ReplaceTarget $settingsPath "settings.json") -Force
          Write-Warning "Installation failed; settings.json did not exist before the install, so the one the installer wrote was removed."
        }
      } else {
        Write-Warning "Installation failed, and settings.json was changed by something else since the installer wrote it, so it was left as it is.$earlierSettings"
      }
    } catch {
      Write-Warning "Installation failed and settings.json could not be put back automatically.$earlierSettings"
    }
  }
  if ($backupConfig) {
    # The original goes back only when nothing but the installer and Codex's own registration
    # has written config.toml since. A file changed by someone else is theirs: it is left as
    # it is, and the backup is named.
    $liveConfigText = Read-TextOrNull $configPath
    if ($registrationDone -and ($foreignEditSeen -or -not (Test-SameText $liveConfigText $lastSeenConfigText))) {
      # Its contents are someone else's, but its permissions go back to the original's.
      Restore-ConfigPermissions
      Write-Warning "Installation failed, and config.toml was changed by something else while the installer ran, so it was not restored. It is left as it is now; your original is at $backupConfig"
    } else {
      try {
        $restoreTarget = Resolve-ReplaceTarget $configPath "config.toml"
        $restoreCandidate = Join-Path (Split-Path -Parent $restoreTarget) (".config.toml.cache-statusband-" + [guid]::NewGuid().ToString("N") + ".tmp")
        try {
          Write-RestrictedCopy $restoreCandidate ([IO.File]::ReadAllBytes($backupConfig)) $backupConfig
          Move-FileOverExisting $restoreCandidate $restoreTarget -KeepSourcePermissions
        } finally {
          if (Test-Path -LiteralPath $restoreCandidate) { Remove-Item -LiteralPath $restoreCandidate -Force }
        }
        if ($registrationDone) {
          Write-Warning "Installation failed; restored the original config.toml from $backupConfig"
        } else {
          Write-Warning "Installation failed during Codex's own registration step. Its writes to config.toml cannot be told apart from anyone else's, so the original config.toml was restored from $backupConfig, and any change made to config.toml since that backup is gone."
        }
      } catch {
        Write-Warning "Installation failed and config.toml could not be restored automatically. Your original is at $backupConfig"
      }
    }
  } else {
    if ($registrationDone) {
      Write-Warning "Installation failed after Codex registered the plugin; there was no earlier config.toml to restore, so $configPath is left as Codex wrote it."
    } else {
      Write-Warning "Installation failed during Codex's own registration step; there was no earlier config.toml to restore, so $configPath (if Codex created it) is left as Codex wrote it."
    }
  }
  throw
}

if ($PSBoundParameters.ContainsKey("SeatFile")) {
  Write-Host "Configured optional seat label file: $expandedSeatFile"
}

Write-Host "Installed the local Codex plugin and enabled hooks."
Write-Host "Codex does not run a plugin's hooks until they are reviewed: open /hooks in Codex to review and trust them (again after an update)."
if ($KeepExistingFooter) {
  Write-Host "Kept the existing footer. Run /statusline in Codex CLI to customize it."
} else {
  Write-Host "Configured the native Codex CLI status footer. Run /statusline to customize it."
}
Write-Host "The resume hook also runs in the Codex desktop app. Restart Codex to load the plugin."

# update.json tells the SessionStart hook which checkout this install came from, so that it can offer
# a verified newer commit. It is written only for a clean git checkout at the repository's top folder,
# and removed otherwise (a stale one would name a commit that is no longer installed). Either way the
# install itself has succeeded.
$updatePath = Join-Path (Join-Path $CodexHome "cache-statusband-codex") "update.json"
try {
  # Record the source revision sampled under the checkout guard before registration, not a
  # newly observed HEAD. A manual edit or Git command does not participate in the guard: if the
  # final probe detects one, disable notices instead of labelling the installed bytes as its commit.
  $problem = $sourceCheckout.Problem
  if (-not $problem) {
    $after = Get-CheckoutProbe "--checkout-state"
    if ($after.Problem -or $sourceCheckout.Head -cnotmatch '^[0-9a-f]{40}$' -or $after.Head -cne $sourceCheckout.Head) {
      $problem = "the source checkout changed during installation or could not be verified"
    }
  }
  if ($problem) {
    # The entry itself, by its literal path: a link is removed and its target kept (and a dangling link is found too).
    if ($null -ne (Get-Item -LiteralPath $updatePath -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $updatePath -Force }
    Write-Host "Update notices are off for this install: $problem."
  } else {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $updatePath) | Out-Null
    # Write-FileBytesAtomically writes through a link (right for the user's config files); this file is ours, so a link is replaced, never followed.
    $existing = Get-Item -LiteralPath $updatePath -Force -ErrorAction SilentlyContinue
    if ($existing -and $existing.LinkType) { Remove-Item -LiteralPath $updatePath -Force }
    $updateText = (@{ version = 1; clone = $cloneRoot; installed = $sourceCheckout.Head; cliLink = (-not $SkipCliLink) } | ConvertTo-Json) + "`n"
    Write-FileBytesAtomically $updatePath "update.json" ([Text.UTF8Encoding]::new($false).GetBytes($updateText))
  }
} catch {
  Write-Warning "Could not update $updatePath ($($_.Exception.Message)); update notices may be wrong until the next install."
}

# The terminal command link comes last and is not part of the install proper: it cannot undo
# anything above, and every failure in it is reported as only the link step failing.
if (-not $SkipCliLink) {
  $linkAsUpdated = if ($PSBoundParameters.ContainsKey("SeatFile")) { "config.toml and settings.json are as updated" } else { "config.toml is as updated" }
  $linkFailure = {
    param([string]$Detail)
    "$Detail. The plugin is already installed and ${linkAsUpdated}: only the terminal command link was not made, and nothing is rolled back. If another package owns the launcher, rerun with -SkipCliLink and inspect 'Get-Command cache-statusband-codex -All'."
  }
  $reuseExistingLink = $false
  try {
    $previousNoCurrentFolder = $env:NoDefaultCurrentDirectoryInExePath
    try {
      # npm.cmd also runs a bare "node"; never take it from the current PowerShell location.
      $env:NoDefaultCurrentDirectoryInExePath = "1"
      $npmRoot = (& npm root -g 2>$null | Select-Object -Last 1)
    } finally {
      $env:NoDefaultCurrentDirectoryInExePath = $previousNoCurrentFolder
    }
    if ($LASTEXITCODE -eq 0 -and $npmRoot) {
      $globalPackage = Join-Path ([string]$npmRoot).Trim() "cache-statusband-codex"
      if (Test-Path -LiteralPath $globalPackage) {
        $globalItem = Get-Item -LiteralPath $globalPackage -Force
        $linkTarget = if ($globalItem.Target) { [string](@($globalItem.Target)[0]) } else { "" }
        if ($linkTarget) {
          $expected = [IO.Path]::GetFullPath($pluginRoot).TrimEnd('\')
          $actual = [IO.Path]::GetFullPath($linkTarget).TrimEnd('\')
          $reuseExistingLink = $expected.Equals($actual, [StringComparison]::OrdinalIgnoreCase)
        }
      }
    }
  } catch {
    throw (& $linkFailure "Could not check for an existing terminal command link ($($_.Exception.Message))")
  }
  if ($reuseExistingLink) {
    Write-Host "CLI link already points to this checkout; keeping it."
  } else {
    $linkExit = $null
    $pushedLocation = $false
    $previousNoCurrentFolder = $env:NoDefaultCurrentDirectoryInExePath
    try {
      Push-Location -LiteralPath $pluginRoot
      $pushedLocation = $true
      # npm.cmd runs a bare "node"; never take it from the current PowerShell location.
      $env:NoDefaultCurrentDirectoryInExePath = "1"
      & npm link
      $linkExit = $LASTEXITCODE
    } catch {
      # Any way of failing to run it (npm missing, refused to start, a terminating error)
      # is the link step failing. Only a missing npm is "could not be run"; any other error
      # may have come from npm itself, so it is reported as a failure with its message.
      if ($_.Exception -is [System.Management.Automation.CommandNotFoundException]) {
        throw (& $linkFailure "npm link could not be run ($($_.Exception.Message))")
      }
      throw (& $linkFailure "npm link failed ($($_.Exception.Message))")
    } finally {
      $env:NoDefaultCurrentDirectoryInExePath = $previousNoCurrentFolder
      if ($pushedLocation) { Pop-Location }
    }
    if ($linkExit -ne 0) { throw (& $linkFailure "npm link failed ($linkExit)") }
  }
}
} finally { # checkout guard
  if ($ownedToken -and (Test-CheckoutGuard $guardPath $ownedToken)) {
    try { [IO.File]::Delete($guardPath) } catch { Write-Warning "Could not remove the checkout lock at $guardPath." }
  }
}
