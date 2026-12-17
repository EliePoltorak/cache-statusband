# cache-statusband for Grok Build

A status line for [Grok Build](https://x.ai). It paints the session figures Grok already sends to a status-line command: model, reasoning effort, context window, prompt-cache token counts, and session cost. It also paints the weekly usage percentage and reset countdown from the newest credits reading Grok wrote to its log (the percentage `/usage` shows).

```
 Grok 4.7 ▶ High ▶ Ctx 29% · 287k/1M ▶ Cache read 80k · write 1.5k ▶ Week 40% · 3d2h ▶ Session $0.04
```

Each segment is a colour block. The arrow is `▶` (U+25B6), which does not need a special font. A figure that is neither in the status-line payload nor in a current weekly credits reading is left off the line. A zero Grok did send is shown as zero (except a context window size of zero, which is not a known size and is left off); a percent above zero that would round to 0 shows as `<0.1%` (the context percent, which Grok sends as a whole number, shows `<1%` or `>99%` when its token counts show it is not exactly 0 or 100), and one that would round to 100 without being 100 shows as `>99.9%` or `>100%`. The `40%` above is a sample. When the row is narrower than the band (Grok passes its width as `COLUMNS`), segments are dropped whole from the right until it fits, so a figure is never cut part-way (a wide character such as a CJK letter or an emoji is counted as one column, so a name containing them can still be cut). If even the first segment cannot fit on its own, the script prints nothing (a model name usually carries a version number too), and Grok then hides the row, so the transcript moves up a line. When the row comes back depends on Grok: it was not checked whether a hidden row is offered its width again after the pane is widened.

## What was ported

Grok Build 1.0.70 can run a script as the bottom row (`[ui.status_line]` `type = "command"`). This folder is that script, `statusline.mjs`.

| Claude mod feature | In this port |
| --- | --- |
| Model, effort, context size, session cost | Shown when Grok puts them on the status-line payload. After a resume, Grok counts the cost from the resume. |
| Cache token counts (`cache read`, `write`; `cache write` when only that count is sent) | Shown when `session_usage` includes them. These are cumulative counts, not a warm/cold flag. |
| Warm/cold cache, keep-warm pings, cold-send guard | Not ported. xAI prompt caching is automatic. Cache entries can be evicted at any time. There is no 5-minute or 1-hour lifetime you pay to rewrite, so there is nothing to keep warm and nothing to compact before a cold send. |
| Weekly usage and reset countdown | Shown when Grok's log has a current weekly credits reading: `creditUsagePercent` and a period whose type is weekly and whose end is still in the future. `/usage` shows this percentage. The status-line payload does not include it, so the script reads the newest `billing: fetched credits config` line Grok wrote and keeps only the percent, period type, period end, and fetch time. The figure is only as new as the last such line: grok 1.0.77 was seen logging it while a session starts (in one short session; whether `/usage` or a longer session logs it again was not checked). Once the reading is an hour old the band shows its age, for example `Week 24% (read 16h00m ago) · 3d10h`. A period end without a time-zone offset gives no reading. A reading whose time cannot be read, or is more than five minutes in the future, is marked `(read time unknown)`. |
| 5-hour usage | Not ported. The credits reading this script understands is the weekly period `/usage` shows. There is no 5-hour window in that reading. |
| Context measured from a reopened transcript | Not ported. The line uses `context_window.context_tokens` when Grok sends it. It does not parse the transcript. |
| `/board` of every local session | Not ported. Grok already lists sessions with `grok sessions list` and `/dashboard`. |

The script never reads, prints, or stores an auth token. It does not call a usage endpoint (the once-a-day update worker, below, is the only thing here that uses the network). Each readable log is re-read at most once every 290 seconds (a little under the suggested `refresh_interval`), even when it has no credits line (if the cache file cannot be read or written, every run re-reads it), and the result is kept per log in `cache-statusband-grok/usage.json` (under `%LOCALAPPDATA%` on Windows, under `$XDG_CACHE_HOME` or `~/.cache` elsewhere; a relative `XDG_CACHE_HOME`, `LOCALAPPDATA` or `CSB_USAGE_CACHE` is ignored, since the script runs in the repository Grok has open, and a relative `CSB_BILLING_LOG` or `GROK_HOME` shows no weekly segment; on Windows a path that starts with a single `\` or `/` counts as relative). A cache file that exists but cannot be read, was written in a newer format, or is not this cache at all (say a mistyped `CSB_USAGE_CACHE` naming another file), is left as it is, and every run then re-reads the log; only a file named `usage.json` that is empty, NUL-filled, carries a `v` of 2 in any other shape (its entries for other logs are then lost too), or is in one of the earlier single-entry formats of this cache, is replaced. The temporary file the cache is written through is always created fresh, so a link or pipe left at its name is never followed. If the newest finished credits line cannot be parsed, or lacks the percent or the period, no weekly segment is shown; only an unparseable line with no newline after it, one Grok is still writing at the very end of the log, is passed over. A log that cannot be read is not throttled: it keeps the last reading and is tried again on the next run. A reset that has already passed drops the weekly segment until Grok logs a new one. Four limits remain. First, the log is shared by every Grok session in one Grok home, so the band shows the newest credits reading any of them logged: sessions on different accounts in one home, or an account switch inside a running session, can show another account's figure until a session on the right account logs a new line, and for up to 290 seconds after it (the cached reading is kept that long). Second, two runs writing the cache at the same moment can put back an older reading for up to 290 seconds, since each writes the whole file. Third, the script does not check the payload's `schema_version`, so a later Grok that keeps a field's type but changes its meaning would be shown as is. Fourth, only the last 4 MB of the log are read, so once the newest credits line is more than 4 MB from the end, the cached reading stays in use (with its age shown once it is an hour old) even if that line would have replaced it.

## Updating itself

After it has printed its line, the status line starts a small background worker (`codex/plugins/cache-statusband-codex/src/update.mjs` in the same clone) when the last daily check is more than a day old, and goes on without waiting for it. The worker runs at the lowest priority with a 5-minute limit and asks only `https://api.github.com/repos/EliePoltorak/cache-statusband` (hard-coded; nothing changes it), without credentials, twice a day at most: which commit `main` points to, and whether every check of this repository's GitHub Actions on that commit passed (the three required checks, `Claude plugin tests`, `Codex and Grok on ubuntu-latest` and `Codex and Grok on windows-latest`, must all be there; a tip still running or missing one waits for the next day, and an older commit is never used).

Only then does it fast-forward your clone, and only when all of this holds: it fetches upstream `main` over https into a private ref and the commit it got has exactly the id the API named (a commit id is the hash of its content, so a rewritten URL or a mirror cannot hand over other code); the clone is the top folder of a git checkout on branch `main` with a clean `git status`; and its `HEAD` is an ancestor of that commit. It also refuses a clone whose own git config defines a `filter.*` driver, and, before even checking status, any `filter` attribute in the clone's `.git/info/attributes` or a `.gitattributes` in the worktree, index, `HEAD` or verified commit. Untracked attributes files (including ignored ones), sparse checkouts and assume-unchanged entries also block the update; your global and system attributes are switched off for its git calls, so a filter driver in your global git config (git-lfs, say) neither blocks the update nor runs. The update is `git merge --ff-only --no-overwrite-ignore`, so git refuses rather than replace an ignored file of yours, and the worker then checks that `HEAD` is that commit. It never touches a dirty or diverged clone, never overwrites ignored files, and removes its private ref. git is run by its full path from the absolute entries of `PATH`, with no shell and no prompt. The clone and its `.git` configuration belong to you and are trusted. What the updater guarantees is the verified content: the exact commit id, a check that it is in upstream `main`'s history, a clean status, no replacement objects, no overwriting of ignored files and no filters set through attributes. It also switches off a listed set of settings that run programs (hooks, fsmonitor, askpass, the `ext::` transport and signature verification); that is a list of what is switched off, not a promise about everything your git configuration could do. This runs from the clone itself, so nothing here claims more than that. Because the clone's files change, the status line you see after a fast-forward is the new version's. Grok and the Codex installer share a checkout lock. If an install is copying the plugin, Grok records that the checkout was busy and does not advance it; it tries again on a later daily check.

Upstream must never track a `.gitattributes` with a `filter` attribute (adopting git-lfs, say), because installed updaters refuse such commits.

State is one small file per clone in the temp folder, `cache-statusband-update-<16 hex digits of a hash of the clone's path>.json`, holding the time of the last check, the commit that passed and a one-line result (for example `updated`, or why it did not). A relative or missing temp folder starts nothing. Set `CACHE_STATUSBAND_AUTO_UPDATE=0` in the environment Grok starts in to turn it off. The terminal command link of the Codex port (`npm link`) points at this same checkout, so it moves with a fast-forward too, and the Codex plugin that Codex runs is its own installed copy and is not changed (see the Codex README's update notices). The status line's own figures still never call the network; only this worker does.

## Credits

The Claude Code mod this is ported from, and the two projects it is built on, are MIT-licensed:

- **[Cache Keeper](https://github.com/nateherkai/claude-code-mods) by Nate Herk.** Warm/cold tracking, keep-warm, the cold-send guard, and `/board`.
- **[ccstatusline](https://github.com/sirmalloc/ccstatusline) by Matthew Breedlove (sirmalloc).** The coloured segments, the arrow between them, and the choice of model, effort, context, and usage windows. No ccstatusline code is included.
- **[cache-statusband](https://github.com/EliePoltorak/cache-statusband)** for Claude Code, by Hameishiv. The status band, the usage readings, and measuring a reopened chat. This port started from that description. No file from that repo is copied here.

## Install

Requires Node.js on `PATH` (tested on Node v24.16.0; the tests need Node 20.11 or later, because they use `import.meta.dirname`) and Grok Build with the status-line command (this port was checked against `grok 1.0.70`).

Add this to `config.toml` in your Grok home (`$GROK_HOME`, by default `~/.grok`). The script looks for Grok's log under `$GROK_HOME`, or under your user profile folder (`%USERPROFILE%` on Windows, not `%HOME%`); if Grok's home is elsewhere, set `GROK_HOME` or `CSB_BILLING_LOG`. A repository config cannot set the row. Leave any existing keys in that file as they are. If `[ui.status_line]` is already there, this replaces that table only. `command` is the full path to `statusline.cmd` in your clone. Clone to a path without spaces: how Grok handles a quoted or spaced `command` path on Windows was not checked.

```toml
[ui.status_line]
type = "command"
command = "C:/path/to/cache-statusband/grok/statusline.cmd"
refresh_interval = 300
```

The command is the `.cmd` file alone. With grok 1.0.70 on Windows, a command string that joins `node` and a `C:/...` path is one filename, and starting it fails with `os error 123`. `statusline.cmd` moves to `%SystemRoot%\System32` (a local folder, so a clone on a network path maps no drive letter; it stops if the move fails), starts the `node` on your `PATH` with the script's full path, forwards the payload, and exits with Node's exit code. It never runs a `node` program from the repository Grok has open, which is the folder Grok starts it in, unless your `PATH` itself names a folder inside that repository.

This port was run only on Windows. On macOS or Linux, where a `.cmd` file cannot run, set `command` to node's full path followed by the script's, for example `/usr/local/bin/node /path/to/cache-statusband/grok/statusline.mjs` (find node's path with `command -v node`), quoting a path that contains spaces as you would at a prompt. Grok runs that line through `sh -c` in the open repository, so a bare `node` could pick up a program named `node` there if your `PATH` has an empty entry. That setup is untested.

`refresh_interval` re-runs the script while the session is idle, so the countdown moves, and a newer credits line shows up once Grok logs one (the script does not fetch the percent itself). That run reads the local log. It does not call the network (apart from the update worker's once-a-day check, below). Restart Grok after editing `config.toml`. The row is hidden on the welcome screen and while a subagent is full screen.

To turn the row off later, set `type = "disabled"` and restart.

## Check it without installing

From PowerShell, in this folder:

```powershell
node --test statusline.test.mjs
'{"model":{"display_name":"Grok 4.7"},"effort":{"level":"high"},"context_window":{"used_percentage":29,"context_tokens":287000,"context_window_size":1000000,"session_usage":{"cache_read_input_tokens":80000,"cache_creation_input_tokens":1500}},"cost":{"total_cost_usd":0.04}}' | node statusline.mjs
```

## License

MIT. See [LICENSE](LICENSE).
