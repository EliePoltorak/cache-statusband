# Cache Statusband

A status band and prompt-cache guard for coding agents. The main version is a Claude Code mod. It keeps a big chat's prompt cache warm, compacts a big chat before an expensive cold rewrite, resumes chats cut short by spent usage, and draws a colour-blocked status band above the prompt with the numbers you'd otherwise need a status line for.

```
 Opus 5.5 ▶ High ▶ Ctx 287k · Rewrite ≈ $2.29 ▶ ● Cache warm 42m ▶ Cold rewrites $4.10 (2) ▶ 5h 27% · 3h22m ▶ Week 33% · 5d19h ▶ Fable 6% ▶ Session $23 ▶ you@example.com
```

It works in the terminal and in the Desktop app's Code tab, so it replaces a command status line.

## Three versions

| Folder | Agent | What it covers |
|---|---|---|
| repository root | Claude Code | Everything below. |
| [`codex/`](codex/) | OpenAI Codex CLI | What Codex lets an add-on do: its built-in footer set up to show model, effort, context and 5-hour/weekly usage; a hook that reports a reopened session's last context size; a `board` command listing local sessions. |
| [`grok/`](grok/) | xAI Grok Build | A status-line command showing model, effort, context, cache token counts, weekly usage and session cost. |

The cache half (keep warm, the cold-send guard, rewrite costs) exists only in the Claude Code version. It is built around Anthropic's prompt cache, which expires after 5 minutes or an hour and charges extra to write again. OpenAI and xAI cache automatically, with no lifetime the user pays to renew, so there is nothing for it to act on there. Each port's README says what it ported, what it could not, and why.

## Credits and origin

Two MIT-licensed projects made this possible.

- **[Cache Keeper](https://github.com/nateherkai/claude-code-mods) by Nate Herk.** The Claude Code version started from his version 1.0.0, and his code is still its core: the warm/cold tracking, keep warm, the cold-send guard, `/board`, `/handoff`, the session-handoff skill, the pricing table and recording-mode masking. 
- **[ccstatusline](https://github.com/sirmalloc/ccstatusline) by Matthew Breedlove (sirmalloc).** The band's look (coloured segments, powerline-style arrows) and the choice of what to show (model, effort, context, 5-hour and weekly usage with reset times) follow ccstatusline. No ccstatusline code is used.

## What it adds to Cache Keeper

- **A status band, always shown.** Coloured segments for:
  - model and effort (terminal only, since the app's composer already shows them)
  - context size and the cost of rewriting it
  - cache state, and what this chat has already paid to rewrite cold caches (kept when the chat is reopened)
  - 5-hour and weekly usage with time to reset
  - weekly Fable usage
  - session cost
  - the signed-in account's email (terminal only; masked while recording mode is on), or a seat label when a seat file is configured
- **Weekly Fable usage.** Read from the same usage endpoint the app's usage card reads, through the session's own credential (the mod never sees the token). One check every 5 minutes, shared by every open session, and it honours the server's `Retry-After`. No model tokens are spent.
- **Reopened chats are measured before you send.** When you resume or reopen a chat, the mod reads the end of its transcript: the last reply's token usage is what your first message will re-read, and its time says how cold the cache is. So you see the real context size and the cache's age straight away, and the cold-send guard can compact before your first message goes. A transcript over 4 MB is too big for the Desktop app to read, so the mod also keeps each chat's last context size and time in its own store and falls back on that.
- **A cold chat compacts first.** When a chat over the guard's size has sat past its cache's lifetime and a message arrives, whether you typed it or it came from something else (another session, a task notification, a schedule, the app itself), the mod runs `/compact` and then sends the message, with no dialog, so the cold read is of a short summary rather than the whole chat. The same goes for a big chat reopened, or moved to another account, since its last reply, and for Claude Code's own continue after a usage limit resets (Claude Code may say its timed continue did not run, though a continue you accepted can disappear silently. A toast explains that the mod sends it after compacting. If the resend fails, check the chat before trying again, since another retry is not guaranteed). It skips attachments (a resend would drop the file, so when a compaction would otherwise have run you are asked to send yours anyway or cancel, and otherwise it goes as typed; anything but "Send anyway", including text typed under Other, cancels (a dismissed dialog sends it as typed, unless the chat changed meanwhile, when its text goes back in the prompt box), and Cancel puts its text back in the prompt box when it can and says so when it cannot), a plain `claude -p` run's prompt, slash commands and prompts of yours with an `@` mention (they go as typed, since a resend could not run the command or attach the file), engine notices (an idle notice, a delivery receipt or a recognized silent review follow-up), chats that have grown by less than 100k tokens since their last compaction (or since a compaction the compactor refused; a chat never compacted needs 100k tokens in all, so with `/cache big` set lower, one between the two goes as typed; the mod saves these thresholds with the chat when the local store is available), a prompt of yours carrying context another plugin added (a resend cannot carry it), a prompt whose origin Claude Code could not classify (a teammate's, or yours through a channel it cannot vouch for: a resend could keep neither), a second try within 2 minutes of one that failed (a rotation's wake-up and auto-resume may retry, since the new account may succeed), or while one is still running. A message that arrives while the compaction runs waits and goes after it, in order (a slash command, an attachment, an engine notice, a plain `claude -p` run's prompt, a prompt of yours with an `@` mention, or one whose origin Claude Code could not classify does not wait: it goes straight on, ahead of any message still waiting), and a message that cannot be sent again is put back in the prompt box, together with the ones behind it (if the prompt box cannot take them, as under a dialog, or when it holds a slash command you typed, they are logged and the toast shows the start of the first three, masked while recording, or only the length of one that starts with a word over 200 characters long, and counts the rest), after a blank line so it does not run into what you have typed. If you `/clear`, `/resume` or `/fork` while a compaction is running, the messages waiting on it are put back in the prompt box rather than sent into the new chat; a message from another session or a task is resent marked with who sent it, as a message from the mod and not as the person's own words (another plugin's prompt sent as the person's own words is resent as the person's). A resend Claude Code holds for over 10 minutes is left to it, and the ones behind it go back to the prompt box. Each decision is logged, in local time, to `~/.claude-shared/state/cache-keeper-cold-compact-log-<session id>.txt` when that folder exists; past 512 Ki characters a file keeps only its newest lines, and a message over 32 Ki characters is logged cut to its first 32 Ki, with its full length. Any message that could be neither resent nor put back, up to 4 MiB, is also kept whole in `cache-keeper-lost-<session id>-<epoch ms>-<n>.txt`. These optional logs and recovery files can contain sensitive text. Review them before removing old copies you no longer need. When it can run Node, the mod checks at most once an hour and removes other chats’ cold-compact logs last modified over 30 days ago. It never removes lost-message files, or a log that holds the text of a message or records one it could not deliver.
- **Recovering interrupted sends.** While a message waits for compaction or delivery, the mod saves its full text in the local plugin store, even without the optional log folder. It removes that copy after a successful send or return to the prompt box. It prunes leftover copies after 30 days while running. If a restart interrupted the queue, open the same chat with an empty prompt box and run `/cache recover`. Review the drafts, including any messages from other senders, and remove the heading and anything already sent before you submit. Recovery never sends automatically. If the store refuses a write, keep the chat open until the send finishes.
- **Auto-resume after usage renews (opt-in).** When a turn is cut short because the plan's usage ran out, the band shows `⏸ resumes <time>` and the chat is sent "Resume" a minute after the full window resets. Only usage exhaustion arms it: a short throttle or an overload does not. Anything sent to the chat first cancels it. Auto-resume compacts first only when the cold-send guard is enabled and the chat is cold and large enough. The Desktop app's "Try again" prompt is drawn by the app itself, which a mod cannot remove, so it may stay on screen; the resume goes to the session either way.
- **Usage on a fresh or reopened chat.** Until a chat has made its own request, the 5-hour and weekly figures come from the freshest open chat on the same account, then from the shared usage check.

## Requirements

- Claude Code with mods turned on for your account (run `claude plugin test` in any folder: "no hooks module to load" means mods can load).
- `gh` (GitHub CLI) only if you use the PR setting below.

## Install

At the prompt of a terminal session:

```
/plugin install cache-statusband --marketplace EliePoltorak/cache-statusband
```

From a shell:

```bash
claude plugin install cache-statusband --marketplace EliePoltorak/cache-statusband
```

In the Desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `EliePoltorak/cache-statusband`, then **Add plugin**.

If you also have Nate Herk's `cache-keeper` installed, turn one of them off: they track the same thing.

### Updates

Claude Code installs new versions of a plugin by itself only when auto-update is on for its marketplace, and that is off by default for marketplaces outside Anthropic. Turn it on in `/plugin`, **Marketplaces**, `cache-statusband`, **Turn on auto-update**, or in `~/.claude/settings.json`. Installing the plugin usually adds a `cache-statusband` entry under `extraKnownMarketplaces` already: add `"autoUpdate": true` to that entry rather than pasting a second `extraKnownMarketplaces`. If there is no entry, add this one under `extraKnownMarketplaces`:

```json
"cache-statusband": {
  "source": { "source": "github", "repo": "EliePoltorak/cache-statusband" },
  "autoUpdate": true
}
```

Claude Code then checks in the background and installs whatever is on `main`. `.claude-plugin/plugin.json` names no version on purpose: Claude Code treats each new commit as an update, where a version number would have to be raised by hand before anyone received it.

An update takes effect once Claude Code restarts, or after `/reload-plugins` (Claude Code's notice that the plugin was updated shows only briefly, so a restart is the dependable route). Don't reload or restart while a cold chat still has messages queued behind its compaction: either one interrupts delivery. Use `/cache recover` in that chat to check for saved drafts.

If you only use Desktop and cannot run the terminal update command, enable auto-update in the settings file above, leave time for the background update, then restart Desktop. This does not guarantee an immediate refresh.

In a terminal, plugin auto-update is skipped, and the menu item hidden, while Claude Code's own auto-updater is turned off, for example by `DISABLE_AUTOUPDATER`, `DISABLE_UPDATES` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; setting the environment variable `FORCE_AUTOUPDATE_PLUGINS` to `1` before starting Claude Code updates plugins anyway. From a terminal you can always update by hand: `claude plugin update cache-statusband@cache-statusband`, or **Update marketplace** in `/plugin`.

### Codex and Grok updates

The Codex and Grok ports check once a day, from inside what they already run, whether upstream `main` has a newer commit whose GitHub checks all passed. The Grok status line then fast-forwards its clone to that commit; the Codex hook shows a PowerShell command at each session start while that update is pending. Run it to install exactly the named commit. Neither runs unless it is quiet to do so, neither delays a session, and `CACHE_STATUSBAND_AUTO_UPDATE=0` in the environment turns both off. Details: [`codex/README.md`](codex/README.md#update-notices) and [`grok/README.md`](grok/README.md#updating-itself). The Claude Code port is unaffected (see Updates above).

## Commands

| Command | What it does |
|---|---|
| `/cache` | Status and settings: `ttl 5\|60\|auto` (`auto` assumes the 1-hour cache unless a request or the last assistant usage in a reopened transcript reports its TTL, and so do keep warm, the cold-send guard and the cost figures; on the 5-minute API cache set `ttl 5`; like every `/cache` setting it applies to every session on this machine), `guard on\|off`, `big 150k`, `alerts on\|off`, `autowarm 8\|off` |
| `/keepwarm [hours\|off]` | Keep this chat's cache warm (default 4 hours) |
| `/board` | Every local Claude Code chat: state, context, cache, cost |
| `/handoff [continue]` | Session handoff, then clear this chat and continue with it |

## Optional settings

Everything below is off by default. Set the values in Claude Code's config menu, or in `~/.claude/settings.json` under `pluginConfigs`:

| Setting | What it does |
|---|---|
| `seatFileTerminal` | For account rotators: a file holding the active seat's label (e.g. `~/.claude-cli-accounts/.active`). Read when a session starts: the band shows `seat <label>` in place of the account email. A running session keeps the account it signed in with, so a change counts (and marks the cache cold) only once the rotator's wake-up prompt reaches that session. |
| `seatFileDesktop` | The same for sessions the Desktop app runs, so each seat keeps its own usage reading. |
| `rotatorWakePattern` | A regular expression matching the prompt an unattended account rotator types after rotating. That prompt marks the cache cold and, when the seat file for the session's own surface is set (`seatFileTerminal` in the terminal, `seatFileDesktop` in the app), takes up the new account's seat at once; it is compacted first even within 2 minutes of a failed try, since the new account may succeed. |
| `autoResume` | `true` to turn on auto-resume (above). Off by default because it spends usage without asking. |
| `prPattern` | A regular expression whose first group is a PR number, matched against a chat's first prompt (e.g. `(?:^\|\s)/?merge-pr\s+#?(\d+)`). Keep warm then stops once `gh` reports that PR merged or closed. |

## Fonts

The arrows are `▶` (U+25B6), which every font has. The true Powerline arrow (U+E0B0) needs a Nerd Font in the terminal and has no font in the Desktop app.

## License

MIT. See [LICENSE](LICENSE), which keeps Nate Herk's copyright notice.
