import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve, win32 } from "node:path";
import { createInterface } from "node:readline";
import { makeFolder, renameWithRetry } from "./atomic.mjs";
import { MAX_RETRY_AFTER_MS, retryAfterMilliseconds } from "./retry-after.mjs";
import { acquireLock } from "./lock.mjs";
import { foldAscii, hasControl, stripControls } from "./sanitize.mjs";
import { configuredSeatIdentity } from "./settings.mjs";

export { MAX_RETRY_AFTER_MS, retryAfterMilliseconds };

const CACHE_VERSION = 3;
export const MIN_POLL_INTERVAL_MS = 5 * 60 * 1000;
// A writer's clock may be a little ahead of a reader that started earlier; a backoff written
// at the longest allowed length is still a backoff when read by such a caller.
const CLOCK_SLACK_MS = 60 * 1000;
const LOCK_STALE_MS = 30 * 1000;
const CLIENT_VERSION = "0.4.2";
const MAX_CREDIT_ROWS = 20;

export async function getUsageSnapshot({
  codexHome,
  now = Date.now(),
  fetcher = fetchRateLimitsViaAppServer,
  env = process.env,
  identity: suppliedIdentity,
  timeoutMs,
  cacheOnly = false,
  renameImpl,
  lockOpenImpl,
} = {}) {
  if (!codexHome) throw new Error("codexHome is required");
  // Measures time since `now`, so a failure's backoff can count from when it arrived.
  const calledAt = performance.now();
  const dataDir = join(codexHome, "cache-statusband-codex");
  const identity = suppliedIdentity === undefined
    ? await captureUsageIdentity(codexHome, { env })
    : suppliedIdentity;
  // A seat is a display label, not proof of which account the client will use.
  const expectedEmail = identity?.key?.startsWith("account:") ? safeEmail(identity.key.slice(8)) : null;
  if (!expectedEmail || identity?.unavailable) return present(null, "identity-unavailable");
  // From here on the identity is known, so even an empty result carries it: the caller
  // compares identityKey and would otherwise call a lock-busy or unwritable answer a different
  // account's.
  const show = (cache, source) => present(cache, source, identity.key);
  const suffix = cacheSuffix(identity);
  const cachePath = join(dataDir, `rate-limits${suffix}.json`);
  const lockPath = join(dataDir, `rate-limits${suffix}.lock`);
  const legacyPath = join(dataDir, "rate-limits.json");
  // This account's own cache file existing but unreadable (anything but "not found") would
  // hide a stored backoff and the last good reading. Only the re-read under the lock decides
  // that, and only for that one file: a brief read error before the lock, or an unreadable
  // file an older build left behind, is not allowed to stop the read.
  const readStored = async (strict) => {
    try {
      return alignCache(await readScopedCache(cachePath, legacyPath, identity, strict), identity);
    } catch (error) {
      if (error?.cacheUnreadable) return null;
      throw error;
    }
  };
  let aligned = await readStored(false);
  let cached = aligned.cache;
  if (fresh(cached, now) && !cached?.migrateSeatDeadline) return show(cached, aligned.mismatch ? "identity-changed" : "cache");
  if (cacheOnly) {
    // The caller has no time left for a read. Report what is stored and change nothing,
    // so no attempt or error is recorded and the next caller may still poll.
    const { migrateSeatDeadline, ...stored } = cached ?? {};
    return show(cached ? stored : null, aligned.mismatch ? "identity-changed" : "stale");
  }

  // A lock held by someone else, one whose creation keeps failing with EBUSY (another process
  // has the file open), or one that could not be created for a moment (EPERM/EACCES, tried
  // again first) in a folder that still accepts new files, is "busy" (acquireLock answers
  // null): the stored reading is shown and nothing is said about the cache. Only when
  // the folder itself cannot be used (it cannot be created, a probe file cannot be created in
  // it either, or the lock fails some other way) is the cache unwritable: no live read is
  // made, and the stored reading is returned marked the same way as an attempt marker that
  // cannot be written.
  //
  // The cache folder is created here, after the identity is known and only when a read may
  // be made, and only that one folder: a Codex home that does not exist is never created. A
  // folder that cannot be created is not an error to the caller: no marker can be written
  // there, so no live read is made, but whatever can still be read is shown.
  let dataDirReady = true;
  try {
    await makeFolder(dataDir);
  } catch {
    dataDirReady = false;
  }
  let lock = null;
  let lockFailed = !dataDirReady;
  if (dataDirReady) {
    try {
      lock = await acquireLock(lockPath, { now, staleMs: LOCK_STALE_MS, openImpl: lockOpenImpl });
    } catch {
      lockFailed = true;
    }
  }
  if (lockFailed) {
    const { migrateSeatDeadline, ...stored } = cached ?? {};
    return { ...show(cached ? stored : null, aligned.mismatch ? "identity-changed" : "stale"), cacheUnwritable: true, cacheDir: dataDir };
  }
  if (!lock) {
    const { migrateSeatDeadline, ...stored } = cached ?? {};
    return show(cached ? stored : null, aligned.mismatch ? "identity-changed" : "cache-busy");
  }
  try {
    aligned = await readStored(true);
    if (!aligned) return show(null, "cache-busy");
    cached = aligned.cache;
    if (fresh(cached, now)) {
      const { migrateSeatDeadline, ...saved } = cached;
      if (migrateSeatDeadline) await tryWriteCache(cachePath, saved, renameImpl);
      return show(saved, aligned.mismatch ? "identity-changed" : "cache");
    }

    const attempted = {
      ...emptyCache(),
      ...cached,
      migrateSeatDeadline: undefined,
      identityKey: identity?.key ?? cached?.identityKey ?? null,
      attemptedAt: now,
      nextAllowedAt: now + MIN_POLL_INTERVAL_MS,
    };
    // The throttle holds only if this attempt marker lands: other callers read it to know a
    // poll is under way or was just made. A cache that cannot be written (a Windows rename
    // that keeps failing) therefore means no live read at all; what is stored is returned,
    // marked so the caller can say why no usage was read.
    if (!await tryWriteCache(cachePath, attempted, renameImpl)) {
      const { migrateSeatDeadline, ...stored } = cached ?? {};
      return { ...show(cached ? stored : null, aligned.mismatch ? "identity-changed" : "stale"), cacheUnwritable: true, cacheDir: dataDir };
    }

    let saved;
    try {
      // The fetcher is told whose usage is wanted so it can check the login first and
      // send no rate-limit request for any other account (see fetchRateLimitsViaAppServer).
      const raw = await fetcher({ codexHome, env, expectedEmail, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      const safe = sanitizeRateLimits(raw);
      if (!sameEmail(safe.accountEmail, expectedEmail)) throw new Error("Codex account changed during the usage read");
      saved = {
        ...emptyCache(),
        ...safe,
        identityKey: identity?.key ?? (safe.accountEmail ? accountKey(safe.accountEmail) : null),
        fetchedAt: now,
        attemptedAt: now,
        nextAllowedAt: now + MIN_POLL_INTERVAL_MS,
      };
    } catch (error) {
      // A relative Retry-After counts from when the failure arrived: nothing since `now` (lock
      // wait, attempt marker, the read's start-up and response) is deducted from the wait.
      const failedAt = now + Math.max(0, Math.ceil(performance.now() - calledAt));
      const retryMs = retryAfterMilliseconds(error, failedAt);
      const failed = {
        ...attempted,
        nextAllowedAt: failedAt + Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_POLL_INTERVAL_MS, retryMs ?? 0)),
        lastErrorAt: failedAt,
      };
      await tryWriteCache(cachePath, failed, renameImpl);
      return show(failed, "stale");
    }
    await tryWriteCache(cachePath, saved, renameImpl);
    return show(saved, "live");
  } finally {
    await lock.release();
  }
}

export async function captureUsageIdentity(codexHome, {
  env = process.env,
  accountReader = readAccountViaAppServer,
  accountsReader = accountReader === readAccountViaAppServer ? readAccountsViaAppServer : twoReadsWith(accountReader),
  throwOnFailure = false,
  timeoutMs,
} = {}) {
  // The thrown errors carry a flag the CLI reads: `seatUnavailable` (a configured seat that
  // cannot be read, which the CLI keeps silent about), `signedOut` (a login read that
  // confirmed no one is signed in) and `noAccountEmail` (someone IS signed in, but with a
  // login that has no usable ChatGPT account email, such as an API key; `accountType` carries
  // its sanitized type).
  const fail = (message, flags = {}) => {
    if (throwOnFailure) throw Object.assign(new Error(message), flags);
    return null;
  };
  const seat = await configuredSeatIdentity(codexHome, env);
  // A configured seat that cannot be read must never fall back to the account email.
  if (seat?.unavailable) return fail("The configured seat label is unavailable", { seatUnavailable: true });
  const readOptions = { codexHome, env, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  // A reader that throws may have done so because the seat file went away meanwhile; the CLI
  // stays silent about an unavailable seat, so the error says so.
  const flagIfSeatUnavailable = async (error) => {
    if (!error || typeof error !== "object" || error.seatUnavailable) return;
    if ((await configuredSeatIdentity(codexHome, env))?.unavailable) error.seatUnavailable = true;
  };
  if (!seat) {
    let account;
    try {
      account = await accountReader(readOptions);
    } catch (error) {
      if (throwOnFailure) {
        await flagIfSeatUnavailable(error);
        throw error;
      }
      return null;
    }
    const email = safeEmail(account?.email);
    const seatAfter = await configuredSeatIdentity(codexHome, env);
    // A seat that became configured during the read. If it is configured but unreadable the CLI
    // stays silent about it, as for any unavailable seat.
    if (seatAfter?.key !== undefined) {
      return fail("The seat changed during the account read", seatAfter.unavailable ? { seatUnavailable: true } : {});
    }
    // No signed-in account is a real answer (null), not a failure. A login with no usable
    // email (an API key, say) is a different answer: someone IS signed in, but usage is
    // read per ChatGPT account, so there is nothing to read it for.
    if (!email && account != null) return fail("The signed-in Codex login has no ChatGPT account email", noEmailFlags(account));
    return email ? withUnfoldedKey({ key: accountKey(email), label: email, unavailable: false }, email) : null;
  }
  // A seat label asserts which login this session runs under, so a signed-out reading is
  // not an answer. The login is read twice on ONE app-server connection, with the seat file
  // checked in between: the pair is trusted only if the login did not change while the seat
  // was being confirmed. (A custom accountReader is called twice, as before.)
  const between = async (account) => {
    const seatAfter = await configuredSeatIdentity(codexHome, env);
    if (seat.key !== seatAfter?.key) throw Object.assign(new Error("The seat changed during the account read"), seatAfter?.unavailable ? { seatUnavailable: true } : {});
    if (account == null) throw Object.assign(new Error("No account is signed in for the configured seat"), { signedOut: true });
    if (!safeEmail(account.email)) throw Object.assign(new Error("The signed-in Codex login has no ChatGPT account email"), noEmailFlags(account));
  };
  let email;
  let again;
  try {
    const [first, second] = await accountsReader({ ...readOptions, between });
    email = safeEmail(first?.email);
    again = safeEmail(second?.email);
  } catch (error) {
    if (throwOnFailure) {
      await flagIfSeatUnavailable(error);
      throw error;
    }
    return null;
  }
  if (!email || !sameEmail(again, email)) return fail("The Codex account changed while the seat was being confirmed");
  return withUnfoldedKey({ key: accountKey(email), label: seat.label, unavailable: false }, email);
}

function noEmailFlags(account) {
  return { noAccountEmail: true, accountType: safeAccountType(account?.type) };
}

// The login type (chatgpt, apiKey, amazonBedrock, ...) goes into a message, so it is
// limited to a short plain token; anything else reads as unknown.
function safeAccountType(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : "unknown type";
}

// Adapts a single-read reader to the two-read contract (reads, then between(), then reads).
function twoReadsWith(reader) {
  return async ({ between, ...options }) => {
    const first = await reader(options);
    await between(first);
    return [first, await reader(options)];
  };
}

// True only when the home is known not to exist (ENOENT, or ENOTDIR for a path through a file).
// Any other stat error (a permission problem, a name too long) is not "missing": the caller takes
// its normal path, which reports whatever is really wrong.
export function codexHomeIsMissing(home, stat = statSync) {
  try {
    stat(home);
    return false;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR";
  }
}

// Node cannot spawn codex.cmd (npm installs) without a shell and refuses .cmd/.bat
// directly. Resolve what to run: CODEX_BIN, else a codex executable found on PATH,
// with .cmd/.bat wrapped through cmd.exe. On Windows every launch runs from the program's own
// folder (cmd.exe's own folder for a .cmd on a UNC share) with NoDefaultCurrentDirectoryInExePath
// set, and a bare "codex" is never spawned:
// Windows looks in the current folder before PATH, so it would run a codex.exe planted in
// whatever project or folder the command was started from.
export function resolveCodexLaunch(env = process.env, platform = process.platform, args = ["app-server"]) {
  const windows = platform === "win32";
  // Windows users often keep the quotes around a path with spaces; strip them as PATH entries are.
  const configured = (windows ? String(env.CODEX_BIN || "").trim().replace(/^"|"$/g, "").trim() : env.CODEX_BIN) || null;
  let target = configured;
  // A CODEX_BIN with no folder in it ("codex.exe", "codex") is a name to look up on PATH, the way
  // it always was, but only in full-path PATH entries: never the current folder.
  if (target && windows && !/[\\/:]/.test(target)) {
    const found = findOnPath(env, target);
    if (!found) {
      const error = new Error(`CODEX_BIN names ${target}, which was not found on PATH. Set CODEX_BIN to its full path.`);
      error.code = "ENOENT";
      throw error;
    }
    target = found;
  } else if (target && windows && !absoluteOrNull(target)) {
    // Any other CODEX_BIN that is not a full path (".\codex.exe", "tools\codex.cmd", "C:codex.exe",
    // "\codex.exe") would resolve against the current folder, the open project for the hooks, so
    // it is refused, as the same forms are as PATH entries.
    throw new Error(`CODEX_BIN is ${target}, which is not a full path, so it would be found relative to the current folder. Set CODEX_BIN to a full path, or to just the program name to look it up on PATH.`);
  }
  if (!target && windows) target = findOnPath(env);
  if (!target && windows) {
    const error = new Error("Codex was not found on PATH. Install Codex or set CODEX_BIN to codex.exe.");
    error.code = "ENOENT";
    throw error;
  }
  if (!target) return { command: "codex", args };
  if (windows && /\.(cmd|bat)$/i.test(target)) {
    // cmd.exe expands %VAR% inside a quoted command line and offers no way to escape it.
    if (target.includes("%")) {
      throw new Error(`Cannot launch ${target}: cmd.exe cannot safely run a path containing "%". Set CODEX_BIN to codex.exe or move the Codex install.`);
    }
    // Normalised to backslashes; the folder cmd.exe runs from is taken from it below.
    const wrapper = win32.resolve(target);
    const line = [`"${wrapper}"`, ...args].join(" ");
    // cmd.exe swaps a UNC working folder for the Windows folder (with a warning on stderr), so a
    // wrapper on a share runs from cmd.exe's own folder instead: still never the caller's.
    const unc = /^[\\/]{2}/.test(wrapper);
    const shell = absoluteOrNull(envValue(env, "ComSpec")) || windowsSystemExe("cmd.exe", env);
    return {
      command: shell,
      // /v:off: delayed expansion would treat "!" in a path as a variable reference.
      args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
      // npm's codex.cmd runs a bare "node" when no node.exe sits beside it, and cmd.exe looks for a
      // bare name in its working folder first. So the wrapper runs from its own folder (which it
      // already checks first for node.exe), never from the caller's project or terminal folder.
      cwd: win32.dirname(unc ? shell : wrapper),
      guardCurrentFolder: true,
    };
  }
  if (windows) {
    // A codex.exe may itself be a launcher that starts a bare "node" (Bun's global install makes
    // one), which Windows would also look for in the current folder first. So every Windows launch
    // runs from the program's own folder with the env guard set, as the cmd.exe one does.
    const program = win32.resolve(target);
    return {
      command: program,
      args,
      cwd: win32.dirname(program),
      guardCurrentFolder: true,
    };
  }
  return { command: target, args };
}

// A Windows system program by its full path. Windows looks for a bare name in the current folder
// before PATH, so "taskkill" or "cmd.exe" could run a copy planted in an opened project.
export function windowsSystemExe(name, env = process.env) {
  const root = absoluteOrNull(envValue(env, "SystemRoot")) || absoluteOrNull(envValue(env, "windir")) || "C:\\Windows";
  return win32.join(root, "System32", name);
}

// Windows environment names are case-insensitive, but a copied env object is not (Git Bash
// exports SYSTEMROOT, for one).
function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

// Only a full path with a drive or a share ("C:\x", "\\server\x"): a relative, drive-relative or
// rooted-without-drive path would resolve against the current folder or drive.
function absoluteOrNull(value) {
  return typeof value === "string" && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value) ? value : null;
}

// A .cmd/.bat wrapper in a directory whose name contains % cannot be run safely through
// cmd.exe, so look past it for a usable candidate; only when nothing else exists is the
// unsafe one returned, so that resolveCodexLaunch can explain why it was refused.
// name: "codex" (any of .exe, .cmd, .bat) by default, or a CODEX_BIN name, with or without its own extension.
// extensions: the endings to try for a name with none of its own ([""] for a plain name off Windows).
// files: the stat calls, replaceable so a test can simulate an alias that refuses stat.
export function findOnPath(env, name = "codex", extensions = [".exe", ".cmd", ".bat"], files = { stat: statSync, lstat: lstatSync }) {
  const ownExtension = /\.(exe|cmd|bat|com)$/i.test(name);
  const base = ownExtension ? name.slice(0, name.lastIndexOf(".")) : name;
  if (ownExtension) extensions = [name.slice(name.lastIndexOf("."))];
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
  const directories = String(pathKey ? env[pathKey] : "").split(delimiter).map((value) => value.trim().replace(/^"|"$/g, "").trim()).filter(Boolean);
  let refused = null;
  for (const directory of directories) {
    // A relative PATH entry (".", say) names the current folder, which is exactly where a planted
    // codex.exe would sit; only absolute folders are searched.
    // POSIX git and pwsh have no extension and use / as their root; the Windows check
    // deliberately rejects a single leading slash because it would depend on the current drive.
    if (process.platform === "win32" ? !absoluteOrNull(directory) : !directory.startsWith("/")) continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${base}${extension}`);
      try {
        if (!files.stat(candidate).isFile()) continue;
      } catch (error) {
        // A Store app's App Execution Alias (a reparse point under WindowsApps) refuses stat with
        // EACCES but launches fine; accept it when the link itself is there and is not a folder.
        // Only in a WindowsApps folder, where Store aliases live: elsewhere an unreadable file is
        // skipped, so a usable codex later on PATH is still found.
        if (!(extension.toLowerCase() === ".exe" && error?.code === "EACCES" && win32.basename(directory).toLowerCase() === "windowsapps" && isLaunchableAlias(candidate, files.lstat))) continue;
      }
      if (/^\.(cmd|bat)$/i.test(extension) && candidate.includes("%")) refused ??= candidate;
      else return candidate;
    }
  }
  return refused;
}

function isLaunchableAlias(candidate, lstat) {
  try {
    return !lstat(candidate).isDirectory();
  } catch {
    return false;
  }
}

// Every app-server this process has started and not yet finished with. A hook that
// reaches its deadline calls disposeAllAppServers() before exiting, so a server whose
// reader is still waiting is not left running.
const liveChildren = new Set();

// Disposals already under way (a reader that finished by itself starts its server's
// taskkill and moves on). disposeAllAppServers waits for these too: a hook that exits the
// moment its answer is written would otherwise leave the taskkill unfinished and the
// server running.
const pendingDisposals = new Set();
function trackDisposal(finished) {
  pendingDisposals.add(finished);
  finished.then(() => pendingDisposals.delete(finished));
}

// Stop a finished or abandoned app-server and release every handle on it, so a hung
// server cannot keep this process alive. Through cmd.exe (npm's codex.cmd) the real
// server is a grandchild that child.kill() does not reach, so on Windows take the whole
// tree. Killing cmd.exe first would orphan the server before taskkill could see it, so
// child.kill() is only the fallback when taskkill cannot run or fails. A child that has
// already exited is not signalled once its exit is known: its pid may be reused by an
// unrelated process.
// A grandchild that cmd.exe starts in the instant between taskkill's snapshot of the tree and the
// kill is not in that snapshot; that one relies on the real Codex app-server exiting when its stdin
// closes, which the stdin.end() below and the closed pipes bring about. (Observed with codex-cli
// 0.169: the real app-server exits on its own about 1.5 s after its stdin closes, so a missed
// grandchild is gone about 1.5 s after the hook, not at the moment the hook exits.)
// Returns a promise that settles once taskkill (if any) has finished.
function disposeChild(child, { platform = process.platform, spawnKiller = spawn } = {}) {
  const gone = child.exitCode != null || child.signalCode != null;
  let taskkilled = false;
  let finished = Promise.resolve();
  if (!gone && platform === "win32" && Number.isInteger(child.pid)) {
    try {
      const killer = spawnKiller(windowsSystemExe("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      const fallback = () => { try { child.kill(); } catch {} };
      finished = new Promise((resolve) => {
        killer.once("error", () => { fallback(); resolve(); });
        killer.once("exit", (code) => { if (code !== 0) fallback(); resolve(); });
      });
      taskkilled = true;
    } catch {}
  }
  for (const action of [
    () => child.stdin.end(),
    () => { if (!taskkilled && !gone) child.kill(); },
    () => child.stdin.destroy(),
    () => child.stdout.destroy(),
    () => child.stderr.destroy(),
    () => child.unref(),
  ]) {
    try {
      action();
    } catch {}
  }
  return finished;
}

// Dispose every app-server still running, waiting briefly (never longer than waitMs) for
// taskkill so it has actually run before the caller exits the process.
export async function disposeAllAppServers({ waitMs = 1000, platform = process.platform, spawnKiller = spawn } = {}) {
  const pending = [...liveChildren].map((child) => disposeChild(child, { platform, spawnKiller }));
  pending.push(...pendingDisposals);
  liveChildren.clear();
  let timer;
  await Promise.race([
    Promise.all(pending),
    new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
  ]);
  clearTimeout(timer);
}

export async function readAccountViaAppServer(options = {}) {
  return readAccountSession(options, 1);
}

// Two account reads on one app-server connection (so one start, not two). After the first
// response `between(firstAccount)` runs; if it throws, the session ends with that error and
// no second read is made. Resolves [firstAccount, secondAccount].
export async function readAccountsViaAppServer(options = {}) {
  return readAccountSession(options, 2);
}

async function readAccountSession({
  codexHome,
  command,
  args,
  timeoutMs = 10_000,
  spawnImpl = spawn,
  env = process.env,
  platform = process.platform,
  spawnKiller,
  between,
} = {}, reads) {
  const childEnv = { ...env };
  // Full path: the child runs from its own folder, where a relative home would mean another place.
  if (codexHome) childEnv.CODEX_HOME = resolve(codexHome);
  const launch = command === undefined
    ? resolveCodexLaunch(env, platform, args)
    : { command, args: args ?? ["app-server"] };
  // Windows (and cmd.exe, for a wrapper) then never looks for a program in the working folder: the
  // guard for a launcher that starts a bare "node", alongside running it from its own folder.
  if (launch.guardCurrentFolder) childEnv.NoDefaultCurrentDirectoryInExePath = "1";
  const child = spawnImpl(launch.command, launch.args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
  });
  liveChildren.add(child);
  const lines = createInterface({ input: child.stdout });
  let settled = false;
  let first;
  return await new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      liveChildren.delete(child);
      trackDisposal(disposeChild(child, { platform, ...(spawnKiller ? { spawnKiller } : {}) }));
      callback(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("Codex account read timed out")), timeoutMs);
    child.once("error", (error) => finish(reject, error));
    child.stdin.once("error", (error) => finish(reject, error));
    child.once("exit", (code) => {
      if (!settled) finish(reject, new Error(`Codex app-server exited before the account response (${code ?? "unknown"})`));
    });
    child.stderr.on("data", () => {});
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      // Server notifications/requests may reuse ids; only a bare response is ours. Id 2 is
      // the first read; id 4 exists only on a two-read connection.
      if (!message || typeof message !== "object") return;
      if (message.method !== undefined || (message.id !== 2 && !(reads === 2 && message.id === 4))) return;
      if (message.error) {
        finish(reject, new Error("Codex account read failed"));
        return;
      }
      const account = message.result?.account ?? null;
      if (reads === 1) {
        finish(resolve, account);
      } else if (message.id === 2) {
        if (first !== undefined) return;
        first = account;
        Promise.resolve()
          .then(() => between?.(account))
          .then(() => { if (!settled) send({ method: "account/read", id: 4, params: { refreshToken: false } }); })
          .catch((error) => finish(reject, error));
      } else if (first !== undefined) {
        finish(resolve, [first, account]);
      }
    });
    const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
    send({
      method: "initialize",
      id: 1,
      params: { clientInfo: { name: "cache_statusband_codex", title: "Cache Statusband Codex", version: CLIENT_VERSION } },
    });
    send({ method: "initialized", params: {} });
    send({ method: "account/read", id: 2, params: { refreshToken: false } });
  });
}

export async function fetchRateLimitsViaAppServer({
  codexHome,
  command,
  args,
  timeoutMs = 10_000,
  spawnImpl = spawn,
  env = process.env,
  platform = process.platform,
  spawnKiller,
  expectedEmail,
} = {}) {
  // Only a named account may be read: without one there is nothing to check the login
  // against, and a rate-limit request would spend whichever account happens to be signed in.
  if (!safeEmail(expectedEmail)) throw new Error("fetchRateLimitsViaAppServer requires the expected account email");
  const childEnv = { ...env };
  // Full path: the child runs from its own folder, where a relative home would mean another place.
  if (codexHome) childEnv.CODEX_HOME = resolve(codexHome);
  const launch = command === undefined
    ? resolveCodexLaunch(env, platform, args)
    : { command, args: args ?? ["app-server"] };
  // Windows (and cmd.exe, for a wrapper) then never looks for a program in the working folder: the
  // guard for a launcher that starts a bare "node", alongside running it from its own folder.
  if (launch.guardCurrentFolder) childEnv.NoDefaultCurrentDirectoryInExePath = "1";
  const child = spawnImpl(launch.command, launch.args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
  });
  liveChildren.add(child);
  const lines = createInterface({ input: child.stdout });
  let settled = false;
  let account = null;

  return await new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      liveChildren.delete(child);
      trackDisposal(disposeChild(child, { platform, ...(spawnKiller ? { spawnKiller } : {}) }));
      callback(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("Codex rate-limit read timed out")), timeoutMs);

    child.once("error", (error) => finish(reject, error));
    child.stdin.once("error", (error) => finish(reject, error));
    child.once("exit", (code) => {
      if (!settled) finish(reject, new Error(`Codex app-server exited before the rate-limit response (${code ?? "unknown"})`));
    });
    child.stderr.on("data", () => {});
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || message.method !== undefined) return;
      if (message.id === 2) {
        if (account !== null) return;
        account = message.error ? {} : message.result?.account ?? {};
        // Only the account the caller wants is read: a rate-limit request made while a
        // different login is active would spend that account's quota, and any Retry-After
        // would be its, not ours. On a mismatch answer with the account alone.
        if (!sameEmail(safeEmail(account.email), expectedEmail)) {
          finish(resolve, { account });
          return;
        }
        try {
          send({ method: "account/rateLimits/read", id: 3, params: {} });
        } catch (error) {
          finish(reject, error);
        }
        return;
      }
      if (message.id !== 3) return;
      if (message.error) {
        const error = new Error("Codex rate-limit read failed");
        error.rpcData = message.error.data;
        error.rpcMessage = message.error.message;
        finish(reject, error);
      } else {
        finish(resolve, { ...(message.result ?? {}), account });
      }
    });

    const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
    send({
      method: "initialize",
      id: 1,
      params: { clientInfo: { name: "cache_statusband_codex", title: "Cache Statusband Codex", version: CLIENT_VERSION } },
    });
    send({ method: "initialized", params: {} });
    send({ method: "account/read", id: 2, params: { refreshToken: false } });
  });
}

export function sanitizeRateLimits(raw) {
  const bank = raw?.rateLimitResetCredits;
  const availableCount = finiteNonnegative(bank?.availableCount);
  // Only reset credits that can still be used are kept. Codex's row status is one of
  // "available", "redeeming", "redeemed" or "unknown": a row with any status other than
  // "available" is dropped, and the count of those is kept apart (creditsNotAvailable) so it
  // is not mistaken for the cap below. A row with no status is kept, as Codex's rows have not
  // always carried one.
  const rawRows = Array.isArray(bank?.credits) ? bank.credits : null;
  const usable = rawRows ? rawRows.filter((credit) => credit?.status === undefined || credit?.status === null || credit.status === "available") : null;
  const creditsNotAvailable = rawRows ? rawRows.length - usable.length : 0;
  // Rows beyond the cap are cut here, so how many were cut is recorded: "not shown" (this
  // plugin cut them) is a different statement from "not supplied" (Codex sent fewer).
  const creditsOmitted = usable ? Math.max(0, usable.length - MAX_CREDIT_ROWS) : 0;
  const credits = usable
    ? usable.slice(0, MAX_CREDIT_ROWS).map((credit) => ({
        title: safeText(credit?.title),
        expiresAt: finiteNonnegative(credit?.expiresAt),
        // An explicit null is Codex saying the reset does not expire; a missing or invalid
        // value is Codex not saying, and must stay distinguishable from it.
        ...(credit && typeof credit === "object" && credit.expiresAt === null ? { neverExpires: true } : {}),
      }))
    : null;
  const rateLimits = raw?.rateLimits;
  return {
    accountEmail: safeEmail(raw?.account?.email),
    availableCount,
    credits,
    creditsOmitted,
    creditsNotAvailable,
    primary: safeWindow(rateLimits?.primary),
    secondary: safeWindow(rateLimits?.secondary),
  };
}

function emptyCache() {
  return {
    version: CACHE_VERSION,
    attemptedAt: null,
    fetchedAt: null,
    nextAllowedAt: null,
    lastErrorAt: null,
    identityKey: null,
    accountEmail: null,
    availableCount: null,
    credits: null,
    primary: null,
    secondary: null,
  };
}

function alignCache(cache, identity) {
  if (!cache || !identity || cache.identityKey === identity.key) return { cache, mismatch: false };
  return {
    mismatch: true,
    cache: {
      ...emptyCache(),
      attemptedAt: cache.attemptedAt,
      nextAllowedAt: cache.nextAllowedAt,
      lastErrorAt: cache.lastErrorAt,
      identityKey: identity.key,
    },
  };
}

function present(cache, source, identityKey = null) {
  return cache ? { ...cache, source } : { ...emptyCache(), identityKey, source };
}

function fresh(cache, now) {
  // A deadline further out than any backoff we would write (plus allowed clock slack) is corrupt, not a backoff.
  return Number.isFinite(cache?.nextAllowedAt) && now < cache.nextAllowedAt && cache.nextAllowedAt <= now + MAX_RETRY_AFTER_MS + CLOCK_SLACK_MS;
}

async function readCache(path, strict = false) {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (value?.version !== CACHE_VERSION || !wellFormedCache(value)) return null;
    // These describe one call (this process could not write the cache), never a stored reading.
    delete value.cacheUnwritable;
    delete value.cacheDir;
    return value;
  } catch (error) {
    // Not found, a folder where the file belongs (or a file where the folder belongs), or not
    // valid JSON: no stored reading. Any other read failure of a strict read (this account's
    // file, under the lock) is reported, so it is not mistaken for an absent backoff.
    if (strict && error?.code && !["ENOENT", "EISDIR", "ENOTDIR"].includes(error.code)) throw Object.assign(error, { cacheUnreadable: true });
    return null;
  }
}

// The cache is a file anything in the Codex home can write: a record of the wrong shape is no
// cache at all, rather than something that makes `usage` or `board` throw when it is printed.
function wellFormedCache(value) {
  const record = (item) => item == null || (typeof item === "object" && !Array.isArray(item));
  if (value.credits != null && !(Array.isArray(value.credits) && value.credits.every((item) => item !== null && typeof item === "object" && !Array.isArray(item)))) return false;
  return record(value.primary) && record(value.secondary);
}

async function readScopedCache(path, legacyPath, identity, strict = false) {
  const scoped = await readCache(path, strict);
  if (scoped || path === legacyPath) return scoped;
  // Best effort for files unreleased branch builds wrote before account keys were case-folded:
  // the first file found under the capture's original-case key, then the shared file, is
  // adopted under today's key. Recency across several such files is not compared; at worst a
  // stored backoff is missed and one extra read is made, once.
  if (identity?.unfoldedKey && identity.unfoldedKey !== identity.key) {
    const unfolded = await readCache(join(dirname(path), `rate-limits${cacheSuffix({ key: identity.unfoldedKey })}.json`));
    if (sameKey(unfolded?.identityKey, identity.key)) return { ...unfolded, identityKey: identity.key };
  }
  const legacy = await readCache(legacyPath);
  if (sameKey(legacy?.identityKey, identity?.key)) return { ...legacy, identityKey: identity.key };
  if (!identity?.label?.startsWith("Seat ")) return null;
  const oldIdentity = { key: `seat:${identity.label.slice(5)}` };
  const oldPath = join(dirname(path), `rate-limits${cacheSuffix(oldIdentity)}.json`);
  const old = await readCache(oldPath);
  if (old?.identityKey !== oldIdentity.key) return null;
  // Earlier versions keyed by seat. Preserve their backoff on upgrade, but their
  // readings were not bound to an account and must never be migrated as facts.
  return {
    ...emptyCache(),
    identityKey: identity.key,
    attemptedAt: old.attemptedAt,
    nextAllowedAt: old.nextAllowedAt,
    lastErrorAt: old.lastErrorAt,
    migrateSeatDeadline: true,
  };
}

function cacheSuffix(identity) {
  if (!identity?.key) return "";
  return `-${createHash("sha256").update(identity.key).digest("hex").slice(0, 16)}`;
}

async function writeCache(path, value, renameImpl) {
  const temporary = `${path}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    await renameWithRetry(temporary, path, renameImpl ? { rename: renameImpl } : {});
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

// Cache writes are best effort once a reading exists: report whether it stuck, never throw.
async function tryWriteCache(path, value, renameImpl) {
  try {
    await writeCache(path, value, renameImpl);
    return true;
  } catch {
    return false;
  }
}

function safeWindow(value) {
  if (!value || typeof value !== "object") return null;
  return {
    usedPercent: finiteNonnegative(value.usedPercent),
    windowDurationMins: finiteNonnegative(value.windowDurationMins),
    resetsAt: finiteNonnegative(value.resetsAt),
  };
}

function finiteNonnegative(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function safeText(value) {
  return typeof value === "string" ? stripControls(value).slice(0, 200) : null;
}

// The account part of an identity key is case-folded, as sameEmail compares logins, so two
// captures that differ only in an email's capitalisation share one cache, lock and deadline.
// The label keeps the email as Codex reported it.
function accountKey(email) {
  return `account:${foldAscii(email)}`;
}

// The key an older build would have used, kept so its cache file can still be found; it is
// carried only when it differs from the folded key.
function withUnfoldedKey(identity, email) {
  const unfolded = `account:${email}`;
  return unfolded === identity.key ? identity : { ...identity, unfoldedKey: unfolded };
}

function sameKey(a, b) {
  return typeof a === "string" && typeof b === "string" && foldAscii(a) === foldAscii(b);
}

function sameEmail(a, b) {
  return typeof a === "string" && typeof b === "string" && foldAscii(a) === foldAscii(b);
}

function safeEmail(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return !hasControl(text) && /^[^\s@]+@[^\s@]+$/.test(text) ? text.slice(0, 320) : null;
}

