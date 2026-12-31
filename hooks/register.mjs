// Cache Keeper: watches this session's prompt cache, keeps big caches warm on
// request, compacts a big chat before a cold send, and shows every local
// session on one board (/board).
//
// Why: each request re-reads the whole context. From the cache that costs about
// a tenth of normal input. Once the cache expires (1 hour idle on a subscription,
// 5 minutes on the default API TTL), the next message writes the whole context
// again at 1.25x to 2x input. A cache read also restarts the timer, so a tiny
// ping before expiry costs a fraction of a rewrite.

import { rewriteCost, requestCost, totalInput, cachedShare, priceFor } from './pricing.mjs'
import { tokens, usd, minutes, clock, clip, basename, pad } from './fmt.mjs'
import { makeMasker } from './privacy.mjs'

const MIN = 60000
const HEARTBEAT_EVERY = 30000
const PANE = 'cache-board'

// This session
const S = {
  id: '',
  cwd: '',
  label: '',
  model: '',
  lastActivity: 0, // last main-loop request or keep-warm ping that touched the cache
  ctx: 0,
  window: 0,
  costUsd: 0,
  ttlMin: 60,
  ttlSource: 'default',
  coldRestarts: [],
  working: false,
  turnId: '', // the main loop's running (or last) turn
  waitingSince: 0,
  waitingFor: '',
  tool: '',
  lastTurnEnd: 0,
  keepWarm: false,
  keepWarmUntil: 0,
  pings: 0,
  pingUsd: 0,
  lastPingAt: 0,
  warnedFor: 0,
  agentsRunning: 0,
  rateLimits: [],
  seat: '', // the signed-in account label the rotator last wrote
  seatChangedAt: 0, // when that label last changed: the new account's cache is empty
  reopenedAt: 0, // when this process picked the chat up from its record: a reopened chat's cache is gone
  floor: 0, // context size right after the last compaction: what compacting can't shrink
  autoWarm: true, // false once keep warm is turned off by hand in this session
  pr: 0, // a merge-pr session's PR: keep warm stops once it merges or closes
  prCheckedAt: 0,
  effort: '', // the main loop's effort, as its last request named it
  account: '', // the signed-in account's email, shown when no seat file is configured
  resumeAt: 0, // when an out-of-usage chat sends itself "Resume"; 0 when none is pending
  fable: null, // { percentUsed, resetsAt } from the plan's per-model weekly limits
  planWindows: [], // 5h and weekly from the same reading, for a session that has sent nothing yet
}

const settings = { bigTokens: 150000, guard: true, ttlMin: 0, alerts: true, keepWarmHours: 4, autoWarmHours: 8 }
const names = { cache: 'cache', keepwarm: 'keepwarm', board: 'board', handoff: 'handoff' }

let now = 0
let home = ''
let lastHeartbeat = 0
let lastPrune = 0
let rec = { on: false, strict: false }
let mask = (s) => s
let fleet = [] // heartbeats of every session, this one included
const alerted = new Map() // sessionId -> state or warning key already announced
let paneOpen = false
let justCompacted = false
let compactedCold = false
let compactRuns = 0 // cold compactions this mod has started: only the latest run clears compactLive
let compactLive = false // the latest is still running, waited on or not: past its deadline too, for as long again
let manualLive = 0 // /compact runs the person (or another plugin) started, still under way (each for 20 minutes at most)
const orphans = new Map() // chat epoch -> that chat's queue, held while its drain's resend is out, so it goes back in arrival order
const compacting = () => compactLive || manualLive > 0
let compactTriedAt = 0 // when a cold compact last failed or was refused: no retry for 2 minutes
let pending = null // messages waiting on the compaction under way, in arrival order
let chatEpoch = 0 // raised on /clear, /resume and /fork: a compaction started for one chat leaves the next one alone
let draining = false // the compaction is over and the queue is being resent: the person's own prompts no longer wait
let liveHb = null // this session's heartbeat as the mod found it on loading: under three beats old means a reload in a live process, not a reopen
let entry = '' // CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' for the app, 'sdk-cli' for a -p run, 'cli' for the REPL
let logDir = null // whether the cold-compact log's folder exists (checked once): $.fs.write would make it
let refusedAt = 0 // the context size a compaction was last refused at: no cold compact until it grows 100k past it
let logChain = Promise.resolve() // one log write at a time in this process
let handoffPending = false
let seatFile = ''
let onTerminal = false

// Setup-specific behaviour, all off unless the plugin's userConfig turns it on (see README)
const cfg = {
  seatFileTerminal: '', // a file holding the signed-in account's label, as an account rotator writes it
  seatFileDesktop: '',
  rotatorWake: null, // the prompt an unattended account rotator types after rotating: with a seat file set it takes the new seat at once, and it compacts even right after a failed try
  prPattern: null, // a first prompt naming a PR: keep warm stops once that PR merges or closes
  autoResume: false, // send "Resume" to a chat cut short by exhausted usage once it renews
}

// A bad pattern in the settings turns that feature off rather than failing the load
export function pattern(text, flags) {
  if (!text) return null
  try {
    return new RegExp(text, flags)
  } catch {
    return null
  }
}

// The handoff flow. When /session-handoff runs (the band's button, /handoff, a
// typed command, or Claude calling the skill), the answer of the turn it starts
// is captured and saved to a file. "clear and continue" then runs /clear and
// sends the handoff as the fresh chat's first prompt.
const HANDOFF_SKILL = /(^|:)session-handoff$/
const H = {
  armed: false,
  notTurn: '', // a turn already running when the handoff was queued: not the handoff's
  askAfter: false, // /handoff asks "clear and continue?" once the handoff is in
  text: '',
  path: '',
  continuing: false,
}

function armHandoff(insideTurn) {
  H.armed = true
  H.notTurn = insideTurn ? '' : S.working ? S.turnId : ''
}

// The handoff without any preamble Claude put before its heading
function handoffBody(answer) {
  const text = String(answer || '').trim()
  const i = text.indexOf('# Session Handoff')
  return i > 0 ? text.slice(i) : text
}

function fileStamp(ms) {
  const d = new Date(ms)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`
}

async function saveHandoff($, text) {
  const project = basename(S.cwd).replace(/[^A-Za-z0-9-]+/g, '-') || 'session'
  const path = `${home || '.'}/.claude/mods-data/cache-keeper/handoffs/${fileStamp(now)}-${project}-${S.id.slice(0, 8)}.md`.replace(/\\/g, '/')
  await $.fs.write(path, text + '\n')
  return path
}

async function captureHandoff($, e) {
  H.armed = false
  H.notTurn = ''
  const askAfter = H.askAfter
  H.askAfter = false
  const body = e.reason === 'answer' ? handoffBody(e.answer) : ''
  if (body.length < 200) {
    $.ui.toast('The handoff turn ended without a handoff, so nothing was saved.', { timeoutMs: 8000 })
    return
  }
  H.text = body
  try {
    H.path = await saveHandoff($, body)
  } catch {
    H.path = ''
  }
  const saved = H.path ? `Handoff saved to ${H.path}.` : 'Handoff captured (the backup file could not be written).'
  $.ui.toast(`${saved} Press c on the band or type /${names.handoff} continue to clear and continue.`, { timeoutMs: 15000 })
  // Off the hook: the turn is ending, and a dialog would hold it open
  if (askAfter) $.clock.after(300, () => offerContinue($).catch(() => {}))
}

async function offerContinue($) {
  if (!H.text) return
  let answer = ''
  try {
    answer = await $.ui.ask('Handoff saved. Clear this chat and continue with it in a fresh context?', ['Clear and continue', 'Keep this chat'])
  } catch {
    return // dismissed: the band button and /handoff continue still work
  }
  if (answer === 'Clear and continue') await clearAndContinue($)
}

function continuationPrompt() {
  const where = H.path ? ` (saved at ${H.path})` : ''
  return `Handoff from my previous session${where}:\n\n${H.text}`
}

async function clearAndContinue($) {
  if (H.continuing) return
  if (!H.text) {
    $.ui.toast(`No handoff ready. Press h on the band or type /${names.handoff} first.`, { timeoutMs: 8000 })
    return
  }
  if (S.working) {
    $.ui.toast('Claude is still working. Clear and continue once this turn ends.', { timeoutMs: 8000 })
    return
  }
  const text = continuationPrompt()
  const path = H.path
  H.continuing = true
  $.ui.invalidate('ui.render')
  try {
    await $.command.run({ command: 'clear', args: '' })
  } catch (err) {
    H.continuing = false
    $.ui.invalidate('ui.render')
    $.ui.toast('Could not run /clear: ' + clip(String((err && err.message) || err), 100) + (path ? ` The handoff is saved at ${path}.` : ''), { timeoutMs: 10000 })
    return
  }
  H.text = ''
  H.path = ''
  try {
    const r = await $.prompt.submit({ text, asUser: true })
    // refused by the host (a Stop, a limit, another hook): treat it like a failure, not a send
    if (r && r.drop !== undefined) throw new Error(String(r.drop))
  } catch {
    // Not sent: leave it in the prompt box for one Enter
    let filled = false
    try {
      // append after a blank line, through the box lock: messages /clear just put back must not be replaced or run into
      filled = !!(await boxSerial($, () => putBackNow($, [{ text }], false)))
    } catch {
      filled = false
    }
    // not in the box either: the log (and its lost-message file) is then the handoff's only copy
    if (!filled) coldLog($, { action: 'not-resent', text })
    $.ui.toast(filled ? 'Cleared. The handoff is in the prompt box, after anything already there: check it, then press Enter.' : `Cleared, but the handoff could not be sent.${path ? ` It's saved at ${path}.` : ''}`, { timeoutMs: 10000 })
  } finally {
    H.continuing = false
    $.ui.invalidate('ui.render')
  }
}

// Runs the /session-handoff skill as if you typed it. The engine queues it
// until Claude finishes the current turn.
async function runHandoff($) {
  if (handoffPending) {
    $.ui.toast('Session handoff is already queued.')
    return
  }
  try {
    const commands = await $.command.list()
    const cmd = commands.find((c) => c.name === 'session-handoff') || commands.find((c) => HANDOFF_SKILL.test(c.name))
    if (!cmd) {
      H.askAfter = false
      $.ui.toast('No /session-handoff skill in this session.', { timeoutMs: 8000 })
      return
    }
    handoffPending = true
    armHandoff(false)
    $.ui.invalidate('ui.render')
    $.ui.toast(S.working ? 'Session handoff queued: it runs when Claude finishes this turn.' : 'Running /session-handoff.')
    await $.command.run({ command: cmd.name, args: '' })
  } catch (err) {
    H.armed = false
    H.askAfter = false
    $.ui.toast('Could not start /session-handoff: ' + clip(String((err && err.message) || err), 100), { timeoutMs: 8000 })
  } finally {
    handoffPending = false
    $.ui.invalidate('ui.render')
  }
}

function ttlMin() {
  return settings.ttlMin || S.ttlMin
}

// A rotation moves the session to another account, whose cache is empty
function rotatedCold() {
  return S.seatChangedAt > S.lastActivity
}

// A chat reopened in a new process misses its cache whatever the clock says (45 of 48 reopens
// measured 2026-11-03, inside the hour too: the new process's system prompt differs). Its first
// request settles it. We assume in-process /resume is cold too, but have no measured miss rate.
// The 2026-12-13 local check of 29 typed resumes found no measurable samples: 28 candidate
// transcripts were missing and one command had no later prompt. A different session's next prompt
// alone cannot establish a same-process resume. Before treating it as warm, require at least 20
// confirmed in-process samples with at least 90% of first-turn input read from cache (#10).
function reopenedCold() {
  return !!S.lastActivity && S.reopenedAt > S.lastActivity
}

// A /compact the compactor refuses still returns, its output line saying so ("Not compacted · fast-jev: below 5% minimum")
const REFUSED = /\bnot compacted\b/i
const refused = (r) => REFUSED.test(String((r && r.text) || ''))

// The next request writes the shorter context: no TTL evidence and nothing to warn about
function markCompacted() {
  // a compaction of a cold cache (Claude Code auto-compacts a big chat as it is sent) still pays a rewrite
  const left = msLeft(S.lastActivity, ttlMin())
  compactedCold = compactedCold || (left !== null && left <= 0) || rotatedCold() || reopenedCold()
  justCompacted = true
  refusedAt = 0
  S.lastActivity = 0
}

// Terminal sessions run on the CLI rotator's accounts, desktop ones on the app rotator's seats
// The signed-in account, as Claude Code keeps it in .claude.json: what the band shows
// in place of a seat when no seat file is configured
async function readAccount($) {
  try {
    const dir = await $.env.get('CLAUDE_CONFIG_DIR')
    const o = JSON.parse(String(await $.fs.read(`${(dir || home).replace(/\\/g, '/')}/.claude.json`))).oauthAccount || {}
    S.account = String(o.emailAddress || o.displayName || '')
  } catch {
    // an API-key session, or no file: no account to show
  }
}

// A running session keeps the account it signed in with: the seat file names the account the
// rotator moved to, which reaches only a session it then wakes. So the seat is read at start,
// and a change is taken only from the wake-up prompt (`adopt`)
async function readSeat($, adopt = false) {
  if (!seatFile || (S.seat && !adopt)) return
  let seat = ''
  try {
    if (!(await $.fs.exists(seatFile))) return
    seat = String(await $.fs.read(seatFile)).trim()
  } catch {
    return
  }
  if (S.seat && seat && seat !== S.seat) {
    S.seatChangedAt = now
    // the old account's readings: borrow or fetch the new one's until a request measures them
    S.rateLimits = []
    S.fable = null
    S.planWindows = []
    planNext = 0
    await readAccount($)
  }
  if (seat) S.seat = seat
}

// Compacting on a cold cache pays only when it frees a real share of the context
function worthCompacting() {
  return S.ctx >= settings.bigTokens && S.ctx - Math.max(S.floor, refusedAt) >= 100000
}

// Run off the hook: a command started inside a hook the session waits on is refused
// Auto-resume: a turn cut short by an exhausted plan window gets "Resume" once it renews.
// Only usage exhaustion: a short throttle, an overload or any other error is left alone.
const USAGE_SPENT = /usage limit|limit reached|hit your limit|out of (extra )?usage|limit will reset|resets? (at|in)\b/i
const RESUME_FALLBACK = 60 * MIN // no reset time known: try once an hour, three times at most
let resumeTries = 0

// The windows that are full, from the freshest reading this session has
export function spentWindows(limits, fable, model) {
  const full = limits.filter((l) => (l.percentUsed || 0) >= 100)
  if (fable && fable.percentUsed >= 100 && /fable/i.test(String(model))) full.push({ kind: 'fable', ...fable })
  return full
}

// When to resume: a minute after the last full window resets; null when no reset time is known
export function resumeTime(full, at) {
  const times = full.map((l) => Date.parse(l.resetsAt || '')).filter((t) => t > at)
  return times.length ? Math.max(...times) + MIN : null
}

function armResume($, details) {
  let limits = S.rateLimits.length ? S.rateLimits : borrowedLimits(fleet, { seat: S.seat, desktop: !onTerminal }, now)
  if (!limits.length) limits = S.planWindows
  const full = spentWindows(limits, S.fable, S.model)
  if (!full.length && !USAGE_SPENT.test(String(details || ''))) return // not usage exhaustion
  const at = resumeTime(full, now)
  if (!at && resumeTries >= 3) {
    $.ui.toast('Auto-resume gave up: no reset time is known. Send a message once usage renews.', { timeoutMs: 15000 })
    return
  }
  S.resumeAt = at || now + RESUME_FALLBACK
  if (!at) resumeTries++
  $.ui.toast(`Out of usage. This chat resumes on its own at ${clock(S.resumeAt)}.`, { timeoutMs: 15000 })
  $.ui.invalidate('ui.render')
}

// From the heartbeat tick: send "Resume" once its time has come, as the person's own word
async function resumeStep($) {
  if (!S.resumeAt || now < S.resumeAt || S.working) return
  S.resumeAt = 0
  $.ui.invalidate('ui.render')
  // a queue waiting on a compaction takes it in turn, never ahead of the messages already there
  const left = msLeft(S.lastActivity, ttlMin())
  const cold = rotatedCold() || reopenedCold() || (left !== null && left <= 0)
  if (pending || (settings.guard && cold && !justCompacted && worthCompacting() && !compacting())) {
    compactThenSend($, { text: 'Resume', origin: { kind: 'plugin', name: 'cache-keeper auto-resume' } }, true)
    return
  }
  for (const asUser of [true, false]) {
    try {
      await $.prompt.submit({ text: 'Resume', ...(asUser ? { asUser } : {}) })
      return
    } catch {
      // try the plugin's own voice next
    }
  }
}

// Save the queue before returning a drop to the host. Recovery is manual: the host
// may have accepted a resend just before a crash, so automatic replay can duplicate it.
let queueSeq = 0
const queuePrefix = (sid) => 'queued:' + encodeURIComponent(sid) + ':'

async function saveQueued($, msg) {
  if (!msg.sid) return null
  const key = queuePrefix(msg.sid) + now + ':' + String(++queueSeq).padStart(8, '0') + ':' + Math.random().toString(36).slice(2)
  try {
    await $.store.set(key, { at: now, text: msg.text })
    return key
  } catch {
    $.ui.toast('The queue could not be backed up. Keep this chat open until the message is sent.', { timeoutMs: 15000 })
    return null
  }
}

async function forgetQueued($, msg) {
  try {
    const key = await msg.saved
    if (key) await $.store.delete(key)
  } catch {
    // A leftover copy is safer than resending a message the host already accepted.
  }
}

async function recoverQueued($) {
  const sid = S.id
  const epoch = chatEpoch
  if (!sid || pending || draining) return { text: 'Wait until the current send finishes before recovering messages.' }
  try {
    const keys = (await $.store.keys()).filter((k) => k.startsWith(queuePrefix(sid))).sort()
    const rows = []
    for (const key of keys) {
      const row = await $.store.get(key)
      if (row && typeof row.text === 'string') rows.push({ text: row.text, saved: key })
    }
    if (!rows.length) return { text: 'No queued messages to recover in this chat.' }
    const filled = await boxSerial($, async () => {
      if (epoch !== chatEpoch || pending || draining) return false
      const box = await $.prompt.read()
      if (!box || box.text !== '') return false
      if (epoch !== chatEpoch || pending || draining) return false
      return fillBox($, 'Recovered drafts (check before sending):\n\n' + rows.map((row) => row.text).join('\n\n'), 'append')
    })
    if (!filled) return { text: 'Recovery needs an empty prompt box in the original chat. The copies are still saved.' }
    for (const row of rows) await forgetQueued($, row)
    return { text: 'Recovered into the prompt box. Check the destination and remove anything already sent before submitting.' }
  } catch {
    return { text: 'The saved queue is unavailable. Try again later.' }
  }
}

// `from` names a sender other than the person (a peer, a task notification): the resend says so,
// and goes in without `asUser`, so the model reads it as the mod's message, not the person's own words
// `logged` writes the compaction's outcome to the log, as for an unattended message, whatever the modes
function compactThenSend($, e, unattended, from = '', logged = false) {
  // the ways to submit it, in order: `true` is asUser, `false` omits it
  const modes = from ? [false] : unattended ? [true, false] : [true]
  const msg = { text: from ? `[${from} message, resent by cache-keeper]\n${e.text}` : e.text, raw: e.text, attachments: e.attachments, unattended, logged: logged || unattended, modes, sid: S.id }
  msg.saved = saveQueued($, msg)
  const drop = { drop: 'cache-keeper: compacting first on a cold cache; the message is sent again once that finishes' }
  // Claude Code tracks its own timed continue and, dropped, reports that it did not run: say that it still will
  if (e.isMeta && e.origin && e.origin.kind === 'auto-continuation') $.ui.toast("Claude Code may say its automatic continue did not run: cache-keeper is compacting this cold chat first and sends the continue after it.", { timeoutMs: 15000 })
  // a compaction is already under way: this message waits behind the ones before it
  // every message that joins a queue is logged with its text: it has been dropped, so a reload would leave no other copy
  if (pending) return coldLog($, { origin: sender(e), action: 'queued-behind-compact', text: e.text, sid: S.id }), pending.push(msg), msg.saved.then(() => drop)
  pending = [msg]
  // the head is the one message no other line records: it has already been dropped, so its text is logged
  coldLog($, { origin: sender(e), action: 'queued-head', text: e.text, sid: S.id })
  // the chat this queue belongs to: a /clear before the timer fires hands it back, and this run must not take the next chat's
  const epoch = chatEpoch
  // a throw must not leave the queue set, or every later message would wait forever: send what is left as is
  // only once the copy is saved: this hook stays open until then, and the host refuses a /compact and a resend from an open prompt hook
  return msg.saved.then(() => {
    $.clock.after(50, () => epoch === chatEpoch && runCompactThenSend($).catch(() => epoch === chatEpoch && drain($, epoch).catch(() => {})))
    return drop
  })
}

// Who sent a prompt, for the resend's first line and the log: the kind, and a plugin's or server's name
const sender = (e) => {
  const o = e.origin || {}
  return [o.kind || 'none', o.name || o.server || ''].filter(Boolean).join(' ')
}

// The host skips only the calling hook, so a resend made from a timer (auto-resume, a drain) can reach this
// plugin's own prompt.submit hook: this is required, not defensive. Such a resend must pass, never queue or compact again
const ownPrompt = ($, e) => !!e.origin && e.origin.kind === 'plugin' && (!e.origin.name || e.origin.name === $.plugin.name)

// Local wall-clock time with its offset (owner rule: log times are local, not UTC)
function localStamp(ms) {
  const off = -new Date(ms).getTimezoneOffset()
  const hm = (n) => String(Math.floor(Math.abs(n) / 60)).padStart(2, '0') + ':' + String(Math.abs(n) % 60).padStart(2, '0')
  return new Date(ms + off * MIN).toISOString().slice(0, -1) + (off < 0 ? '-' : '+') + hm(off)
}

// The cold-compact decisions, on disk, so a session's own behaviour can be checked afterwards
// One file per session, so sessions never overwrite each other's lines; writes in this process run one at a time.
// shortcut: $.fs has no append, so read + rewrite; the file keeps only its newest ~256 Ki characters once it passes
// 512 Ki, so it never nears the host's 4 MiB read limit (past which every later line would be lost)
// counted in characters: a character can take up to 4 bytes, so 1 Mi characters stays under the host's 4 MiB read
const LOG_KEEP = 256 * 1024
const LOG_MAX = 512 * 1024
// LOG_TEXT bounds one line's message text far below LOG_KEEP, so a trim can never take a whole log with one line;
// `fields.sid` files a line under the chat a queued message belonged to, not the one current when it was logged
// (an eighth of LOG_KEEP: JSON escaping can grow a text up to six times)
const LOG_TEXT = 32 * 1024
let lostSeq = 0 // two lost messages in the same millisecond still get files of their own
const stateDir = () => `${home.replace(/\\/g, '/')}/.claude-shared/state`
const coldLogName = (sid) => `cache-keeper-cold-compact-log-${sid || 'unknown'}.txt`
function coldLog($, fields) {
  const text = typeof fields.text === 'string' && fields.text.length > LOG_TEXT ? { text: fields.text.slice(0, LOG_TEXT), textLen: fields.text.length } : {}
  const sid = fields.sid || S.id
  const line = `${JSON.stringify({ t: localStamp(now), sid, ctx: S.ctx, ...fields, ...text })}\n`
  const dir = stateDir()
  const path = `${dir}/${coldLogName(sid)}`
  logChain = logChain.then(async () => {
    try {
      if (logDir === null) logDir = await $.fs.exists(dir)
      if (!logDir) return
      // a message neither resent nor put back has the log as its only copy: its whole text goes first to a
      // file of its own, never trimmed, so a clipped line or a failed log write cannot take it.
      if (fields.action === 'not-resent') {
        try {
          await $.fs.write(`${dir}/cache-keeper-lost-${sid || 'unknown'}-${now}-${++lostSeq}.txt`, fields.text)
        } catch {
          // the log line below still records it
        }
      }
      let old = ''
      if (await $.fs.exists(path)) {
        old = await $.fs.read(path)
        if (typeof old !== 'string') return // unreadable: lose this line rather than the file
        // too big: drop the oldest lines, cutting at a line boundary
        // (no line boundary in the kept window: cut at the window, or one huge line would stop the trim)
        if (old.length > LOG_MAX) {
          const cut = old.indexOf('\n', old.length - LOG_KEEP)
          old = cut < 0 ? old.slice(old.length - LOG_KEEP) : old.slice(cut + 1)
        }
      }
      await $.fs.write(path, `${old}${line}`)
    } catch {
      // logging never blocks a send
    }
  })
  return logChain
}

const COMPACT_DEADLINE = 10 * MIN
const TIMED_OUT = Symbol('timed out')

// A slow host can still be closing the prompt hook when this runs, and refuses command.run until it has: that one refusal is
// tried again after a wait, so a cold chat is still compacted. Any other error throws at once.
// shortcut: three retries (1 s, 3 s, 10 s); past that the drain sends the message as typed, and the log says compact-failed
const HOOK_HELD = /called from a prompt\.submit hook/i
// `moved` says whether the chat changed since: never compact the next one
export async function compactRetry($, moved) {
  for (let i = 0; ; i++) {
    try {
      return await $.command.run({ command: 'compact', args: '' }) // async: a synchronous throw rejects here
    } catch (err) {
      const why = String((err && err.message) || err)
      if (i >= 3 || !HOOK_HELD.test(why)) throw err
      coldLog($, { action: 'compact-retry', attempt: i + 1, error: clip(why, 200) })
      await new Promise((res) => $.clock.after([1000, 3000, 10000][i], () => res(0)))
      if (moved()) throw err
    }
  }
}

async function runCompactThenSend($) {
  const unattended = pending.some((m) => m.logged)
  const epoch = chatEpoch
  try {
    const before = S.ctx
    compactRuns++
    compactLive = true
    // async, so a synchronous throw rejects here rather than skipping the reset below
    const run = compactRetry($, () => epoch !== chatEpoch)
    const gen = compactRuns
    // only the latest run's end clears the flag: an older one settling late must not
    const settled = () => {
      if (compactRuns === gen) compactLive = false
    }
    run.then(settled, settled)
    let late = false
    // this mod's own /compact may or may not reach its own command.run hook (the host skips only the calling hook,
    // and this call comes from a timer); marking twice is harmless, so a compaction that ends after the deadline is marked here
    // a refusal after the deadline is recorded too, or the next cold wake would try the same size again
    run.then((r) => {
      if (!late || epoch !== chatEpoch) return
      if (!refused(r)) return markCompacted()
      refusedAt = S.ctx
      compactTriedAt = now
      rememberLast($)
    }, () => {}) // a failure after the deadline has no one waiting
    const timeout = new Promise((resolve) => $.clock.after(COMPACT_DEADLINE, () => resolve(TIMED_OUT)))
    const r = await Promise.race([run, timeout])
    // a /compact that never ends must not hold every later one back, in this chat or the next: give it as long again
    if (r === TIMED_OUT) $.clock.after(COMPACT_DEADLINE, settled)
    // the chat changed while it ran: its queue was already handed back, and its outcome is not this chat's
    if (epoch !== chatEpoch) return
    if (r === TIMED_OUT) {
      // stop waiting: the queue goes as typed
      late = true
      compactTriedAt = now
      coldLog($, { action: 'compact-timeout', before }) // not awaited: a stalled log write must never hold the queue
      $.ui.toast('Compacting took over 10 minutes, so the message goes as typed.', { timeoutMs: 8000 })
    } else if (refused(r)) {
      // the context did not shrink: no retry until it has grown 100k more, and the log says so
      compactTriedAt = now
      refusedAt = S.ctx
      rememberLast($)
      if (unattended) coldLog($, { action: 'compact-skipped', before, reason: clip(String(r.text), 160) })
      $.ui.toast('Not compacted (' + clip(String(r.text), 80) + '), so the message goes as typed.', { timeoutMs: 8000 })
    } else {
      markCompacted()
      if (unattended) coldLog($, { action: 'compacted', before })
    }
  } catch (err) {
    if (epoch !== chatEpoch) return
    compactTriedAt = now
    coldLog($, { action: 'compact-failed', error: clip(String((err && err.message) || err), 200) })
    $.ui.toast('Could not compact (' + clip(String((err && err.message) || err), 80) + '), so the message goes as typed.', { timeoutMs: 8000 })
  }
  // what waited during the compaction goes now, in order; anything arriving meanwhile joins the queue
  await drain($, epoch)
}

// Fill the prompt box with `text`; false when it was not filled (a dialog is up, or headless)
async function fillBox($, text, mode) {
  try {
    return !!(await $.prompt.fill({ text, ...(mode ? { mode } : {}) })).isFilled
  } catch {
    return false
  }
}

// What the person has typed in the prompt box; '' when there is none to read
async function boxText($) {
  try {
    return String(((await $.prompt.read()) || {}).text || '')
  } catch {
    return ''
  }
}

// Messages that cannot be sent go back to the prompt box after whatever the person has typed, a blank
// line between, so neither runs into the other; if the box will not take them, each is logged
// (a long one in full in a file of its own: coldLog).
// one at a time: two callers reading the box before either fills it would compute stale separators
let boxChain = Promise.resolve()
// a fill or read that never settles must not hold every later put-back: past the limit it counts as refused.
// shortcut: this bounds the wait, not the fill, which cannot be cancelled; a fill that lands later still lands
const BOX_LIMIT = 30 * 1000
function boxSerial($, job) {
  const p = boxChain.then(() => Promise.race([job(), new Promise((res) => $.clock.after(BOX_LIMIT, () => res(false)))]))
  boxChain = p.catch(() => {})
  return p
}
function putBack($, back) {
  return boxSerial($, () => putBackNow($, back)).then(async (ok) => {
    if (ok) {
      for (const msg of back) forgetQueued($, msg)
      return true
    }
    // refused or timed out: nothing went in, so the log holds the only copy
    back.forEach((m) => coldLog($, { action: 'not-resent', text: m.text, sid: m.sid }))
    return false
  })
}
async function putBackNow($, back, log = true) {
  const box = await boxText($)
  // nothing is ever joined to a slash line the person typed: text after it would become the command's arguments
  if (box.trim().startsWith('/')) return false
  const sep = !box || /\n\s*\n\s*$/.test(box) ? '' : /\n\s*$/.test(box) ? '\n' : '\n\n'
  if (await fillBox($, sep + back.map((m) => m.text).join('\n\n'), 'append')) {
    // parked in the box, not sent: the log says so, or it would read as resent
    if (log) back.forEach((m) => coldLog($, { action: 'put-back', text: m.text, sid: m.sid }))
    return true
  }
  return false
}

// The words of messages that could be neither resent nor put back, for the toast that says so: the log holds
// them only when ~/.claude-shared/state exists. `raw` is what was typed, since `text` carries the sender's frame
// for another session's message. Masked as the band's labels are (screen recording), the first three, the rest counted.
function lostText(msgs) {
  const shown = msgs.slice(0, 3).map((m) => {
    const s = String(m.raw ?? m.text)
    // Only the first 200 characters are masked: the toast shows 80, and the masker is slow on long text. The cut
    // steps back to the last whitespace, so a word cut in half is not shown; a message that starts with a word
    // over 200 characters long (a long URL, Chinese or Japanese prose) shows only its length. Masking sees only those 200 characters, so
    // anything it would hide only because of text past them can show. Each quote is a bidi isolate, with the
    // message's own bidi controls removed so they cannot break it, so right-to-left messages keep their order.
    let i = s.length > 200 ? 200 : s.length
    if (i < s.length && !/\s/.test(s[i])) while (i > 0 && !/\s/.test(s[i - 1])) i--
    const words = s.slice(0, i).replace(/[\u202A-\u202E\u2066-\u2069]/g, '').trim()
    return words ? `"\u2068${clip(mask(words), 80)}\u2069"` : `(${s.length} characters)`
  })
  return shown.join(', ') + (msgs.length > 3 ? ` and ${msgs.length - 3} more` : '')
}

// Resend the queue in order, with the queue live: a message arriving during the drain is appended
// by the prompt.submit hook and goes out after the ones before it. The first message that cannot be
// submitted goes back to the prompt box together with every one behind it, so nothing is dropped and
// none overtakes it. A resend the host holds past the deadline is left to the host,
// and the rest go back to the prompt box; if the host later refuses it, it goes back there too.
// It runs only for the chat its compaction started in: after a /clear, /resume or /fork it stops.
// The previous chat's messages go back to the prompt box in arrival order: `first` (the drain's own,
// in flight when the chat changed and not sent) ahead of the rest the session-change handler held.
async function handBack($, first, epoch) {
  const back = [...first, ...(orphans.get(epoch) || [])]
  orphans.delete(epoch)
  if (!back.length) return
  const ok = await putBack($, back)
  $.ui.toast(ok ? `${back.length} message(s) meant for the previous chat are in the prompt box: send them only if they still apply.` : `${back.length} message(s) meant for the previous chat could not be sent (logged if ~/.claude-shared/state exists): ${lostText(back)}.`, { timeoutMs: 15000 })
}

// the count of messages a drain could neither resend nor put back reaches the person on every exit,
// including the early ones taken when the chat changes
async function drain($, epoch = chatEpoch) {
  const tally = { lost: [] }
  try {
    return await drainQueue($, epoch, tally)
  } finally {
    if (tally.lost.length) $.ui.toast(`${tally.lost.length} message(s) could not be sent again (logged if ~/.claude-shared/state exists): ${lostText(tally.lost)}.`, { timeoutMs: 15000 })
  }
}

async function drainQueue($, epoch, tally) {
  // the chat the queue was made for: if it changed, the queue was handed back and a later chat's is never this drain's
  if (epoch !== chatEpoch) return
  draining = true
  // not sent again and not put back
  const lose = (m) => (tally.lost.push(m), coldLog($, { action: 'not-resent', text: m.text, sid: m.sid }))
  try {
    while (epoch === chatEpoch && pending && pending.length) {
      const msg = pending.shift()
      // a resend the host holds must not pin the queue: after the deadline the drain stops waiting
      const attempt = resend($, msg, epoch).catch(() => false)
      const sent = await Promise.race([attempt, new Promise((res) => $.clock.after(COMPACT_DEADLINE, () => res(TIMED_OUT)))])
      if (sent === TIMED_OUT) {
        // the host still holds this one, so it is the host's to deliver: putting it back now could send it twice
        coldLog($, { action: 'resend-held', text: msg.text, sid: msg.sid })
        // a later refusal means it was never sent: then it goes back to the prompt box, not lost
        // (after a /clear, /resume or /fork it goes back marked as meant for the previous chat)
        // (it never takes another drain's held-back messages: it puts back only itself)
        let behind = 0 // set below once the ones behind it are really back in the box
        attempt.then(async (ok) => {
          if (ok) return
          const back = await putBack($, [msg])
          // read after the put-back: it can wait behind other box work, and the chat can change meanwhile
          const prev = epoch !== chatEpoch
          const where = prev ? ' (meant for the previous chat: send it only if it still applies)' : behind ? `, after the ${behind} that followed it` : ''
          $.ui.toast(back ? `A held message was refused by Claude Code: it is back in the prompt box${where}.` : `A held message was refused by Claude Code and could not be put back (logged if ~/.claude-shared/state exists): ${lostText([msg])}.`, { timeoutMs: 15000 })
        })
        if (epoch !== chatEpoch) {
          $.ui.toast('A resend meant for the previous chat is still held by Claude Code and may still be delivered.', { timeoutMs: 15000 })
          return handBack($, [], epoch)
        }
        const back = [...(pending || [])]
        pending = null
        draining = false
        const ok = !back.length || (await putBack($, back))
        if (ok) behind = back.length
        const moved = ok && back.length && epoch !== chatEpoch
        $.ui.toast(`A resent message is still held by Claude Code${back.length ? (moved ? `; the ${back.length} behind it, meant for the previous chat, are in the prompt box: send them only if they still apply` : ok ? `; the ${back.length} behind it are back in the prompt box` : `; the ${back.length} behind it could not be sent again (logged if ~/.claude-shared/state exists): ${lostText(back)}`) : ''}.`, { timeoutMs: 15000 })
        return
      }
      if (sent) continue
      // the chat changed while that resend was refused: it goes back ahead of the rest, in arrival order
      if (epoch !== chatEpoch) return handBack($, [msg], epoch)
      // this one and all behind it; the queue closes in the same tick, so nothing slips in unseen
      const back = [msg, ...(pending || [])]
      pending = null
      draining = false
      if (await putBack($, back)) {
        // a /clear, /resume or /fork during the put-back: they landed in the new chat's box, so say whose they are
        if (epoch !== chatEpoch) $.ui.toast(`${back.length} message(s) meant for the previous chat are in the prompt box: send them only if they still apply.`, { timeoutMs: 15000 })
        else $.ui.toast(back.length === 1 ? 'The message is back in the prompt box: press Enter to send it.' : `${back.length} messages are back in the prompt box: press Enter to send them.`, { timeoutMs: 15000 })
      } else {
        $.ui.toast(`${back.length} message(s) could not be sent again (logged if ~/.claude-shared/state exists): ${lostText(back)}.`, { timeoutMs: 15000 })
      }
      return
    }
  } catch {
    // an unexpected throw: what is still queued is logged, never silently dropped
    if (epoch === chatEpoch) (pending || []).forEach(lose)
  }
  // the chat changed while this drain waited on the host: what it held goes back now
  if (epoch !== chatEpoch) return handBack($, [], epoch)
  if (epoch === chatEpoch) {
    pending = null
    draining = false
  }
}

// true once the message is submitted; false when it was refused or could not be (the caller puts it back)
async function resend($, msg, epoch = chatEpoch) {
  const send = { text: msg.text, ...(msg.attachments ? { attachments: msg.attachments } : {}) }
  // every way threw: a slow host can still be closing the prompt hook, and takes no submit until then, so one more round
  for (const asUser of [...msg.modes, null, ...msg.modes]) {
    if (asUser === null) {
      await new Promise((res) => $.clock.after(500, res))
      continue
    }
    // the chat changed while an earlier attempt was out: never try the old chat's message in the new one
    if (epoch !== chatEpoch) return false
    let r
    try {
      r = await $.prompt.submit(asUser ? { ...send, asUser } : send)
    } catch {
      continue // a submit that throws (one the host cannot take this way): try the next way
    }
    // a refused submit (Stop, a host limit, another hook) resolves { drop }: never retried under another
    // identity, which could start a turn the person cancelled; it goes back to the prompt box instead
    if (r && r.drop !== undefined) return false
    forgetQueued($, msg)
    return true
  }
  return false
}

function findPr(text) {
  const m = cfg.prPattern && String(text || '').match(cfg.prPattern)
  return m && m[1] ? Number(m[1]) || 0 : 0
}

async function prState($) {
  try {
    const r = await $.process.run(['gh', 'pr', 'view', String(S.pr), '--json', 'state', '-q', '.state'], { cwd: S.cwd, timeoutMs: 20000 })
    return r.exitCode === 0 ? String(r.stdout).trim() : ''
  } catch {
    return ''
  }
}

// Plan limit windows as the API reports them: five_hour, seven_day, spend_limit
const LIMIT_LABEL = { five_hour: '5h', seven_day: 'week', spend_limit: 'spend' }

function limitsText(limits) {
  return limits.map((l) => `${LIMIT_LABEL[l.kind] || l.kind} ${Math.round(l.percentUsed)}%`).join(' · ')
}

function money(v) {
  return rec.strict ? '$•••' : usd(v)
}

function msLeft(lastActivity, ttl) {
  if (!lastActivity) return null
  return ttl * MIN - (now - lastActivity)
}

function cacheState(hb) {
  if (hb.rotated) return { kind: 'cold', left: (hb.seatChangedAt || now) - now }
  const left = msLeft(hb.lastActivity, hb.ttlMin)
  if (left === null) return { kind: 'unknown', left: 0 }
  if (hb.keepWarm) return { kind: 'kept', left }
  if (left <= 0) return { kind: 'cold', left }
  if (left <= 5 * MIN) return { kind: 'cooling', left }
  return { kind: 'warm', left }
}

function myHeartbeat() {
  const coldUsd = S.coldRestarts.reduce((a, c) => a + c.usd, 0)
  let state = 'idle'
  if (S.waitingSince && now - S.waitingSince > 5000) state = 'waiting'
  else if (S.working) state = 'working'
  return {
    id: S.id,
    label: S.label,
    cwd: S.cwd,
    model: S.model,
    state,
    waitingFor: S.waitingFor,
    tool: S.tool,
    ctx: S.ctx,
    window: S.window,
    ttlMin: ttlMin(),
    floor: S.floor, refusedAt, compactTriedAt,
    lastActivity: S.lastActivity,
    rotated: rotatedCold() || reopenedCold(),
    // cacheState reads this as when the cache went cold
    // a reopened chat already past its lifetime went cold when that ran out, not at the reopen
    seatChangedAt: rotatedCold() || !reopenedCold() ? S.seatChangedAt : Math.min(S.reopenedAt, S.lastActivity + ttlMin() * MIN),
    reopenedAt: S.reopenedAt, // a reload of this mod takes it back, rather than taking a live cache for a reopened one
    keepWarm: S.keepWarm,
    keepWarmUntil: S.keepWarmUntil,
    pings: S.pings,
    pingUsd: S.pingUsd,
    costUsd: S.costUsd,
    coldCount: S.coldRestarts.length,
    coldUsd,
    agentsRunning: S.agentsRunning,
    lastTurnEnd: S.lastTurnEnd,
    seat: S.seat,
    desktop: !onTerminal,
    rateLimits: S.rateLimits, // the engine's own reading, which a reopened chat borrows
    updatedAt: now,
  }
}

// A session that has sent nothing has no plan windows of its own: borrow the freshest
// reading another session on the same account took, dropping a window that has since reset
export function borrowedLimits(list, self, at) {
  const same = (hb) => (self.seat && hb.seat ? hb.seat === self.seat : hb.desktop === self.desktop)
  const best = list
    .filter((hb) => !hb.self && Array.isArray(hb.rateLimits) && hb.rateLimits.length && same(hb))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
  if (!best) return []
  return best.rateLimits.filter((l) => !l.resetsAt || Date.parse(l.resetsAt) > at)
}

async function registerCommand($, name, description, argumentHint, immediate) {
  const spec = immediate ? { name, description, argumentHint, immediate: true } : { name, description, argumentHint }
  try {
    await $.command.register(spec)
    return name
  } catch {
    try {
      await $.command.register({ ...spec, name: 'ck-' + name })
      return 'ck-' + name
    } catch {
      return null
    }
  }
}

async function readRecording($) {
  try {
    const path = (home || '.') + '/.claude/mods-data/recording.json'
    if (!(await $.fs.exists(path))) {
      rec = { on: false, strict: false }
    } else {
      const flag = JSON.parse(await $.fs.read(path))
      rec = { on: !!flag.on, strict: !!flag.on && !!flag.strict }
    }
  } catch {
    rec = { on: false, strict: false }
  }
  mask = rec.on ? makeMasker({ strict: rec.strict }) : (s) => s
}

async function heartbeat($, force) {
  if (!S.id) return
  if (!force && now - lastHeartbeat < 5000) return
  lastHeartbeat = now
  try {
    const agents = await $.agent.list()
    S.agentsRunning = agents.filter((a) => a.status === 'running').length
  } catch {
    // agent list unavailable: keep the last count
  }
  try {
    await $.store.set('hb:' + S.id, myHeartbeat())
  } catch {
    // another session holds the store's lock: the next beat writes it
  }
}

// The plan's per-model weekly limits (Fable) aren't in session.measure, so read the
// usage endpoint the app's usage card reads. One fetch per 5 minutes across every
// session, shared through the store; a 429 backs every session off the same 5 minutes.
const PLAN_EVERY = 5 * MIN
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
let planWhy = ''
let planNext = 0
// One reading for every session: the endpoint rate-limits a second schedule within seconds.
// A session still on an older version writes it without `windows`; those stay as they were.
const PLAN_KEY = 'plan'

// Each account has its own limits: with a seat file configured, a reading per surface and seat
// (the terminal's and the app's rotators name their seats independently)
function planKey() {
  return S.seat ? `${PLAN_KEY}:${onTerminal ? 'cli' : 'app'}:${S.seat}` : PLAN_KEY
}

async function refreshPlan($) {
  let cached = null
  try {
    cached = await $.store.get(planKey())
  } catch {
    cached = null
  }
  const prior = cached && typeof cached === 'object' ? cached : {}
  if (Array.isArray(prior.windows) && prior.windows.length) S.planWindows = prior.windows
  // an older version writes null after a failed check: never let that wipe a good reading
  if (prior.fable) S.fable = prior.fable
  planWhy = prior.why || planWhy
  // the store's backoff, or this session's own where a held lock kept it out of the store
  if (now < Math.max(prior.next || (prior.at || 0) + PLAN_EVERY, planNext)) return
  planNext = now + PLAN_EVERY
  let fable = prior.fable || S.fable
  let windows = Array.isArray(prior.windows) && prior.windows.length ? prior.windows : S.planWindows
  let at = prior.at || 0 // when the reading was taken: a failure keeps the last good one
  let next = now + PLAN_EVERY
  let why = 'ok' // the last attempt's outcome, kept with the reading for /cache
  try {
    const auth = await $.session.authorize()
    if (!auth) why = 'no first-party sign-in'
    else {
      const r = await $.http.fetch(USAGE_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
      if (r.ok) {
        const body = JSON.parse(r.text)
        fable = fableLimit(body)
        windows = planWindows(body)
        at = now
      } else why = 'HTTP ' + r.status
      // a 429 names how long to stay away; every session waits it out, an hour at most
      const wait = Number(r.headers && r.headers['retry-after'])
      if (!r.ok && wait > 0) next = now + Math.min(60 * MIN, Math.max(PLAN_EVERY, wait * 1000))
    }
  } catch (err) {
    why = clip(String((err && err.message) || err), 120) // offline or refused: keep the last reading
  }
  planNext = next
  S.fable = fable
  S.planWindows = windows
  planWhy = why
  try {
    await $.store.set(planKey(), { at, next, fable, windows, why })
  } catch {
    // lock held: another session is writing the same reading
  }
}

// An opened or resumed session has sent nothing yet, so measure its first request from the
// transcript: the last main-loop reply's usage is what that request re-reads, and its time
// says how long the cache has been idle. A compaction after it leaves its own smaller size.
function reportedTtl(split) {
  if (!split) return 0
  return split.ephemeral_1h_input_tokens > 0 ? 60 : split.ephemeral_5m_input_tokens > 0 ? 5 : 0
}

export function lastContext(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let j
    try {
      j = JSON.parse(lines[i])
    } catch {
      continue // the tail's first line is cut mid-row
    }
    if (!j || j.isSidechain) continue
    const at = Date.parse(j.timestamp || '') || 0
    const meta = j.compactMetadata
    if (j.type === 'system' && j.subtype === 'compact_boundary' && meta && meta.postTokens) return { ctx: meta.postTokens, at, compacted: true }
    const u = j.type === 'assistant' && j.message && j.message.usage
    // the next request re-reads that reply too, so its output counts
    if (u && totalInput(u) > 0) {
      const ttl = reportedTtl(u.cache_creation)
      return { ...(ttl ? { ttl } : {}), ctx: totalInput(u) + (u.output_tokens || 0), at, model: j.message.model, effort: typeof j.effort === 'string' ? j.effort : '' }
    }
  }
  return null
}

const TAIL_BYTES = 1024 * 1024
// $.fs.read stops at 4 MiB and has no offset, so a long transcript's tail comes through node
const TAIL_JS = "const fs=require('fs'),p=process.argv[1],s=fs.statSync(p).size,n=Math.min(s," + TAIL_BYTES + "),b=Buffer.alloc(n),fd=fs.openSync(p,'r');fs.readSync(fd,b,0,n,s-n);process.stdout.write(b)"

// A chat's last request, kept past the session: the app has no $.process.run, so it cannot
// read a transcript over 4 MiB, and a big chat is exactly the one the cold-send guard is for
const LAST_KEEP = 30 * 24 * 60 * MIN
async function rememberLast($) {
  if (!S.id || !S.ctx) return
  try {
    // the chat's cold rewrites too, so their cost survives a reopen
    await $.store.set('last:' + S.id, { ctx: S.ctx, at: S.lastActivity, floor: S.floor, refusedAt, compactTriedAt, model: S.model, effort: S.effort, cold: S.coldRestarts.slice(-50) })
  } catch {
    // another session holds the store's lock: the next request writes it
  }
}

async function seedFromTranscript($, path) {
  let found = null
  try {
    const st = await $.fs.stat(path)
    if (st.kind === 'file' && st.size) {
      const text = st.size <= 4 * 1024 * 1024 ? String(await $.fs.read(path)) : (await $.process.run(['node', '-e', TAIL_JS, path], { timeoutMs: 15000 })).stdout
      found = lastContext(String(text).split('\n'))
    }
  } catch {
    // no transcript yet, or too big to read here (the app): fall back on what this mod kept
  }
  let last = null
  try {
    last = S.id ? await $.store.get('last:' + S.id) : null
  } catch {
    last = null
  }
  if (last && Array.isArray(last.cold) && !S.coldRestarts.length) S.coldRestarts = last.cold
  if (!found && S.id) {
    try {
      // before its first record, a chat open under an earlier version still has its heartbeat
      const hb = last ? null : await $.store.get('hb:' + S.id)
      const r = last || (hb && { ctx: hb.ctx, at: hb.lastActivity, model: hb.model, effort: hb.effort })
      // an `at` of 0 was written between a compaction and the next request
      if (r && r.ctx) found = { ctx: r.ctx, at: r.at, model: r.model, effort: r.effort, compacted: !r.at }
    } catch {
      // store unavailable: the first request measures it
    }
  }
  if (!found) return
  const guard = liveHb && liveHb.floor !== undefined && (!last || (liveHb.updatedAt >= last.at && liveHb.updatedAt >= (last.compactTriedAt || 0))) ? liveHb : last
  if (guard) {
    S.floor = Number.isSafeInteger(guard.floor) && guard.floor > 0 ? guard.floor : 0
    refusedAt = Number.isSafeInteger(guard.refusedAt) && guard.refusedAt > 0 ? guard.refusedAt : 0
    compactTriedAt = Number.isFinite(guard.compactTriedAt) && guard.compactTriedAt <= now ? guard.compactTriedAt : 0
  }
  if (found.ttl) {
    S.ttlMin = found.ttl
    S.ttlSource = 'reported by the API'
  }
  S.ctx = found.ctx
  if (found.model && !S.model) S.model = found.model // the session's own model wins: it may have been switched
  if (found.effort) S.effort = found.effort
  // a reload keeps what the process knew; a real reopen starts on a cold cache
  S.reopenedAt = liveHb ? liveHb.reopenedAt || 0 : await $.clock.now()
  if (found.compacted) {
    // the next request writes the compacted context whatever happens: nothing to compact first.
    // A real reopen (no live heartbeat) writes it cold; markCompacted cannot tell, since lastActivity is 0 here.
    // That write is booked as the reopen's cold rewrite, though most of it would be paid after any compaction
    S.floor = found.ctx
    if (!liveHb) compactedCold = true
    markCompacted()
  } else {
    // the cache's real age: the band and the cold-send guard read it. A reload keeps what the process knew,
    // keep-warm's pings included (they are no transcript rows); a real reopen starts on a cold cache
    S.lastActivity = liveHb ? Math.max(found.at || 0, liveHb.lastActivity || 0) : found.at
  }
  $.ui.invalidate('ui.render')
}

// The response's `limits` carries { kind: 'weekly_scoped', scope: { model: { display_name } }, percent, resets_at }
// The same response's five_hour and seven_day, as { utilization, resets_at }, in session.measure's shape
export function planWindows(body) {
  return ['five_hour', 'seven_day'].flatMap((kind) => {
    const w = body && body[kind]
    if (!w || typeof w.utilization !== 'number') return []
    return [{ kind, percentUsed: w.utilization, resetsAt: resetIso(w.resets_at) }]
  })
}

function resetIso(at) {
  return typeof at === 'number' ? new Date(at * 1000).toISOString() : typeof at === 'string' ? at : undefined
}

export function fableLimit(body) {
  const list = body && Array.isArray(body.limits) ? body.limits : []
  const hit = list.find((l) => l && l.kind === 'weekly_scoped' && /fable/i.test(String(l.scope && l.scope.model && l.scope.model.display_name)))
  if (!hit || typeof hit.percent !== 'number') return null
  return { percentUsed: hit.percent, resetsAt: resetIso(hit.resets_at) }
}

// Never prune cache-keeper-lost-*.txt files. They may hold the only copy of a typed message. So may a log with
// message text (after a crash no line says it was not sent), an answer (the attachment dialog takes typed words) or
// a 'not-resent' line: such a log stays too, as does one that cannot be read.
export const PRUNE_LOGS_JS = `
const fs = require('fs'), { join } = require('path')
const [dir, age, current] = process.argv.slice(1)
const cutoff = Date.now() - Number(age)
const stale = (path) => {
  const stat = fs.lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !(stat.mtimeMs < cutoff)) return false
  const log = fs.readFileSync(path, 'utf8')
  return !log.includes('"text":') && !log.includes('"answer":') && !log.includes('"not-resent"')
}
try {
  if (fs.lstatSync(dir).isDirectory()) for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('cache-keeper-cold-compact-log-') || !name.endsWith('.txt') || name.toLowerCase() === current.toLowerCase()) continue
    try {
      const path = join(dir, name), held = path + '.' + process.pid + '.prune' // two runs never share it
      if (!stale(path) || fs.existsSync(held)) continue
      // Its chat may write between the check and the delete: check again under another name, and put a changed log
      // back. linkSync never replaces a newer log; if there is one, the held copy stays.
      fs.renameSync(path, held)
      if (!stale(held)) fs.linkSync(held, path)
      fs.unlinkSync(held)
    } catch {}
  }
} catch {}`

async function pruneColdLogs($) {
  if (home) await $.process.run(['node', '-e', PRUNE_LOGS_JS, stateDir(), String(LAST_KEEP), coldLogName(S.id)], { timeoutMs: 15000 })
}

async function readFleet($) {
  const all = await $.store.keys()
  // a chat untouched for a month will not be reopened to send: drop its record
  if (now - lastPrune > 60 * MIN) {
    lastPrune = now
    pruneColdLogs($).catch(() => {})
    for (const k of all.filter((k) => k.startsWith('last:') || k.startsWith('queued:'))) {
      const r = await $.store.get(k)
      if (!r || now - (r.at || now) > LAST_KEEP) await $.store.delete(k)
    }
  }
  const keys = all.filter((k) => k.startsWith('hb:'))
  const list = []
  for (const k of keys) {
    const hb = await $.store.get(k)
    if (!hb || typeof hb !== 'object') continue
    if (hb.id === S.id) continue
    // a session that stopped heartbeating an hour ago has ended or crashed
    if (now - (hb.updatedAt || 0) > 60 * MIN) {
      await $.store.delete(k)
      continue
    }
    list.push({ ...hb, stale: now - (hb.updatedAt || 0) > 3 * MIN })
  }
  list.push({ ...myHeartbeat(), self: true })
  fleet = list
}

// Commands another session's board sent this one, through the shared store
async function applyRemoteCommands($) {
  const c = await $.store.get('cmd:' + S.id)
  if (!c) return
  await $.store.delete('cmd:' + S.id)
  if (c.keepWarm === true) {
    S.autoWarm = true
    startKeepWarm($, settings.keepWarmHours)
  }
  if (c.keepWarm === false) {
    S.autoWarm = false
    stopKeepWarm($, 'stopped from the board')
  }
}

function startKeepWarm($, hours) {
  S.keepWarm = true
  S.keepWarmUntil = now + hours * 60 * MIN
  $.ui.toast(`Keeping this cache warm until ${clock(S.keepWarmUntil)}. A ping reads the cache before it expires.`)
}

function stopKeepWarm($, why) {
  if (!S.keepWarm) return
  S.keepWarm = false
  $.ui.toast(`Keep warm off (${why}). ${S.pings} ping(s), ${money(S.pingUsd)}.`, { timeoutMs: 8000 })
}

async function keepWarmStep($) {
  if (!S.keepWarm) return
  if (now >= S.keepWarmUntil) return stopKeepWarm($, 'time limit reached')
  if (S.pr && now - S.prCheckedAt > 15 * MIN) {
    S.prCheckedAt = now
    const state = await prState($)
    if (state === 'MERGED' || state === 'CLOSED') {
      S.autoWarm = false
      return stopKeepWarm($, `PR #${S.pr} is ${state.toLowerCase()}`)
    }
  }
  // After a rotation a ping would pay the whole rewrite: leave that to the next real turn
  if (S.working || !S.lastActivity || rotatedCold() || reopenedCold()) return
  const ttl = ttlMin()
  const margin = ttl >= 60 ? 8 * MIN : 90000
  if (now - S.lastActivity < ttl * MIN - margin) return
  let reply = null
  try {
    reply = await $.model.fork({ prompt: 'cache-keeper keep-alive ping. Reply with only: ok' })
  } catch {
    reply = null
  }
  if (!reply || !reply.usage) {
    return stopKeepWarm($, 'the ping got no answer, so the cache may already be cold')
  }
  const u = reply.usage
  S.pings += 1
  S.lastPingAt = now
  S.pingUsd += requestCost(u, S.model, ttl)
  // A ping that writes instead of reading did not hit the cache: stop paying for it
  if ((u.cache_creation_input_tokens || 0) > 0.1 * Math.max(1, u.cache_read_input_tokens || 0)) {
    const written = u.cache_creation_input_tokens
    S.coldRestarts.push({ at: now, tokens: written, usd: rewriteCost(written, S.model, ttl), gapMin: Math.round((now - S.lastActivity) / MIN) })
    await rememberLast($)
    const hint = !settings.ttlMin && S.ttlSource === 'default' && ttl === 60 ? `; on the 5-minute API cache run /${names.cache} ttl 5, which sets every session` : ''
    return stopKeepWarm($, `the ping wrote ${tokens(u.cache_creation_input_tokens)} tokens instead of reading the cache${hint}`)
  }
  S.lastActivity = now
  await rememberLast($)
}

function warnStep($) {
  if (!settings.alerts) return
  for (const hb of fleet) {
    if (hb.stale || hb.keepWarm || (hb.ctx || 0) < settings.bigTokens) continue
    const st = cacheState(hb)
    if (st.kind !== 'cooling') continue
    const key = 'cool:' + hb.lastActivity
    if (alerted.get(hb.id) === key) continue
    alerted.set(hb.id, key)
    const cost = money(rewriteCost(hb.ctx, hb.model, hb.ttlMin))
    const who = hb.self ? 'This session' : `"${mask(hb.label)}"`
    const how = hb.self ? `type /${names.keepwarm} or press 1` : `open /${names.board} to keep it warm`
    $.ui.toast(`${who}: ${tokens(hb.ctx)}-token cache goes cold in ${minutes(st.left)}. Rewriting it costs about ${cost}. ${how}.`, { timeoutMs: 15000 })
  }
  // Another session started waiting on a permission or a question
  for (const hb of fleet) {
    if (hb.self || hb.stale) continue
    const prev = alerted.get('state:' + hb.id)
    alerted.set('state:' + hb.id, hb.state)
    if (hb.state === 'waiting' && prev && prev !== 'waiting') {
      $.ui.toast(`"${mask(hb.label)}" is waiting on you${hb.waitingFor ? ': ' + mask(hb.waitingFor) : ''}`, { timeoutMs: 10000 })
    }
  }
}

async function tick($) {
  now = await $.clock.now()
  try {
    await resumeStep($)
    // each store step fails on its own, so a damaged store does not stop keep warm or the cold warning
    await refreshPlan($)
    await loadSettings($).catch(() => {}) // /cache set in another session applies here too
    await readRecording($)
    await applyRemoteCommands($).catch(() => {})
    await keepWarmStep($)
    await heartbeat($, true)
    // this session is all a store that cannot be read leaves to warn about
    await readFleet($).catch(() => { fleet = [{ ...myHeartbeat(), self: true }] })
    warnStep($)
  } finally {
    // a store lock held by another session must not freeze the band's clocks
    $.ui.invalidate('ui.render')
  }
}

async function loadSettings($) {
  const saved = await $.store.get('settings')
  if (saved && typeof saved === 'object') Object.assign(settings, saved)
}

function statusText() {
  const st = cacheState(myHeartbeat())
  const ttl = ttlMin()
  const lines = []
  lines.push(`Cache Keeper: ${tokens(S.ctx)} tokens in context on ${priceFor(S.model).id}, cache window ${ttl} min (${settings.ttlMin ? 'set by you' : S.ttlSource === 'default' && ttl === 60 ? `assumed; on the 5-minute API cache run /${names.cache} ttl 5, which sets every session` : S.ttlSource}).`)
  if (st.kind === 'unknown') lines.push('No request yet this session, so the cache state is unknown.')
  if (st.kind === 'warm' || st.kind === 'cooling') lines.push(`Cache is warm for about ${minutes(st.left)} more.`)
  if (st.kind === 'cold') lines.push(`Cache went cold ${minutes(-st.left)} ago. The next message rewrites it for about ${money(rewriteCost(S.ctx, S.model, ttl))}.`)
  if (rotatedCold()) lines.push(`The account rotated ${minutes(now - S.seatChangedAt)} ago${S.seat ? ` (now ${S.seat})` : ''}, so the cache is cold.`)
  if (reopenedCold()) lines.push('This chat was reopened, so its cache is cold until the next message rewrites it.')
  if (S.keepWarm) lines.push(`Keep warm is on until ${clock(S.keepWarmUntil)}: ${S.pings} ping(s), ${money(S.pingUsd)} so far.`)
  if (S.rateLimits.length) lines.push(`Plan limits used: ${limitsText(S.rateLimits)}.`)
  lines.push(S.fable ? `Fable weekly: ${Math.round(S.fable.percentUsed)}% used.` : `Fable weekly: no reading yet${planWhy && planWhy !== 'ok' ? ` (last check: ${planWhy})` : ''}.`)
  lines.push(`Session cost so far: ${money(S.costUsd)}. Cold restarts this session: ${S.coldRestarts.length} (${money(S.coldRestarts.reduce((a, c) => a + c.usd, 0))}).`)
  lines.push(`Cold-send guard: ${settings.guard ? 'on' : 'off'} for contexts over ${tokens(settings.bigTokens)} tokens (a cold send compacts first, yours included, once the chat is 100k tokens past its last compaction, or past one the compactor refused; asks only when an attachment would be dropped). Alerts: ${settings.alerts ? 'on' : 'off'}.`)
  lines.push(`Auto keep warm: ${settings.autoWarmHours ? `on, until ${settings.autoWarmHours}h after the last turn, for contexts over ${tokens(settings.bigTokens)}${S.autoWarm ? '' : ' (off in this session)'}` : 'off'}.`)
  lines.push(`Settings: /${names.cache} ttl 5|60|auto, /${names.cache} guard on|off, /${names.cache} big 150k, /${names.cache} alerts on|off, /${names.cache} autowarm 8|off. Board: /${names.board}.`)
  return lines.join('\n')
}

function parseTokens(text) {
  const m = String(text || '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/)
  if (!m) return null
  return Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1))
}

export function register(on, options = {}) {
  cfg.seatFileTerminal = String(options.seatFileTerminal || '')
  cfg.seatFileDesktop = String(options.seatFileDesktop || '')
  cfg.rotatorWake = pattern(options.rotatorWakePattern, 'i')
  cfg.prPattern = pattern(options.prPattern)
  cfg.autoResume = options.autoResume === true
  on('session.start', async ($, e, next) => {
    now = await $.clock.now()
    home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
    entry = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) || ''
    S.id = await $.session.id()
    logDir = null // look again: the folder may have been made since
    try {
      // a reload of this mod (or a worker respawn) fires session.start again in a live process: its last beat is
      // fresh. A chat closed and reopened within about 90 seconds reads the same way and is taken for a reload; an enable
      // after the mod was off for longer finds a stale beat and is taken for a reopen.
      const hb = S.id ? await $.store.get('hb:' + S.id) : null
      liveHb = hb && now - (hb.updatedAt || 0) < 3 * HEARTBEAT_EVERY ? hb : null // a beat can run late
    } catch {
      liveHb = null
    }
    S.cwd = await $.session.cwd()
    S.label = basename(S.cwd)
    S.model = await $.session.model()
    // a store that cannot be read (a damaged file, 2026-12-02) must not stop the start: past this line the surface is read
    await loadSettings($).catch(() => {})
    await readRecording($)
    let surface = null
    try {
      surface = e.surface || (await $.session.surface())
    } catch {
      surface = null
    }
    onTerminal = surface === 'terminal'
    // the app starts a session with no surface yet (null), so only 'terminal' means the CLI's rotator
    const seatPath = onTerminal ? cfg.seatFileTerminal : cfg.seatFileDesktop
    seatFile = seatPath ? seatPath.replace(/^~(?=[\\/])/, home).replace(/\\/g, '/') : ''
    await readSeat($)
    await readAccount($)
    try {
      // the plan windows the status line already holds: free, and there before the first send
      const usage = await $.session.usage()
      if (Array.isArray(usage.rateLimits) && usage.rateLimits.length) S.rateLimits = usage.rateLimits
    } catch {
      // none yet: the first measure fills them
    }
    try {
      const first = (await $.session.messages()).find((m) => m.role === 'user' && findPr(m.text))
      if (first) S.pr = findPr(first.text)
    } catch {
      // no transcript yet: the first prompt sets it
    }
    names.cache = (await registerCommand($, 'cache', 'Cache Keeper status and settings', '[ttl 5|60|auto] [guard on|off] [big 150k] [alerts on|off]')) || names.cache
    try {
      if (S.id && (await $.store.keys()).some((k) => k.startsWith(queuePrefix(S.id)))) {
        $.ui.toast(`Saved queue found. Use /${names.cache} recover to inspect it before resending.`, { timeoutMs: 15000 })
      }
    } catch {
      // A busy store must not prevent startup.
    }
    names.keepwarm = (await registerCommand($, 'keepwarm', 'Keep this session\'s prompt cache warm (default 4 hours), or /keepwarm off (also stops auto keep warm here)', '[hours|off]', true)) || names.keepwarm
    names.board = (await registerCommand($, 'board', 'Every local Claude Code session: state, context, cache, cost', '', true)) || names.board
    names.handoff = (await registerCommand($, 'handoff', 'Session handoff, then clear this chat and continue with it (/handoff continue)', '[continue]')) || names.handoff
    $.clock.every(HEARTBEAT_EVERY, () => tick($).catch(() => {}))
    await heartbeat($, true)
    $.clock.after(0, () => readFleet($).catch(() => {}).then(() => refreshPlan($)).then(() => $.ui.invalidate('ui.render')).catch(() => {}))
    // The app reopens a chat without a SessionStart that names the transcript: find it by id
    if (!S.ctx && S.id && S.cwd) {
      const config = ((await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`).replace(/\\/g, '/')
      await seedFromTranscript($, `${config}/projects/${S.cwd.replace(/[^a-zA-Z0-9]/g, '-')}/${S.id}.jsonl`)
      await heartbeat($, true) // with what the seed found, so a second reload soon after reads it
    }
    return next(e)
  })

  // /clear, /resume and /branch start from an unknown cache. The process goes
  // on under a new session id, and no session.start fires for it.
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    // a rotation the last chat already worked past says nothing about this one: lastActivity going to 0
    // would otherwise make it look like a rotation this chat has not used yet
    if (S.seatChangedAt <= S.lastActivity) S.seatChangedAt = 0
    // a fork is a copy: its cache is as old as the chat it copied, so it keeps that age
    const fork = e.source === 'fork'
    if (!fork) S.lastActivity = 0
    S.keepWarm = false
    H.armed = false
    // the last chat's compaction says nothing about this one, and would mute its cold-send guard.
    // A fork is a copy: what it was compacted to, or refused at, is still true of it
    if (!fork) {
      justCompacted = false
      compactedCold = false
      S.floor = 0
      S.ttlMin = 60
      S.ttlSource = 'default'
    }
    // a cleared chat is empty, and a resumed one is measured from its own record below: the last chat's
    // size would make either look worth compacting until a turn measures it. A fork is a copy, so it keeps it
    if (e.source !== 'fork') S.ctx = 0
    if (!fork) {
      compactTriedAt = 0 // nor does its failed or refused compact hold back this one's
      refusedAt = 0
    }
    S.coldRestarts = [] // the new chat's own, from its record below
    // the new chat's id before anything awaits, so a late compaction report for the old one is told apart
    if (e.session_id) S.id = e.session_id
    const was = chatEpoch++
    // what waited on the last chat's compaction was meant for that chat: back to the box, never into this one
    // an empty queue mid-drain is closed too, or the next chat's messages would wait on a drain that has stopped
    const back = pending || []
    const inFlight = draining // a resend is out: the drain hands these back, after its own if that one fails
    pending = null
    draining = false
    if (back.length && inFlight) orphans.set(was, [...(orphans.get(was) || []), ...back])
    // not awaited: the new chat's start does not wait on the prompt box
    else if (back.length) handBack($, back, -1).catch(() => {})
    try {
      S.id = e.session_id || (await $.session.id()) || S.id
    } catch {
      // keep the old id
    }
    S.label = basename(S.cwd)
    liveHb = null
    if (e.source === 'resume') await seedFromTranscript($, e.transcript_path)
    return next(e)
  })

  // A session opened with its history (the app reopening an old chat, claude --continue)
  on('classic.SessionStart', { source: ['startup'] }, async ($, e, next) => {
    await seedFromTranscript($, e.transcript_path)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (S.id) await $.store.delete('hb:' + S.id)
    return next(e)
  })

  // The first prompt names the session on the board
  on('prompt.submit', async ($, e, next) => {
    now = await $.clock.now()
    // anything sent to the chat (the person, a rotator's wake-up, our own "Resume") settles a pending resume
    if (S.resumeAt) {
      S.resumeAt = 0
      $.ui.invalidate('ui.render')
    }
    if (S.label === basename(S.cwd) && e.origin && e.origin.kind === 'composer' && e.text) {
      S.label = basename(S.cwd) + ' · ' + clip(e.text, 40)
    }
    // A new message in this chat makes a waiting handoff out of date (its file stays)
    if (H.text && !H.continuing && e.origin && e.origin.kind === 'composer' && !String(e.text || '').trim().startsWith('/')) {
      H.text = ''
      H.path = ''
      $.ui.invalidate('ui.render')
    }
    if (!S.pr) S.pr = findPr(e.command ? `/${e.command.name} ${e.command.args}` : e.text)
    const fromUser = e.origin && (e.origin.kind === 'composer' || e.origin.kind === 'bridge')
    // no origin, or one the host could not classify, may be the person at the prompt: with no origin, a cold send of its own compacts first as the person (resent as their own words), while one queued behind a compaction keeps the queued path's framed fallback; an unclassified one goes as typed (see `unvouched`)
    // (an engine notice, never the person, is a prompt queued isMeta with no stamp or an unclassified one: an idle notice or a
    // delivery receipt. Another session's message is queued isMeta too, but stamped peer, so it is a sender like any other.
    // An auto-continuation that is not isMeta follows a click (leaving plan mode, an approved goal): maybe the person. One queued
    // isMeta is the engine's continue after a usage limit: its timed resume, with nobody at the prompt, or the continue after
    // the person accepts a limit offer. The flag cannot tell them apart, so both compact first, with no dialog to wait on)
    // and an sdk prompt outside the desktop app with no surface is a plain -p run: its prompt is the person's, and
    // dropping it could end the run. The app's own sdk turns still compact first, whether or not it has attached yet.
    const headless = !!e.origin && e.origin.kind === 'sdk' && entry !== 'claude-desktop' && !(await $.session.surfaces().catch(() => [])).length
    // Self-wakes use the same origin. Only pass through the known silent follow-ups.
    const notice = !!e.isMeta && (!e.origin || e.origin.kind === 'unclassified' ||
      (e.origin.kind === 'task-notification' && /^The (?:user stopped the ultrareview session above|ultraplan note above reports what happened to the plan)\. Do not respond to /.test(String(e.text))))
    const maybePerson = !notice && (!e.origin || fromUser || headless || e.origin.kind === 'unclassified' || (e.origin.kind === 'auto-continuation' && !e.isMeta))
    // an unclassified prompt may be the person's (through a channel the engine cannot attest) or a teammate's (its drain
    // stamps none): a resend could carry neither its provenance nor the person's, so it goes as typed and never waits
    const unvouched = !!e.origin && e.origin.kind === 'unclassified'
    const wake = fromUser && !!cfg.rotatorWake && cfg.rotatorWake.test(String(e.text || ''))
    // another plugin submitting the person's own words (asUser): still compacted first, but resent as the person's, never framed as the plugin's
    // (likewise the session's owner pinging it from Slack: not at the prompt, but the person's own words)
    const asPerson = !!e.origin && ((e.origin.kind === 'plugin' && e.origin.asUser === true) || e.origin.kind === 'slack-ping')
    if (wake) {
      // The wake-up is the rotation reaching this session: take the new seat now
      await readSeat($, true)
      if (!rotatedCold()) S.seatChangedAt = now
    }
    const ttl = ttlMin()
    const left = msLeft(S.lastActivity, ttl)
    const rotated = rotatedCold()
    const reopened = !rotated && reopenedCold()
    const isCold = rotated || reopened || (left !== null && left <= 0)
    // These run locally or start afresh: a cold cache costs them nothing
    // (and a typed /session-handoff reads the whole conversation: compacting first would hand over a summary)
    const local = e.command && (['compact', 'clear', names.cache, names.keepwarm, names.board, names.handoff].includes(e.command.name) || HANDOFF_SKILL.test(e.command.name))
    // A compaction is under way: anything else waits behind it and goes after, in order, with no dialog
    // the person's own prompt waits only while /compact runs: a resend the host holds must never swallow it
    // not an engine notice (a resend would lose isMeta), nor the person's @-mention (a plugin's resend leaves it unexpanded)
    if (pending && !(draining && maybePerson) && !headless && !notice && !(maybePerson && /(^|\s)@\S/.test(String(e.text || ''))) && !ownPrompt($, e) && !unvouched && !local && !e.turnId && !e.command && !(Array.isArray(e.attachments) && e.attachments.length)) {
      const kind = sender(e)
      // a rotator wake keeps its unattended fallback: nobody is at the prompt after a rotation
      return compactThenSend($, e, (!fromUser && !asPerson) || wake || (!!e.origin && e.origin.kind === 'slack-ping'), maybePerson || asPerson ? '' : kind)
    }
    if (!settings.guard || !isCold || local || justCompacted || S.ctx < settings.bigTokens || e.turnId) {
      // Why a big (or unmeasured) prompt passed without being considered for a cold compaction
      if (!e.turnId && (!S.ctx || S.ctx >= settings.bigTokens)) coldLog($, { event: 'guard-pass', origin: (e.origin && e.origin.kind) || 'none', isCold, leftMin: left === null ? null : Math.round(left / MIN), idleMin: S.lastActivity ? Math.round((now - S.lastActivity) / MIN) : null, rotated, reopened, justCompacted, local: !!local, guard: settings.guard })
      return next(e)
    }
    // an attachment's handle lives only while this submit is in flight: a resend after compacting would drop it
    const media = Array.isArray(e.attachments) && e.attachments.length > 0
    if (wake) return worthCompacting() && !media && !e.command && !compacting() ? compactThenSend($, e, true) : next(e)
    // Owner 2026-11-02: an idle chat woken cold by anything but the person at the prompt (another
    // session's message, a task notification, a schedule, the desktop app's own turn) compacts
    // first, with no dialog: nobody may be there to answer it. Not this mod's own prompt (a resend from a
    // timer can come back through this hook), not a slash command (a plugin can't resubmit one), not an attachment.
    if (!maybePerson) {
      const kind = sender(e)
      const skip = ownPrompt($, e) ? 'plugin' : notice ? 'meta' : e.command ? 'slash' : media ? 'media' : !worthCompacting() ? 'floor' : compacting() ? 'running' : now - compactTriedAt < 2 * MIN ? 'just-tried' : ''
      coldLog($, { origin: kind, coldMin: Math.round((rotated ? now - S.seatChangedAt : reopened ? now - Math.min(S.reopenedAt || now, S.lastActivity + ttl * MIN) : -left) / MIN), ...(reopened ? { reopened: true } : {}), action: skip ? 'skip-' + skip : 'compact-first', ...(skip ? {} : { text: e.text }) })
      return skip ? next(e) : asPerson ? compactThenSend($, e, e.origin.kind === 'slack-ping', '', true) : compactThenSend($, e, true, kind)
    }
    // a compaction just ran or is running: compacting again would only queue behind it, or compact twice
    if (pending || compacting()) {
      coldLog($, { event: 'pass-during-compact', origin: sender(e) })
      return next(e)
    }
    // Owner 2026-11-11: the person's own cold send compacts first too, with no dialog.
    // A plain -p run is not dropped (dropping it could end the run); a prompt carrying context another plugin added
    // goes as typed too (a resend cannot carry it); a slash command or an @-mention prompt is not dropped
    // either (a resend could not run the command, or attach the file, and parking it in the prompt box would let a later
    // message overtake it); a chat the compactor would refuse again (grown too little since, or a try that just failed) goes
    // as typed; an attachment cannot survive a resend, so it asks, but only when a compaction would otherwise have run.
    const skip = headless ? 'headless' : unvouched ? 'unclassified' : Array.isArray(e.context) && e.context.length ? 'context' : e.command ? 'slash' : /(^|\s)@\S/.test(String(e.text || '')) ? 'mention' : !worthCompacting() ? 'floor' : now - compactTriedAt < 2 * MIN ? 'just-tried' : media ? 'media' : ''
    coldLog($, { event: 'auto-compact', origin: (e.origin && e.origin.kind) || 'none', reopened, rotated, action: skip ? 'skip-' + skip : 'compact-first' })
    if (skip === 'media') {
      // Owner 2026-11-11: an attachment keeps the choice to cancel (a toast has no buttons, so this is the dialog)
      const askedIn = chatEpoch
      const askedSid = S.id
      let answer = 'Send anyway'
      let failed = false
      try {
        answer = await $.ui.ask(`Cache is cold, and compacting first would drop the attachment. Sending now rewrites ${tokens(S.ctx)} tokens of context (about ${money(rewriteCost(S.ctx, S.model, ttl))}). Cancel tries to put your text back in the prompt box: run /compact, then attach the file and send again. Send it anyway?`, ['Send anyway', 'Cancel'])
        coldLog($, { event: 'asked', origin: (e.origin && e.origin.kind) || 'none', answer, sid: askedSid })
      } catch (err) {
        // dismissed (Esc), or the dialog could not be shown: sent as typed unless the chat changed (outcome logged below)
        failed = true
        coldLog($, { event: 'ask-failed', origin: (e.origin && e.origin.kind) || 'none', error: String((err && err.message) || err).slice(0, 120), sid: askedSid })
      }
      const text = String(e.text || '').trim() ? [{ text: e.text, sid: askedSid }] : []
      // the chat changed while the dialog was up: never sent into the new chat
      if (askedIn !== chatEpoch) {
        // the outcome of a failed ask is logged once it is decided: this message is handed back, never sent
        if (failed) coldLog($, { event: 'ask-outcome', action: 'handed-back', origin: (e.origin && e.origin.kind) || 'none', sid: askedSid })
        handBack($, text, -1).catch(() => {})
        $.ui.toast('The attachment on that message was not kept: attach it again if you send it.', { timeoutMs: 15000 })
        return { drop: 'cache-keeper: the chat changed while asking; see the note on what happened to the message' }
      }
      // anything but "Send anyway" cancels: free text typed under "Other" never sends
      if (answer !== 'Send anyway') {
        // the put-back is started here and not awaited, so it runs after this hook returns; whether the host touches
        // the box when it handles the drop is not verified
        ;(text.length ? putBack($, text) : Promise.resolve(false))
          .catch(() => false)
          .then((ok) => {
            // the chat changed while the put-back waited its turn: the text is meant for the previous chat
            const prev = askedIn !== chatEpoch
            $.ui.toast(
              ok && prev ? 'Not sent. Your text is in the prompt box, meant for the previous chat: send it only if it still applies, with the file attached again.'
                : ok ? 'Not sent. Your text is back in the prompt box: run /compact, then attach the file and send again.'
                : text.length && prev ? 'Not sent. Your text could not be put back in the prompt box, and the chat changed meanwhile (logged if ~/.claude-shared/state exists): ' + lostText(text) + '.'
                : text.length ? 'Not sent, and your text could not be put back in the prompt box (logged if ~/.claude-shared/state exists): ' + lostText(text) + '. Run /compact, then attach the file and send again.'
                : 'Not sent. Run /compact, then attach the file and send again.',
              { timeoutMs: 15000 },
            )
          })
        return { drop: 'Cancelled by cache-keeper before a cold cache rewrite' }
      }
      if (failed) coldLog($, { event: 'ask-outcome', action: 'sent-as-typed', origin: (e.origin && e.origin.kind) || 'none', sid: askedSid })
      return next(e)
    }
    if (skip) return next(e)
    // $.session.compact() is refused on SDK hosts (the desktop app), so this queues /compact
    return compactThenSend($, e, false, '', true)
  })

  on('turn.start', async ($, e, next) => {
    now = await $.clock.now()
    S.working = true
    if (e.turnId) S.turnId = e.turnId
    await heartbeat($, true)
    return next(e)
  })

  // Each main-loop request: did it read the cache, or rewrite it?
  on('turn.step', async function* ($, e, next) {
    const startedAt = await $.clock.now()
    if (!e.agentId) {
      S.model = e.model || S.model
      S.effort = e.effort === undefined ? '' : String(e.effort)
    }
    const result = yield* next(e)
    if (e.agentId || !result || !result.usage) return result
    now = await $.clock.now()
    const u = result.usage
    const total = totalInput(u)
    const written = u.cache_creation_input_tokens || 0
    const gap = S.lastActivity ? startedAt - S.lastActivity : 0
    S.model = u.model || S.model
    const afterCompact = justCompacted
    justCompacted = false
    const reported = reportedTtl(u.cache_creation)
    if (reported) {
      S.ttlMin = reported
      S.ttlSource = 'reported by the API'
    }
    if (afterCompact) {
      // the first request after a compaction writes the new, shorter context: expected,
      // but on a cache that had gone cold it is the cold rewrite, only smaller
      S.floor = total
      if (compactedCold && written > 30000) S.coldRestarts.push({ at: now, tokens: written, usd: rewriteCost(written, S.model, ttlMin()), gapMin: 0 })
      compactedCold = false
    } else if (S.lastActivity && total > 30000 && written / total > 0.5) {
      // No TTL guess from the idle gap: the engine's usage carries no TTL split, and on the
      // 1-hour cache a rotation, missed compaction or model switch also rewrites inside 60
      // minutes. Guessing 5 here made keep warm ping every 3.5 minutes (2026-11-02).
      S.coldRestarts.push({ at: now, tokens: written, usd: rewriteCost(written, S.model, ttlMin()), gapMin: Math.round(gap / MIN) })
    } else if (S.lastActivity && total > 30000 && gap > 5.5 * MIN && cachedShare(u) > 0.8) {
      // A hit after more than 5 idle minutes proves the 1-hour TTL
      if (!settings.ttlMin) {
        S.ttlMin = 60
        S.ttlSource = 'measured'
      }
    }
    S.ctx = total
    S.lastActivity = now
    await rememberLast($)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    now = await $.clock.now()
    S.working = false
    S.waitingSince = 0
    S.tool = ''
    S.lastTurnEnd = now
    if (e.reason === 'answer') resumeTries = 0 // usage is back: a later cap starts its fallback tries afresh
    try {
      const usage = await $.session.usage()
      if (usage.context && usage.context.tokens) S.ctx = usage.context.tokens
      if (usage.context && usage.context.window) S.window = usage.context.window
      if (usage.cost) S.costUsd = usage.cost.usd
      if (Array.isArray(usage.rateLimits) && usage.rateLimits.length) S.rateLimits = usage.rateLimits
    } catch {
      // usage unavailable: keep the per-request figures
    }
    if (H.armed && e.turnId !== H.notTurn) await captureHandoff($, e)
    // Auto keep warm: a big chat stays warm until autoWarmHours after its last turn
    if (settings.autoWarmHours > 0 && S.autoWarm && S.ctx >= settings.bigTokens) {
      if (!S.keepWarm) startKeepWarm($, settings.autoWarmHours)
      S.keepWarmUntil = Math.max(S.keepWarmUntil, now + settings.autoWarmHours * 60 * MIN)
    }
    await heartbeat($, true)
    $.ui.invalidate('ui.render')
    return r
  })

  // A compaction arrives by several roads (typed /compact, auto-compact, a plugin,
  // the desktop host running it inside a turn); each one marks it
  on('session.compact', async ($, e, next) => {
    now = await $.clock.now()
    const epoch = chatEpoch // a compaction that ends after /resume or /clear is the old chat's, not the new one's
    const r = await next(e)
    if (epoch !== chatEpoch) return r
    // precompute installs nothing: only a compaction that replaced the conversation counts
    if (!e.agentId && e.trigger !== 'precompute' && !(r && r.skip)) markCompacted()
    return r
  })
  // a compaction reported for another session (one that settled after /clear or /resume) is not this chat's
  const thisChat = (e) => !e.session_id || !S.id || e.session_id === S.id
  on('classic.PostCompact', async ($, e, next) => {
    if (thisChat(e)) markCompacted()
    return next(e)
  })
  on('classic.SessionStart', { source: ['compact'] }, async ($, e, next) => {
    if (thisChat(e)) markCompacted()
    return next(e)
  })
  on('command.run', { command: ['compact'] }, async ($, e, next) => {
    // under way: a cold wake meanwhile waits for it rather than starting a second one
    manualLive++
    let done = false
    // once, whichever comes first: the command ending, or 20 minutes (a /compact that never ends must
    // not switch the cold-send guard off for good)
    const end = () => {
      if (!done) (done = true), manualLive--
    }
    $.clock.after(2 * COMPACT_DEADLINE, end)
    const epoch = chatEpoch // a refusal is the chat's it was typed in, not the one a /resume switched to
    let r
    try {
      r = await next(e)
    } finally {
      end()
    }
    if (!refused(r)) {
      if (epoch === chatEpoch) markCompacted()
    } else if (epoch === chatEpoch) {
      // a typed /compact the compactor refused: the cold-wake path must not try the same size again
      refusedAt = S.ctx
      compactTriedAt = now
      await rememberLast($)
    }
    return r
  })

  // A main-loop turn the API cut short: arm a resume if what ran out was the plan's usage
  on('classic.StopFailure', async ($, e, next) => {
    // a usage cap may be classified rate_limit or unknown; armResume checks it really is usage
    if (cfg.autoResume && !e.agent_id && (e.error === 'rate_limit' || e.error === 'unknown')) {
      now = await $.clock.now()
      armResume($, e.error_details)
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.context && e.context.tokens) S.ctx = e.context.tokens
    if (e.context && e.context.window) S.window = e.context.window
    if (e.cost) S.costUsd = e.cost.usd
    if (Array.isArray(e.rateLimits) && e.rateLimits.length) S.rateLimits = e.rateLimits
    return next(e)
  })

  // Waiting on the person: a permission prompt or a question
  on('tool.check', async ($, e, next) => {
    const d = await next(e)
    if (d && d.decision === 'ask' && !S.waitingSince) {
      now = await $.clock.now()
      S.waitingSince = now
      S.waitingFor = 'permission for ' + e.tool
    }
    return d
  })

  on('tool.call', async ($, e, next) => {
    if (!e.agentId) S.tool = e.tool
    // Claude calling the handoff skill itself: this turn's answer is the handoff
    if (!e.agentId && e.tool === 'Skill' && HANDOFF_SKILL.test(String(e.skill || ''))) armHandoff(true)
    if (e.tool === 'AskUserQuestion') {
      now = await $.clock.now()
      S.waitingSince = now
      S.waitingFor = 'a question'
    }
    try {
      return await next(e)
    } finally {
      if (S.waitingSince) {
        S.waitingSince = 0
        S.waitingFor = ''
      }
    }
  })

  // /session-handoff from anywhere (typed, the band, /handoff): watch for its answer
  on('command.run', async ($, e, next) => {
    if (HANDOFF_SKILL.test(String(e.command || ''))) armHandoff(false)
    return next(e)
  })

  // /handoff runs the handoff and then asks to clear and continue (the band's
  // buttons draw only in the terminal); /handoff continue does the second half.
  // Both run off the hook: a command started inside a hook the session is
  // waiting on is refused.
  on('command.run', { command: ['handoff', 'ck-handoff'] }, async ($, e) => {
    now = await $.clock.now()
    const arg = String(e.args || '').trim().toLowerCase()
    if (arg === 'continue' || arg === 'go') {
      if (!H.text) return { text: `No handoff ready yet. Type /${names.handoff} to make one.` }
      $.clock.after(50, () => clearAndContinue($).catch(() => {}))
      return { text: 'Clearing this chat and continuing with the handoff.' }
    }
    H.askAfter = true
    $.clock.after(50, () => runHandoff($).catch(() => {}))
    return { text: 'Running the session handoff. When it finishes, you can clear this chat and continue with it.' }
  })

  on('command.run', { command: ['cache', 'ck-cache'] }, async ($, e) => {
    now = await $.clock.now()
    const [key, value] = String(e.args || '').trim().toLowerCase().split(/\s+/)
    if (key === 'recover') return recoverQueued($)
    if (key === 'ttl') {
      settings.ttlMin = value === '5' ? 5 : value === '60' ? 60 : 0
    } else if (key === 'guard' || key === 'alerts') {
      settings[key] = value !== 'off'
    } else if (key === 'autowarm') {
      settings.autoWarmHours = value === 'off' || value === '0' ? 0 : Number(value) > 0 ? Math.min(24, Number(value)) : 8
    } else if (key === 'big') {
      const n = parseTokens(value)
      if (n) settings.bigTokens = n
    }
    if (key) {
      await $.store.set('settings', settings)
      $.ui.invalidate('ui.render')
    }
    return { text: statusText() }
  })

  on('command.run', { command: ['keepwarm', 'ck-keepwarm'] }, async ($, e) => {
    now = await $.clock.now()
    const arg = String(e.args || '').trim().toLowerCase()
    if (arg === 'off' || (arg === '' && S.keepWarm)) {
      S.autoWarm = false
      stopKeepWarm($, 'turned off')
    } else {
      S.autoWarm = true
      const hours = Number(arg) > 0 ? Math.min(24, Number(arg)) : settings.keepWarmHours
      startKeepWarm($, hours)
    }
    await heartbeat($, true)
    $.ui.invalidate('ui.render')
    return {}
  })

  on('command.run', { command: ['board', 'ck-board'] }, async ($, e) => {
    now = await $.clock.now()
    await heartbeat($, true)
    await readFleet($)
    const surface = await $.session.surface()
    if (!surface) return { text: boardText() }
    paneOpen = true
    await $.ui.open({ id: PANE, title: 'Sessions', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) paneOpen = false
    return next(e)
  })

  // The band above the prompt: this session's cache at a glance
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    // Drawn whenever there's no survey: an unknown cache (a new chat, or just after
    // /clear, /resume or a compaction) still has a model, an effort and plan limits
    if (e.props && e.props.hasSurvey) return below
    const { Box, Text, Button } = $.ui.resolve(e)
    // Powerline look: each segment ends in an arrow in its own colour, on the next one's.
    // ▶, not the Powerline glyph U+E0B0, which neither the app's font nor the terminal's has
    const segs = bandSegments()
    const parts = segs.map(([text, bg, fg], i) => Box({ flexDirection: 'row', flexShrink: 0, children: [
      Text({ backgroundColor: bg, color: fg, children: [` ${text} `] }),
      // the last segment ends square
      ...(segs[i + 1] ? [Text({ color: bg, backgroundColor: segs[i + 1][1], children: ['▶'] })] : []),
    ] }))
    const left = Box({ flexDirection: 'row', flexWrap: 'wrap', flexShrink: 1, children: parts })
    // the buttons stay together on one row, however the segments wrap
    const actions = []
    const st = cacheState(myHeartbeat())
    const big = S.ctx >= settings.bigTokens
    if (st.kind === 'cooling' && big) {
      actions.push(Button({ key: 'keepwarm', label: 'K.W.', hotkey: '1', plain: true, onPress: async () => { now = await $.clock.now(); S.autoWarm = true; startKeepWarm($, settings.keepWarmHours); await heartbeat($, true); $.ui.invalidate('ui.render') } }))
    } else if (st.kind === 'kept') {
      actions.push(Button({ key: 'keepwarm', label: 'Stop K.W.', hotkey: '1', plain: true, onPress: async () => { now = await $.clock.now(); S.autoWarm = false; stopKeepWarm($, 'turned off'); await heartbeat($, true); $.ui.invalidate('ui.render') } }))
    }
    // Right edge: one click runs /session-handoff (h while the band has the focus;
    // a letter never fires from the prompt box, unlike a digit). Once a handoff
    // is in, c clears this chat and sends it as the fresh chat's first prompt.
    const busy = handoffPending || H.armed
    const handoff = Button({ key: 'handoff', label: handoffPending ? 'Handoff queued' : H.armed ? 'Handoff running' : 'Handoff', hotkey: 'h', plain: true, dimColor: busy, onPress: () => runHandoff($) })
    if (H.text || H.continuing) actions.push(Button({ key: 'continue', label: H.continuing ? 'Clearing' : 'Clear and continue', hotkey: 'c', plain: true, onPress: () => clearAndContinue($) }))
    actions.push(handoff)
    const right = Box({ flexDirection: 'row', flexShrink: 0, columnGap: 2, children: actions })
    const mine = Box({ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', width: '100%', columnGap: 2, children: [left, right] })
    return Box({ flexDirection: 'column', children: below ? [mine, below] : [mine] })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    return drawBoard($, e)
  })

  // The band is terminal-only. The footer also draws in the Desktop app, so it
  // carries a short label, only when there's something to act on.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = footerLabel()
    if (!label) return next(e)
    const modes = Array.isArray(e.props && e.props.modes) ? e.props.modes : []
    return next({ ...e, props: { ...e.props, modes: [...modes, label] } })
  })
}

// The band's segments, ccstatusline style: each names a hue, and paint() picks that hue's
// dark or light shade by position, alternating, so neighbours always contrast
const LIGHT = '#ffffff'
const DARK = '#1e1e1e'
export const HUES = {
  red: ['#a51d2d', '#ffa3a3'],
  yellow: ['#6b4b00', '#f6d32d'],
  blue: ['#1a4f99', '#99c1f1'],
  green: ['#1d5c3d', '#8ff0a4'],
  cyan: ['#0a5960', '#7fe0e0'],
  gray: ['#4a4950', '#c0bfbc'],
  purple: ['#5a3d8a', '#c9a8f0'],
  pink: ['#74305f', '#f0a8dc'],
  salmon: ['#7f302a', '#f5a99f'],
  orange: ['#8a3700', '#ffbe6f'],
  teal: ['#175858', '#88d8c8'],
}
const WARN = 'orange'
const HOT = 'red'

// Every segment's first word capitalised, past a leading symbol (● cache → ● Cache); "5h" stays
export function capFirst(text) {
  if (/^\S+@\S+$/.test(text)) return text // an email stays as written
  return String(text).replace(/^([^\p{L}\p{N}]*)(\p{Ll})/u, (_, lead, letter) => lead + letter.toUpperCase())
}

// [text, hue] -> [text, background, foreground], dark and light shades in turn
export function paint(segs) {
  return segs.map(([text, hue], i) => {
    const dark = i % 2 === 0
    return [capFirst(text), (HUES[hue] || HUES.gray)[dark ? 0 : 1], dark ? LIGHT : DARK]
  })
}

export function modelName(id) {
  const m = String(id || '').toLowerCase().match(/(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/)
  if (!m) return String(id || '') || 'model ?'
  return m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '')
}

// 42m, 3h30m, 7d9h: days once past a day
export function ago(ms) {
  const h = Math.floor(ms / (60 * MIN))
  return h >= 24 ? Math.floor(h / 24) + 'd' + (h % 24) + 'h' : minutes(ms)
}

// "3h30m", "6d14h"; '' when the time is unknown or past
export function untilText(iso, at) {
  const ms = Date.parse(iso || '') - at
  return ms > 0 ? ago(ms) : ''
}

function limitSegment(label, limit, hue, showReset = true) {
  const pct = limit.percentUsed || 0
  const left = showReset ? untilText(limit.resetsAt, now) : ''
  return [`${label} ${Math.round(pct)}%${left ? ' · ' + left : ''}`, pct >= 95 ? HOT : pct >= 80 ? WARN : hue]
}

function bandSegments() {
  const st = cacheState(myHeartbeat())
  const ttl = ttlMin()
  const big = S.ctx >= settings.bigTokens
  const out = []
  // the app's composer already shows the model and effort
  if (onTerminal) out.push([modelName(S.model), 'red'])
  if (onTerminal && S.effort) out.push([S.effort, 'yellow'])
  const rewrite = money(rewriteCost(S.ctx, S.model, ttl))
  out.push([`Ctx ${tokens(S.ctx)} · ${st.kind === 'cold' && big ? 'Next send rewrites ≈ ' : 'Rewrite ≈ '}${rewrite}`, st.kind === 'cold' && big ? HOT : 'blue'])
  if (st.kind === 'kept') out.push([`◆ K.W. until ${clock(S.keepWarmUntil)} · ${S.pings} ping${S.pings === 1 ? '' : 's'} ${money(S.pingUsd)}`, 'cyan'])
  else if (st.kind === 'warm') out.push([`● cache warm ${minutes(st.left)}`, 'green'])
  else if (st.kind === 'cooling') out.push([`◐ cache cools in ${minutes(st.left)}`, WARN])
  else if (st.kind === 'cold') out.push([`○ cache cold ${ago(-st.left)}`, big ? HOT : 'gray'])
  else out.push(['cache –', 'gray'])
  // what this chat has already paid to rewrite cold caches, beside the next send's estimate
  if (S.coldRestarts.length) out.push([`Cold rewrites ${money(S.coldRestarts.reduce((a, c) => a + c.usd, 0))} (${S.coldRestarts.length})`, 'gray'])
  // the engine's own reading once a request has run; before that another session's on the same account, then the shared usage reading
  let limits = S.rateLimits.filter((l) => !l.resetsAt || Date.parse(l.resetsAt) > now) // a window that reset since is stale
  if (!limits.length) limits = borrowedLimits(fleet, { seat: S.seat, desktop: !onTerminal }, now)
  if (!limits.length) limits = S.planWindows
  const five = limits.find((l) => l.kind === 'five_hour')
  const week = limits.find((l) => l.kind === 'seven_day')
  if (five) out.push(limitSegment('5h', five, 'purple'))
  if (week) out.push(limitSegment('Week', week, 'green'))
  // its reset is the weekly one's, already shown
  if (S.fable) out.push(limitSegment('Fable', S.fable, 'pink', false))
  for (const l of S.rateLimits) if (l.kind !== 'five_hour' && l.kind !== 'seven_day') out.push(limitSegment(LIMIT_LABEL[l.kind] || l.kind, l, 'gray'))
  out.push([`session ${money(S.costUsd)}`, 'salmon'])
  if (S.resumeAt) out.push([`⏸ resumes ${clock(S.resumeAt)}`, WARN])
  // who the terminal session runs as: a configured seat's label, else the signed-in account
  const who = S.seat ? `seat ${S.seat}` : S.account ? mask(S.account) : ''
  if (onTerminal && who) out.push([who, 'teal'])
  return paint(out)
}

function footerLabel() {
  const parts = []
  const st = cacheState(myHeartbeat())
  const big = S.ctx >= settings.bigTokens
  if (st.kind === 'kept') parts.push('cache kept warm')
  else if (st.kind === 'cooling' && big) parts.push(`cache cools in ${minutes(st.left)} · /keepwarm`)
  else if (st.kind === 'cold' && big) parts.push(`cache cold · rewrite ≈ ${money(rewriteCost(S.ctx, S.model, ttlMin()))}`)
  const high = S.rateLimits.filter((l) => (l.percentUsed || 0) >= 80)
  if (high.length) parts.push(limitsText(high))
  if (H.text) parts.push(`handoff ready · /${names.handoff} continue`)
  return parts.join(' · ')
}

function sortFleet(list) {
  const rank = { waiting: 0, working: 1, idle: 2 }
  return [...list].sort((a, b) => {
    const r = (rank[a.state] ?? 3) - (rank[b.state] ?? 3)
    if (r !== 0) return r
    const la = msLeft(a.lastActivity, a.ttlMin) ?? Infinity
    const lb = msLeft(b.lastActivity, b.ttlMin) ?? Infinity
    return la - lb
  })
}

function cacheCell(hb) {
  const st = cacheState(hb)
  if (st.kind === 'kept') return ['kept warm', 'cyan']
  if (st.kind === 'warm') return ['warm ' + minutes(st.left), 'green']
  if (st.kind === 'cooling') return ['cools in ' + minutes(st.left), 'yellow']
  if (st.kind === 'cold') return ['cold ' + minutes(-st.left), (hb.ctx || 0) >= settings.bigTokens ? 'red' : 'gray']
  return ['–', 'gray']
}

function stateCell(hb) {
  if (hb.stale) return ['? silent', 'gray']
  if (hb.state === 'waiting') return ['⏳ waiting', 'magenta']
  if (hb.state === 'working') return ['● working', 'cyan']
  return ['○ idle', 'gray']
}

// Text props for a colour name; 'gray' draws dim, which every theme has
function tone(color, extra = {}) {
  return color === 'gray' ? { ...extra, dimColor: true } : { ...extra, color }
}

function boardText() {
  const rows = sortFleet(fleet).map((hb) => {
    const [state] = stateCell(hb)
    const [cache] = cacheCell(hb)
    return `${pad(state, 11)} ${pad(clip(mask(hb.label), 40), 41)} ${pad(tokens(hb.ctx), 6)} ${pad(cache, 13)} ${money(hb.costUsd)}${hb.agentsRunning ? '  ' + hb.agentsRunning + ' agents' : ''}${hb.self ? '  (this one)' : ''}`
  })
  return ['Sessions on this machine:', ...rows].join('\n')
}

function drawBoard($, e) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const width = Math.max(60, (e.props && e.props.bodyColumns) || 100)
  const labelWidth = Math.max(16, Math.min(44, width - 62))
  const list = sortFleet(fleet)
  const header = Text({ dimColor: true, children: [`${pad('STATE', 11)} ${pad('SESSION', labelWidth + 1)} ${pad('CONTEXT', 8)} ${pad('CACHE', 14)} ${pad('COST', 7)} AGENTS`] })
  const rows = list.map((hb, i) => {
    const [state, stateColor] = stateCell(hb)
    const [cache, cacheColor] = cacheCell(hb)
    const label = clip(mask(hb.label || hb.id), labelWidth) + (hb.self ? ' ◂' : '')
    const ctx = tokens(hb.ctx) + (hb.window ? ' ' + Math.round((100 * (hb.ctx || 0)) / hb.window) + '%' : '')
    const cells = [
      Text(tone(stateColor, { children: [pad(state, 11) + ' '] })),
      Text({ bold: !!hb.self, children: [pad(label, labelWidth + 1) + ' '] }),
      Text({ children: [pad(ctx, 8) + ' '] }),
      Text(tone(cacheColor, { children: [pad(cache, 14) + ' '] })),
      Text({ children: [pad(money(hb.costUsd), 7) + ' '] }),
      Text({ dimColor: !hb.agentsRunning, children: [String(hb.agentsRunning || 0) + '  '] }),
    ]
    const big = (hb.ctx || 0) >= settings.bigTokens
    if (big && !hb.stale && i < 9) {
      cells.push(
        Button({
          key: 'kw-' + hb.id,
          label: hb.keepWarm ? 'stop warm' : 'keep warm',
          hotkey: String(i + 1),
          plain: true,
          dimColor: !hb.keepWarm && cacheState(hb).kind !== 'cooling',
          onPress: async () => {
            now = await $.clock.now()
            if (hb.self) {
              S.autoWarm = !S.keepWarm
              if (S.keepWarm) stopKeepWarm($, 'turned off')
              else startKeepWarm($, settings.keepWarmHours)
              await heartbeat($, true)
            } else {
              await $.store.set('cmd:' + hb.id, { keepWarm: !hb.keepWarm, at: now })
              $.ui.toast(`Sent to "${mask(hb.label)}". It applies within 30 seconds.`)
            }
            await readFleet($)
            $.ui.invalidate('ui.render')
          },
        }),
      )
    }
    const line = Box({ flexDirection: 'row', children: cells })
    const detail = []
    if (hb.state === 'waiting' && hb.waitingFor) detail.push(`needs you: ${mask(hb.waitingFor)}`)
    else if (hb.state === 'working' && hb.tool) detail.push(`running ${mask(hb.tool)}`)
    if (hb.coldCount) detail.push(`${hb.coldCount} cold restart${hb.coldCount === 1 ? '' : 's'} ${money(hb.coldUsd)}`)
    if (hb.keepWarm) detail.push(`warm until ${clock(hb.keepWarmUntil)}, ${hb.pings} ping(s) ${money(hb.pingUsd)}`)
    if (detail.length === 0) return line
    return Box({ flexDirection: 'column', children: [line, Text({ dimColor: true, children: ['            └ ' + detail.join(' · ')] })] })
  })
  const totalCost = list.reduce((a, hb) => a + (hb.costUsd || 0), 0)
  const totalCold = list.reduce((a, hb) => a + (hb.coldUsd || 0), 0)
  const waiting = list.filter((hb) => hb.state === 'waiting').length
  const footer = Text({
    dimColor: true,
    children: [`${list.length} session${list.length === 1 ? '' : 's'} · ${money(totalCost)} total · ${waiting} waiting on you · cold restarts ${money(totalCold)} · keep warm reads the cache before it expires · Esc closes`],
  })
  return Box({ flexDirection: 'column', children: [header, ...rows, Text({ children: [' '] }), footer] })
}
