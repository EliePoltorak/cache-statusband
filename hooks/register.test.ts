import { expect, mock, test as kitTest } from 'claude-code/testing'
// The kit's 5 s per test fails whichever test is running when other sessions load the machine (2026-11-03)
const test = (name: string, a: any, b?: any) => (b ? kitTest(name, { timeoutMs: 30000, ...a }, b) : kitTest(name, { timeoutMs: 30000 }, a))
import { ago, borrowedLimits, capFirst, fableLimit, HUES, paint, pattern, resumeTime, spentWindows, lastContext, modelName, planWindows, untilText, compactRetry } from './register.mjs'

const COMPOSER = { kind: 'composer' } as never
let compactOutput = '' // what the engine's /compact prints: '' compacted, 'Not compacted · …' refused
// An example setup: an account rotator and a merge-pr workflow, as the README describes
const SETUP = { options: { seatFileTerminal: '~/.claude-cli-accounts/.active', seatFileDesktop: '~/.claude-app-seats/.active', rotatorWakePattern: String.raw`^\s*Usage reset:[^\n]*\baccount was rotated\b`, prPattern: String.raw`(?:^|\s)/?merge-pr\s+#?(\d+)` } }


// The engine beneath the mod: a terminal session on seat A, nothing on disk but the seat file
function engine($: any, on: any, seat = { label: 'A' }, kept?: Map<string, unknown>) {
  const clock = mock.clock(on)
  if (kept) {
    // a store already holding what an earlier run of this mod wrote
    on('store.get', (_: unknown, e: any) => ({ value: kept.get(e.key) }))
    on('store.set', async (_: unknown, e: any) => {
      if (slowSave && String(e.key).startsWith('queued')) await new Promise<void>((res) => (releaseSave = res))
      return kept.set(e.key, e.value), { value: undefined }
    })
    on('store.delete', (_: unknown, e: any) => (kept.delete(e.key), { value: undefined }))
    on('store.keys', () => ({ value: [...kept.keys()] }))
  } else mock.store(on)
  mock.env(on, { USERPROFILE: 'C:/Users/T', ...(desktopEntry ? { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } : {}) })
  const seen = { compacts: 0, submits: [] as string[], asUsers: [] as unknown[], fills: [] as { text: string; mode?: string }[], asks: 0, toasts: [] as string[], order: [] as string[], attempts: [] as string[], log: '', logPath: '', lost: [] as { path: string; len: number }[] }
  on('session.id', () => ({ value: 'sid-test' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.surface', () => ({ value: 'terminal' }))
  on('session.surfaces', () => ({ value: headlessRun ? [] : ['terminal'] }))
  on('session.messages', () => ({ value: [] }))
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('agent.list', () => ({ value: [] }))
  // the cold-compact log is a file that exists once something has been written to it
  on('fs.exists', (_: unknown, e: any) => ({ value: String(e.path ?? e).includes('.active') || (recordingOn && String(e.path ?? e).includes('recording.json')) || (String(e.path ?? e).split(String.fromCharCode(92)).join('/').endsWith('/.claude-shared/state') && !noStateDir) || (String(e.path ?? e).includes('cold-compact-log') && seen.log !== '') }))
  on('fs.read', (_: unknown, e: any) => ({ value: String(e.path ?? e).includes('cold-compact-log') ? seen.log : String(e.path ?? e).includes('recording.json') ? '{"on":true}' : seat.label }))
  on('command.run', (_: unknown, e: any) => {
    if (e.command === 'compact' && hookOpen()) throw new Error('called from a prompt.submit hook')
    if (e.command === 'compact') seen.compacts++, seen.order.push('compact')
    if (e.command === 'compact' && failCompact) throw new Error('compactor down')
    if (e.command === 'compact' && hangCompact) return new Promise(() => {})
    if (e.command === 'compact' && holdCompact) return new Promise((res) => (releaseCompact = () => res({ text: compactOutput })))
    return { text: e.command === 'compact' ? compactOutput : '' }
  })
  on('prompt.submit', async (_: unknown, e: any) => {
    if (e.origin?.kind === 'plugin' && hookOpen()) throw new Error('called from a prompt.submit hook')
    if (e.origin?.kind === 'plugin' && failSubmit && failSubmit.test(e.text)) throw new Error('not now')
    // a host that refuses the submit (Stop, its limit, another hook) resolves { drop }
    if (e.origin?.kind === 'plugin') seen.attempts.push(e.text)
    if (e.origin?.kind === 'plugin' && beforeDrop) await beforeDrop(e)
    if (e.origin?.kind === 'plugin' && dropSubmit && dropSubmit.test(e.text)) return { drop: 'refused' }
    if (e.origin?.kind === 'plugin' && holdSubmit && holdSubmit.test(e.text)) return new Promise((res) => (heldResolve = res))
    if (e.origin?.kind === 'plugin' && failAsUser && e.origin.asUser && failAsUser.test(e.text)) throw new Error('not as the person')
    // the host shows asUser on the origin
    if (e.origin?.kind === 'plugin') seen.submits.push(e.text), seen.asUsers.push(e.origin.asUser), seen.order.push('send:' + e.text)
    if (e.origin?.kind === 'plugin' && duringSubmit) await duringSubmit(e)
    return { text: e.text }
  })
  on('prompt.fill', (_: unknown, e: any) => (refuseFill ? { isFilled: false } : (seen.fills.push({ text: e.text, mode: e.mode }), { isFilled: true })))
  on('prompt.read', () => ({ value: { text: boxDraft, cursor: boxDraft.length } }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.measure', () => ({ changed: [] }))
  on('ui.toast', (_: unknown, e: unknown) => (seen.toasts.push(JSON.stringify(e)), { value: undefined }))
  on('fs.write', (_: unknown, e: any) => (String(e.path).includes('cache-keeper-lost-') ? seen.lost.push({ path: String(e.path), len: String(e.text).length }) : ((seen.log = String(e.text)), (seen.logPath = String(e.path))), { value: undefined }))
  return { clock, seen }
}

// $.ui.ask reaches the engine as an AskUserQuestion tool call
// a plugin resend whose text matches this throws, as a host that refuses the submit would
let failSubmit: RegExp | null = null
// a plugin resend whose text matches this resolves { drop }, as a host that refuses it does without throwing
let dropSubmit: RegExp | null = null
// a plugin resend whose text matches this never settles, as a host holding it would
let holdSubmit: RegExp | null = null
// the prompt box refuses every fill, as under a dialog
let refuseFill = false
let heldResolve: ((v: unknown) => void) | null = null
// a plugin resend sent asUser whose text matches this throws; without asUser it goes through
let failAsUser: RegExp | null = null
// runs inside a plugin resend before the host decides whether to refuse it
let beforeDrop: ((e: any) => Promise<void>) | null = null
// runs inside a plugin resend, while the drain is under way
let duringSubmit: ((e: any) => Promise<void>) | null = null
// screen recording is on: names and secrets are masked in what the mod shows
let recordingOn = false
// the host still has the prompt hook open: it refuses a /compact and a resend
let hookOpen: () => boolean = () => false
// the backup copy of a queued message is written only when the test releases it
let slowSave = false
let releaseSave: () => void = () => {}
// the engine's /compact throws
let failCompact = false
// the engine's /compact never settles
let hangCompact = false
// the engine's /compact waits until the test releases it
let holdCompact = false
let releaseCompact: () => void = () => {}
// no ~/.claude-shared/state folder: the cold-compact log is not written, and the folder is not made
let noStateDir = false
// a plain -p run: the session draws on no surface
let headlessRun = false
// the desktop app's entrypoint
let desktopEntry = false
// what the person has typed in the prompt box
let boxDraft = ''

function answer(on: any, seen: { asks: number; options?: string[]; question?: string }, label: string | null) {
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool !== 'AskUserQuestion') return { result: {} }
    seen.asks++
    ;(seen as any).options = (e.questions?.[0]?.options ?? []).map((o: any) => o.label ?? o)
    ;(seen as any).question = String(e.questions?.[0]?.question ?? '')
    if (label === null) throw new Error('asked')
    const q = e.questions?.[0]?.question ?? ''
    return { result: { questions: e.questions, answers: { [q]: label } } }
  })
}

async function start($: any, ctx: number, clock: any) {
  await clock.advance(60000) // a real clock never reads 0
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: ctx, window: 1000000, percent: ctx / 10000 }, rateLimits: [], changed: [] })
}

test('the rotator wake-up compacts and resumes on its own, with no dialog', SETUP, async ($, on) => {
  const { clock, seen } = engine($, on)
  answer(on, seen, null)
  await start($, 300000, clock)
  const r = await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Fresh weekly quota is available now - continue where you left off.', origin: COMPOSER, wait: false } as never)
  expect('drop' in (r as object)).toBe(true)
  await clock.advance(100)
  expect(seen.compacts).toBe(1)
  expect(seen.submits.length).toBe(1)
  expect(seen.submits[0]).toMatch(/^Usage reset:/)
  expect(seen.asks).toBe(0)
})

test('a small context woken by the rotator is sent as is', SETUP, async ($, on) => {
  const { clock, seen } = engine($, on)
  await start($, 100000, clock)
  const r = await $.prompt.submit({ text: 'Usage reset: the 5h limit capped, so the CLI account was rotated to C. Go on.', origin: COMPOSER, wait: false } as never)
  expect('drop' in (r as object)).toBe(false)
  await clock.advance(100)
  expect(seen.compacts).toBe(0)
})

// owner 2026-11-11: the person's cold send compacts first too, with no dialog
test("the person's cold send compacts, then sends the message, without asking", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  // the chat's last reply, 77 minutes ago: past the 1-hour cache
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'approve, B', origin: COMPOSER, wait: false } as never)
  expect(seen.asks).toBe(0)
  expect('drop' in (r as object)).toBe(true)
  await clock.advance(100)
  expect(seen.compacts).toBe(1)
  expect(seen.submits).toEqual(['approve, B'])
  expect(seen.asUsers).toEqual([true]) // the person's own words stay the person's
  await settle(clock, () => seen.log.includes('auto-compact')) // the hot path does not wait on the log
  expect(seen.log).toContain('"event":"auto-compact"')
  expect(seen.log).toContain('"action":"compact-first"')
})

// owner 2026-11-11: an attachment cannot survive a resend, so its cold send keeps the choice to cancel
async function coldAttachment($: any, on: any, label: string) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, label)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'what is this', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
  await clock.advance(100)
  expect(seen.asks).toBe(1)
  expect(seen.options).toEqual(['Send anyway', 'Cancel'])
  expect(seen.compacts).toBe(0)
  await settle(clock, () => seen.log.includes('skip-media') && seen.log.includes('"event":"asked"'))
  expect(seen.log).toContain('"action":"skip-media"')
  return { r, seen, clock }
}
test("the person's cold send with an attachment asks, and Send anyway sends it as typed", SETUP, async ($, on) => {
  const { r } = await coldAttachment($, on, 'Send anyway')
  expect('drop' in (r as object)).toBe(false)
})
test("the person's cold send with an attachment asks, and Cancel puts the text back unsent", SETUP, async ($, on) => {
  const { r, seen, clock } = await coldAttachment($, on, 'Cancel')
  expect('drop' in (r as object)).toBe(true)
  await settle(clock, () => seen.toasts.some((t) => /Not sent/.test(t)))
  expect(seen.submits).toEqual([])
  expect(JSON.stringify(seen.fills)).toMatch(/what is this/)
  expect(seen.toasts.join(' ')).toMatch(/back in the prompt box/)
})

// a dialog is a question: it ends in a question mark
test('the attachment dialog question ends in a question mark', SETUP, async ($, on) => {
  const { seen } = await coldAttachment($, on, 'Send anyway')
  expect(seen.question).toMatch(/\?\s*$/)
})
// a dialog that cannot be answered (dismissed, or not shown) must not block the send
test('an attachment dialog that rejects logs ask-failed and sends the message as typed', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null) // the ask rejects
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'what is this', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('ask-failed'))
  expect(seen.asks).toBe(1)
  expect('drop' in (r as object)).toBe(false) // goes through as typed
  expect(seen.log).toContain('"event":"ask-failed"')
  expect(seen.log).toContain('"event":"ask-outcome"')
  expect(seen.log).toContain('"action":"sent-as-typed"')
  expect(seen.log).not.toContain('handed-back')
  expect(seen.log).not.toContain('"event":"asked"')
  expect(seen.compacts).toBe(0)
})
// an answer that is neither label (free text typed under "Other") is a cancel, never a send
test('free text typed under Other in the attachment dialog does not send', SETUP, async ($, on) => {
  const { r, seen, clock } = await coldAttachment($, on, 'send it, but with the other file')
  expect('drop' in (r as object)).toBe(true)
  await settle(clock, () => seen.toasts.some((t) => /Not sent/.test(t)))
  expect(seen.submits).toEqual([])
  expect(seen.compacts).toBe(0)
  expect(JSON.stringify(seen.fills)).toMatch(/what is this/)
})
test('Cancel on the attachment dialog says so when the box refuses the text', SETUP, async ($, on) => {
  refuseFill = true
  try {
    const { r, seen, clock } = await coldAttachment($, on, 'Cancel')
    expect('drop' in (r as object)).toBe(true)
    await settle(clock, () => seen.toasts.some((t) => /Not sent/.test(t)))
    expect(seen.fills).toEqual([])
    expect(seen.toasts.join(' ')).toMatch(/could not be put back/)
    expect(seen.toasts.join(' ')).not.toMatch(/back in the prompt box:/)
    expect(seen.log).toContain('what is this') // the log holds the only copy
  } finally {
    refuseFill = false
  }
})
// the chat changes while the attachment dialog is up: the message is never sent into the new chat
async function attachmentDialogAcrossClear($: any, on: any, reply: string | null) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  on('classic.SessionStart', () => ({}))
  on('tool.call', async (_: unknown, e: any) => {
    if (e.tool !== 'AskUserQuestion') return { result: {} }
    seen.asks++
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    if (reply === null) throw new Error('dismissed') // Esc on the now-stale dialog
    const q = e.questions?.[0]?.question ?? ''
    return { result: { questions: e.questions, answers: { [q]: reply } } }
  })
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'what is this', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
  expect(seen.asks).toBe(1)
  expect('drop' in (r as object)).toBe(true)
  await settle(clock, () => seen.fills.length >= 1)
  expect(seen.compacts).toBe(0)
  expect(seen.submits).toEqual([])
  expect(JSON.stringify(seen.fills)).toMatch(/what is this/)
  expect(seen.toasts.join('\n')).toMatch(/attach it again/)
  // the outcome of a failed ask is logged once decided: handed back, never also sent
  if (reply === null) {
    expect(seen.log).toContain('"event":"ask-failed"')
    expect(seen.log).toContain('"event":"ask-outcome"')
    expect(seen.log).toContain('"action":"handed-back"')
    expect(seen.log).not.toContain('sent-as-typed')
  }
}
test('a /clear while the attachment dialog is up hands the text back instead of sending it into the new chat', SETUP, ($, on) => attachmentDialogAcrossClear($, on, 'Send anyway'))
test('an attachment dialog dismissed after a /clear does not send the message into the new chat', SETUP, ($, on) => attachmentDialogAcrossClear($, on, null))

// a chat under the compaction floor goes as typed, attachment or not: no dialog about a compaction that would not run
test("the person's cold send with an attachment on a chat under the compaction floor goes as typed, with no dialog", SETUP, async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1) // refused: the floor is set
    await clock.advance(3 * 60000)
    const r = await $.prompt.submit({ text: 'what is this', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-floor'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.asks).toBe(0)
    expect(seen.compacts).toBe(1)
    expect(seen.log).not.toContain('skip-media')
  } finally {
    compactOutput = ''
  }
})

test('the rotator changing the seat file leaves a running chat alone: only its wake-up moves it', SETUP, async ($, on) => {
  const seat = { label: 'A' }
  const { clock, seen } = engine($, on, seat)
  answer(on, seen, null)
  await start($, 300000, clock)
  seat.label = 'H' // the rotator moved the merge-pr sessions to another account
  await clock.advance(5 * 60000)
  const r = await $.prompt.submit({ text: 'what would it take?', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  expect('drop' in (r as object)).toBe(false) // goes as typed: the chat is not taken for cold
  expect(seen.compacts).toBe(0)
  expect(seen.asks).toBe(0)
})

// The wake-up rotates the chat cold, and the compaction it runs leaves it cold (rotatedCold stays true): only justCompacted
// keeps the next plain message from being compacted a second time
test('right after a compaction on a chat that is still cold, the next message is not compacted again', SETUP, async ($, on) => {
  const { clock, seen } = engine($, on, { label: 'A' })
  answer(on, seen, null)
  await start($, 300000, clock)
  await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 1)
  expect(seen.compacts).toBe(1)
  // compactTriedAt is set only by a compaction that failed, timed out or was refused, never by a successful one. It starts at 0 and the test clock
  // starts near 0, so without this advance 'now - compactTriedAt < 2 minutes' is true and skip-just-tried would mask justCompacted
  await clock.advance(3 * 60000)
  const r = await $.prompt.submit({ text: 'go on', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(1)
  expect(seen.asks).toBe(0)
})

// A typed /compact is local: on a cold big chat it passes through the guard (logged as local), never compacted first
test('a typed /compact on a cold big chat passes the guard as local, uncompacted', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: '/compact', command: { name: 'compact', args: '' }, origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('guard-pass'))
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(0)
  expect(seen.log).toContain('"local":true')
  expect(seen.log).not.toContain('skip-slash')
})

// J5: the wake-up is compacted first even within 2 minutes of a try that failed, since the new account may succeed
test('a rotator wake-up is still compacted within 2 minutes of a failed compaction', SETUP, async ($, on) => {
  failCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1)
    await clock.advance(60000)
    const r = await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 2)
    expect('drop' in (r as object)).toBe(true)
    expect(seen.compacts).toBe(2)
  } finally {
    failCompact = false
  }
})

const usage = (o: Record<string, unknown>) => ({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5', ...o })

test('the TTL comes from the API report: a 1-hour write reported after 20 idle minutes stays on 1 hour', async ($, on) => {
  const { clock } = engine($, on)
  let next: unknown = null
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: next }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  const step = async (u: unknown) => {
    next = u
    const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
    // a streaming event: drain it to its result
    if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
    else await it
  }
  await step(usage({ cache_read_input_tokens: 290000, cache_creation_input_tokens: 0 }))
  await clock.advance(20 * 60000)
  await step(usage({ cache_creation_input_tokens: 290000, cache_creation: { ephemeral_1h_input_tokens: 290000, ephemeral_5m_input_tokens: 0 } }))
  const r: any = await $.command.run({ command: 'cache', args: '' })
  expect(r.text).toMatch(/cache window 60 min \(reported by the API\)/)
})

// The real engine's usage has no cache_creation split: the idle gap alone must not drop to 5
test('a rewrite after 6 idle minutes with no TTL report stays on 1 hour', async ($, on) => {
  const { clock } = engine($, on)
  let next: unknown = null
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: next }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  const step = async (u: unknown) => {
    next = u
    const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
    if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
    else await it
  }
  await step(usage({ cache_read_input_tokens: 290000, cache_creation_input_tokens: 0 }))
  await clock.advance(6 * 60000)
  await step(usage({ cache_creation_input_tokens: 290000 }))
  const r: any = await $.command.run({ command: 'cache', args: '' })
  expect(r.text).toMatch(/cache window 60 min \(assumed; on the 5-minute API cache run \/cache ttl 5, which sets every session\)/)
  await $.command.run({ command: 'cache', args: 'ttl 5' })
  const set: any = await $.command.run({ command: 'cache', args: '' })
  expect(set.text).toMatch(/cache window 5 min \(set by you\)/)
  expect(set.text).not.toMatch(/assumed/)
})

// A TTL the API reports as 5 minutes is not "assumed", so the status line names no setting
test('a 5-minute TTL from the API split shows no hint, even without a write', async ($, on) => {
  const { clock } = engine($, on)
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 290000, cache_creation: { ephemeral_5m_input_tokens: 1 } }) }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  const r: any = await $.command.run({ command: 'cache', args: '' })
  expect(r.text).toMatch(/cache window 5 min/)
  expect(r.text).not.toMatch(/assumed|ttl 5,/)
})

// A keep-warm ping that writes means the cache was already cold: on an assumed window, say how to set 5
for (const [ttl, hint] of [['', true], ['ttl 60', false], ['measured', false], ['5m split', false]] as const) {
  test(`a keep-warm ping that finds the cache cold ${hint ? 'names' : 'does not name'} /cache ttl 5 (${ttl || 'auto'})`, SETUP, async ($, on) => {
    const { clock, seen } = engine($, on)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'OPEN\n', stderr: '' } }))
    on('session.usage', () => ({ value: { context: { tokens: 300000, window: 1000000 } } }))
    on('turn.complete', () => ({ text: '' }))
    on('model.fork', () => ({ value: { text: 'ok', usage: usage({ cache_creation_input_tokens: 300000 }) } }))
    on('turn.step', async function* () {
      // '5m split': the API reports a 5-minute TTL with no write, so the window is 5 but not assumed
      const split = ttl === '5m split' ? { cache_creation: { ephemeral_5m_input_tokens: 1 } } : {}
      return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 290000, ...split }) }
    })
    await start($, 300000, clock)
    if (ttl === 'ttl 60') await $.command.run({ command: 'cache', args: ttl })
    const step = async () => {
      const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
      if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
      else await it
    }
    await step()
    if (ttl === 'measured') {
      // a cache hit after 6 idle minutes measures the 1-hour TTL
      await clock.advance(6 * 60000)
      await step()
      const r: any = await $.command.run({ command: 'cache', args: '' })
      expect(r.text).toMatch(/cache window 60 min \(measured\)/)
    }
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'end_turn' } as never)
    await clock.advance(53 * 60000)
    const stop = seen.toasts.find((t) => /Keep warm off/.test(t)) ?? ''
    expect(stop).toMatch(/instead of reading the cache/)
    const status: any = await $.command.run({ command: 'cache', args: '' })
    expect(status.text).toContain('Cold restarts this session: 1')
    if (hint) expect(stop).toMatch(/\/cache ttl 5/)
    else expect(stop).not.toMatch(/ttl 5/)
  })
}

test('auto keep warm starts at turn end and stops once the merge-pr PR merges', SETUP, async ($, on) => {
  const { clock } = engine($, on)
  let state = 'OPEN'
  on('process.run', () => ({ value: { exitCode: 0, stdout: state + '\n', stderr: '' } }))
  on('session.usage', () => ({ value: { context: { tokens: 300000, window: 1000000 } } }))
  on('turn.complete', () => ({ text: '' }))
  on('model.fork', () => ({ value: { text: 'ok', usage: usage({ cache_read_input_tokens: 300000 }) } }))
  await start($, 300000, clock)
  await $.prompt.submit({ text: '/merge-pr 123', command: { name: 'merge-pr', args: '123' }, origin: COMPOSER, wait: false } as never)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'end_turn' } as never)
  let r: any = await $.command.run({ command: 'cache', args: '' })
  expect(r.text).toMatch(/Keep warm is on/)
  state = 'MERGED'
  await clock.advance(16 * 60000)
  r = await $.command.run({ command: 'cache', args: '' })
  expect(r.text).not.toMatch(/Keep warm is on/)
  expect(r.text).toMatch(/off in this session/)
})

test('the band reads the Fable weekly limit, the model and the reset clocks', async () => {
  const body = { limits: [
    { kind: 'weekly_scoped', scope: { model: { display_name: 'Sonnet' } }, percent: 2, resets_at: 1 },
    { kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, percent: 6, resets_at: 1793055599 },
  ] }
  expect(fableLimit(body)).toEqual({ percentUsed: 6, resetsAt: new Date(1793055599 * 1000).toISOString() })
  expect(fableLimit({})).toBe(null)
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-fable-5-1[1m]')).toBe('Fable 5.1')
  const at = Date.parse('2026-10-29T08:00:00Z')
  expect(untilText('2026-10-29T11:30:00Z', at)).toBe('3h30m')
  expect(untilText('2026-11-04T22:00:00Z', at)).toBe('6d14h')
  expect(untilText('2026-10-30T07:05:00Z', at)).toBe('23h05m')
  expect(untilText('2026-10-29T08:40:00Z', at)).toBe('40m')
  expect(untilText('2026-10-28T00:00:00Z', at)).toBe('')
  expect(ago(177 * 3600000 + 48 * 60000)).toBe('7d9h')
})

test('an opened session measures its first request from the transcript tail', async () => {
  const reply = (ctx: number, ts: string, extra = {}) => JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: ts, effort: 'high', message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_read_input_tokens: ctx - 2002, cache_creation_input_tokens: 0, output_tokens: 2000 } }, ...extra })
  const lines = ['{"cut mid-row', reply(300000, '2026-10-28T10:00:00Z'), reply(5000, '2026-10-28T10:05:00Z', { isSidechain: true }), '{"type":"user"}', '']
  expect(lastContext(lines)).toEqual({ ctx: 300000, at: Date.parse('2026-10-28T10:00:00Z'), model: 'claude-opus-5-5', effort: 'high' })
  const compacted = [...lines, JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-28T11:00:00Z', compactMetadata: { postTokens: 155040 } })]
  expect(lastContext(compacted)).toEqual({ ctx: 155040, at: Date.parse('2026-10-28T11:00:00Z'), compacted: true })
  expect(lastContext(['', '{"type":"user"}'])).toBe(null)
})

test('a session that has sent nothing takes 5h and weekly from the shared usage reading', async () => {
  const body = { five_hour: { utilization: 44, resets_at: '2026-10-29T11:49:59Z' }, seven_day: { utilization: 36, resets_at: 1793055599 }, seven_day_opus: null }
  expect(planWindows(body)).toEqual([
    { kind: 'five_hour', percentUsed: 44, resetsAt: '2026-10-29T11:49:59Z' },
    { kind: 'seven_day', percentUsed: 36, resetsAt: new Date(1793055599 * 1000).toISOString() },
  ])
  expect(planWindows({ five_hour: null })).toEqual([])
})

test('setup-specific features stay off unless configured, and a bad pattern turns its feature off', async () => {
  expect(pattern('')).toBe(null)
  expect(pattern('([')).toBe(null)
  expect(pattern(String.raw`merge-pr (\d+)`)?.exec('merge-pr 12')?.[1]).toBe('12')
})

test('a reopened chat borrows plan windows from the freshest session on the same account', async () => {
  const at = Date.parse('2026-10-29T10:00:00Z')
  const five = (pct: number, resetsAt: string) => [{ kind: 'five_hour', percentUsed: pct, resetsAt }]
  const list = [
    { seat: 'A', desktop: false, updatedAt: at - 60000, rateLimits: five(40, '2026-10-29T12:00:00Z') },
    { seat: 'A', desktop: false, updatedAt: at - 1000, rateLimits: five(44, '2026-10-29T12:00:00Z') },
    { seat: 'B', desktop: true, updatedAt: at, rateLimits: five(90, '2026-10-29T12:00:00Z') },
    { seat: 'A', desktop: false, updatedAt: at, rateLimits: five(1, '2026-10-29T12:00:00Z'), self: true },
  ]
  expect(borrowedLimits(list, { seat: 'A', desktop: false }, at)[0].percentUsed).toBe(44)
  expect(borrowedLimits(list, { seat: '', desktop: true }, at)[0].percentUsed).toBe(90)
  expect(borrowedLimits([{ seat: 'A', updatedAt: at, rateLimits: five(80, '2026-10-29T09:00:00Z') }], { seat: 'A', desktop: false }, at)).toEqual([])
})

test('auto-resume waits for the last full window to reset, and only for usage', async () => {
  const at = Date.parse('2026-10-29T10:00:00Z')
  const limits = [
    { kind: 'five_hour', percentUsed: 100, resetsAt: '2026-10-29T12:00:00Z' },
    { kind: 'seven_day', percentUsed: 40, resetsAt: '2026-11-04T23:00:00Z' },
  ]
  expect(spentWindows(limits, null, 'claude-opus-5-5').map((l) => l.kind)).toEqual(['five_hour'])
  expect(resumeTime(spentWindows(limits, null, 'claude-opus-5-5'), at)).toBe(Date.parse('2026-10-29T12:00:00Z') + 60000)
  // Fable's weekly cap only stops a Fable chat
  const fable = { percentUsed: 100, resetsAt: '2026-11-04T23:00:00Z' }
  expect(spentWindows([], fable, 'claude-opus-5-5')).toEqual([])
  expect(resumeTime(spentWindows([], fable, 'claude-fable-5-1'), at)).toBe(Date.parse('2026-11-04T23:00:00Z') + 60000)
  // nothing full, or no reset time: no time to resume at
  expect(resumeTime(spentWindows([{ kind: 'five_hour', percentUsed: 80 }], null, ''), at)).toBe(null)
})

test('a chat cut short by spent usage sends "Resume" once the window renews; a throttle does not', { options: { autoResume: true } }, async ($, on) => {
  const { clock, seen } = engine($, on)
  on('classic.StopFailure', () => ({}))
  await start($, 50000, clock)
  const t0 = 60000 // the mock clock starts at 0 and start() advanced it a minute
  const resetsAt = new Date(t0 + 30 * 60000).toISOString()
  await $.session.measure({ context: { tokens: 50000, window: 1000000, percent: 5 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt }], changed: [] } as never)
  await ($ as any).classic.StopFailure({ error: 'rate_limit', error_details: "You've hit your usage limit" })
  await clock.advance(20 * 60000)
  expect(seen.submits).toEqual([])
  await clock.advance(12 * 60000)
  expect(seen.submits).toEqual(['Resume'])
})

test('a short throttle or an overload arms no resume', { options: { autoResume: true } }, async ($, on) => {
  const { clock, seen } = engine($, on)
  on('classic.StopFailure', () => ({}))
  await start($, 50000, clock)
  await ($ as any).classic.StopFailure({ error: 'rate_limit', error_details: 'Too many requests, slow down' })
  await ($ as any).classic.StopFailure({ error: 'overloaded', error_details: 'Overloaded' })
  await clock.advance(70 * 60000) // past the hourly fallback a wrongly armed resume would use
  expect(seen.submits).toEqual([])
})

// WCAG contrast ratio of two #rrggbb colours
function contrast(a: string, b: string) {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

test('neighbouring segments alternate dark and light, so any two neighbours contrast', async () => {
  const painted = paint([['a', 'blue'], ['b', 'cyan'], ['c', 'blue']])
  expect(painted.map(([, bg]) => bg)).toEqual([HUES.blue[0], HUES.cyan[1], HUES.blue[0]])
  for (const [dark, light] of Object.values(HUES)) {
    expect(contrast(dark, '#ffffff')).toBeGreaterThanOrEqual(4.5) // its text reads
    expect(contrast(light, '#1e1e1e')).toBeGreaterThanOrEqual(4.5)
    for (const [, otherLight] of Object.values(HUES)) expect(contrast(dark, otherLight)).toBeGreaterThanOrEqual(3) // any neighbour pair
  }
})

test('each segment starts with a capital, past a leading symbol', async () => {
  expect(capFirst('● cache warm 42m')).toBe('● Cache warm 42m')
  expect(capFirst('medium')).toBe('Medium')
  expect(capFirst('5h 27% · 3h22m')).toBe('5h 27% · 3h22m')
  expect(capFirst('⏸ resumes 3:10am')).toBe('⏸ Resumes 3:10am')
  expect(capFirst('you@example.com')).toBe('you@example.com')
})

test('a big chat the app reopens compacts before a cold send, from the kept record when the transcript is too big to read', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('fs.stat', () => ({ value: { kind: 'file', size: 26 * 1024 * 1024 } }))
  on('process.run', () => {
    throw new Error('CLI only')
  })
  await clock.advance(60000)
  const at = await clock.now()
  // what this mod wrote after the chat's last reply, 77 minutes ago: past the 1-hour cache
  kept.set('last:sid-test', { ctx: 545000, at, model: 'claude-opus-5-5', effort: 'high' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Give me the e-mail', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  expect(seen.asks).toBe(0)
  expect(seen.compacts).toBe(1)
})

test('a cold send that Claude Code auto-compacts still counts as a cold rewrite, and the count is kept for a reopen', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock } = engine($, on, { label: 'A' }, kept)
  let next: unknown = null
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: next }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  const step = async (u: unknown) => {
    next = u
    const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
    if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
    else await it
  }
  const oneHour = (n: number) => ({ cache_creation_input_tokens: n, cache_creation: { ephemeral_1h_input_tokens: n, ephemeral_5m_input_tokens: 0 } })
  await step(usage(oneHour(400000)))
  await clock.advance(77 * 60000) // the 1-hour cache lapses
  await $.command.run({ command: 'compact', args: '' }) // as the auto-compaction marks it
  await step(usage(oneHour(260000)))
  const rec = kept.get('last:sid-test') as { cold: unknown[] }
  expect(rec.cold.length).toBe(1)
})

test('a reopened chat whose record ends in a compaction counts its first big write as a cold rewrite', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock } = engine($, on, { label: 'A' }, kept)
  let next: unknown = null
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: next }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  // an `at` of 0 is the record written between a compaction and the next request
  kept.set('last:sid-test', { ctx: 160000, at: 0, model: 'claude-opus-5-5' })
  await clock.advance(31 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  next = usage({ cache_creation_input_tokens: 160000, cache_creation: { ephemeral_1h_input_tokens: 160000, ephemeral_5m_input_tokens: 0 } })
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  const rec = kept.get('last:sid-test') as { cold: unknown[] }
  expect(rec.cold.length).toBe(1)
})

// The resend runs through several host round trips after the timer fires: wait for it, a few ticks at a time
async function settle(clock: any, done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await clock.advance(10)
}

// Owner 2026-11-02: a cold, big, idle chat woken by another session compacts BEFORE the message is processed
// (the engine queues another session's message isMeta: the fixture carries it, as the real one does)
const PEER = { kind: 'peer' } as never
async function coldPeer($: any, on: any, idleMin: number, ctx = 300000, origin: unknown = PEER) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null) // nobody is there to answer a dialog
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(idleMin * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const r = await $.prompt.submit({ text: 'PR 12 merged; pick up the next one', origin, ...(origin === PEER ? { isMeta: true } : {}), wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length + seen.fills.length >= 1)
  return { r, seen }
}

test('a cold, large session woken by another session compacts before the message runs, with no dialog', async ($, on) => {
  const { r, seen } = await coldPeer($, on, 77)
  expect('drop' in (r as object)).toBe(true) // the message did not reach the model on the cold cache
  expect(seen.asks).toBe(0)
  expect(seen.order).toEqual(['compact', 'send:[peer message, resent by cache-keeper]\nPR 12 merged; pick up the next one'])
  expect(seen.asUsers).toEqual([undefined]) // a peer's message is framed as the mod's, never the person's own words
})

// R10 2026-11-03: a refused /compact still returns; it must not be logged, or treated, as a compaction
test('a cold compact the compactor refuses is logged as skipped, not as compacted', async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  try {
    const { seen } = await coldPeer($, on, 77)
    expect(seen.log).toContain('"action":"compact-skipped"')
    expect(seen.log).not.toContain('"action":"compacted"')
    expect(seen.order).toEqual(['compact', 'send:[peer message, resent by cache-keeper]\nPR 12 merged; pick up the next one'])
  } finally {
    compactOutput = ''
  }
})

// Pre-push review 2026-11-05: a second message during the compaction waits; it must not overtake the first
test('a message that arrives while the cold compact runs goes after the first one, not before', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const a = await $.prompt.submit({ text: 'first', origin: PEER, isMeta: true, wait: false } as never)
  const b = await $.prompt.submit({ text: 'second', origin: PEER, isMeta: true, wait: false } as never)
  const c = await $.prompt.submit({ text: 'third', origin: { kind: 'task-notification' } as never, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 3)
  expect('drop' in (a as object)).toBe(true)
  expect('drop' in (b as object)).toBe(true)
  expect('drop' in (c as object)).toBe(true)
  expect(seen.compacts).toBe(1)
  expect(seen.order).toEqual(['compact', 'send:[peer message, resent by cache-keeper]\nfirst', 'send:[peer message, resent by cache-keeper]\nsecond', 'send:[task-notification message, resent by cache-keeper]\nthird'])
})

// Pre-push review round 2: a resend that cannot be submitted stops the rest, so none overtakes or overwrites it
test('when a queued resend cannot be submitted, it goes back to the prompt box with the messages behind it', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  failSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await $.prompt.submit({ text: 'second', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.order).toEqual(['compact'])
    // both go back in the prompt box, the failed one first, appended to whatever is there
    expect(seen.fills).toEqual([{ text: '[peer message, resent by cache-keeper]\nfirst\n\n[peer message, resent by cache-keeper]\nsecond', mode: 'append' }])
    expect(seen.toasts.some((t) => /2 messages are back in the prompt box/.test(t))).toBe(true)
  } finally {
    failSubmit = null
  }
})

// Review round 3: a submit the host refuses RESOLVES { drop }; it is a failure, not a delivery
test('a resend the host refuses with a drop goes back to the prompt box with the messages behind it', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  dropSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await $.prompt.submit({ text: 'second', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.submits).toEqual([])
    expect(seen.fills.length).toBe(1)
    expect(seen.fills[0].mode).toBe('append')
    expect(seen.fills[0].text).toMatch(/first[\s\S]*\n\n[\s\S]*second/)
    expect(seen.log).not.toContain('not-resent') // put back, not lost
  } finally {
    dropSubmit = null
  }
})

// A put-back message must not run into what the person has typed
test('messages put back in the prompt box start a blank line after the draft', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  dropSubmit = /first/
  boxDraft = 'half typed'
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.fills[0].mode).toBe('append')
    expect(seen.fills[0].text.startsWith('\n\n[peer message')).toBe(true)
  } finally {
    dropSubmit = null
    boxDraft = ''
  }
})

// Messages queued for one chat never go into the next one after /clear
test('a /clear during a compaction puts the queued messages back instead of sending them to the new chat', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  hangCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    await settle(clock, () => seen.toasts.some((t) => /meant for the previous chat/.test(t)))
    expect(seen.fills[0].text).toContain('first')
    expect(seen.toasts.some((t) => /meant for the previous chat/.test(t))).toBe(true)
    // a later message in the new chat is not held behind the old chat's queue
    await $.prompt.submit({ text: 'new chat', origin: PEER, wait: false } as never)
    await clock.advance(200)
    expect(seen.log).toContain('"event":"guard-pass"') // the new chat's message went through, so the next line is not vacuous
    expect(seen.log).not.toContain('"queued-behind-compact","text":"new chat"')
  } finally {
    hangCompact = false
  }
})

// The old chat's compaction ending after /clear leaves the new chat as it found it
test('a compaction that ends after /clear does not mark the new chat compacted', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  holdCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    await settle(clock, () => seen.fills.length >= 1)
    releaseCompact()
    await clock.advance(200)
    await $.prompt.submit({ text: 'later', origin: PEER, wait: false } as never)
    await clock.advance(200)
    // the new chat's message is logged with the guard's view of it: not compacted by the old chat's run
    expect(seen.log).toContain('"event":"guard-pass"')
    expect(seen.log).not.toContain('"justCompacted":true')
    expect(seen.submits).toEqual([]) // nothing of the old chat's was resent into the new one
  } finally {
    holdCompact = false
  }
})

// A /clear during the last resend must not leave the queue open with no drain
test('a /clear during the last resend leaves no queue behind to swallow the next message', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  duringSubmit = async () => {
    duringSubmit = null
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
  }
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    await clock.advance(200)
    const r = await $.prompt.submit({ text: 'later', origin: PEER, wait: false } as never)
    await clock.advance(200)
    // the new chat's message is not held behind a queue nobody will drain
    expect('drop' in (r as object)).toBe(false)
    expect(seen.log).not.toContain('"queued-behind-compact","text":"later"')
  } finally {
    duringSubmit = null
  }
})

// A resend the host refuses is not tried again as the mod: Stop or another hook meant it
test('a refused resend is not retried under another identity', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  holdCompact = true
  dropSubmit = /wake/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    // no origin: queued as possibly the person's, so it would try asUser and then without it
    await $.prompt.submit({ text: 'wake', wait: false } as never)
    releaseCompact()
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.attempts.filter((t) => t === 'wake')).toEqual(['wake'])
    expect(seen.fills[0].text).toContain('wake')
  } finally {
    holdCompact = false
    dropSubmit = null
  }
})

// A message arriving while the queue drains is appended to it, so it cannot overtake an earlier one
test('a message that arrives during the drain goes after the queued ones', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
  await $.prompt.submit({ text: 'second', origin: PEER, wait: false } as never)
  // the third arrives while the first is being resent, mid-drain
  let late: unknown
  duringSubmit = async (e) => {
    if (/first/.test(e.text) && !late) late = await $.prompt.submit({ text: 'third', origin: PEER, wait: false } as never)
  }
  try {
    await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 3)
  } finally {
    duringSubmit = null
  }
  expect('drop' in (late as object)).toBe(true) // queued behind, not sent ahead
  expect(seen.compacts).toBe(1)
  expect(seen.order.filter((o) => o.startsWith('send:')).map((o) => o.split('\n')[1])).toEqual(['first', 'second', 'third'])
})

// A refused compaction leaves the context as big as it was: retrying on every wake would refuse again
test('a refused compaction sets the floor, so the next cold peer wake is skipped', async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1)
    // past the 2-minute retry pause, and the cache is cold again
    await clock.advance(3 * 60000)
    const r = await $.prompt.submit({ text: 'two', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-floor'))
    expect('drop' in (r as object)).toBe(false) // goes through as is
    expect(seen.compacts).toBe(1)
    expect(seen.log).toContain('"action":"skip-floor"')
  } finally {
    compactOutput = ''
  }
})

// the person's own cold send honours the floor too: a chat the compactor would refuse again goes as typed
test("a refused compaction sets the floor, so the person's next cold send goes as typed", async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1)
    await clock.advance(3 * 60000)
    const r = await $.prompt.submit({ text: 'two', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-floor'))
    expect('drop' in (r as object)).toBe(false) // goes through as typed
    expect(seen.compacts).toBe(1)
    expect(seen.asks).toBe(0)
    expect(seen.log).toContain('"action":"skip-floor"')
  } finally {
    compactOutput = ''
  }
})

// a compaction that just failed is not retried for 2 minutes: the person's next cold send goes as typed
test("a failed compaction holds back the person's next cold send for 2 minutes", async ($, on) => {
  failCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1)
    await clock.advance(60000)
    const r = await $.prompt.submit({ text: 'two', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-just-tried'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.compacts).toBe(1)
    expect(seen.asks).toBe(0)
  } finally {
    failCompact = false
  }
})

// a try that just failed holds an attachment back too: it goes as typed, with no dialog about a compaction that would not run
test("a failed compaction sends the person's next attachment as typed, with no dialog", async ($, on) => {
  failCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.compacts).toBe(1)
    await clock.advance(60000)
    const r = await $.prompt.submit({ text: 'what is this', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-just-tried'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.asks).toBe(0)
    expect(seen.compacts).toBe(1)
    expect(seen.log).not.toContain('skip-media')
  } finally {
    failCompact = false
  }
})

// a typed /session-handoff reads the whole conversation: compacting first would hand over a summary
test('a typed /session-handoff on a cold big chat is not compacted', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  for (const name of ['session-handoff', 'cache-keeper:session-handoff']) {
    const r = await $.prompt.submit({ text: '/' + name, command: { name, args: '' }, origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    expect('drop' in (r as object)).toBe(false)
  }
  expect(seen.compacts).toBe(0)
  expect(seen.asks).toBe(0)
  // passed as local (not as a slash command to skip), under both names: both depend on HANDOFF_SKILL
  await settle(clock, () => (seen.log.match(/"local":true/g) || []).length >= 2)
  expect((seen.log.match(/"local":true/g) || []).length).toBe(2)
  expect(seen.log).not.toContain('skip-slash')
})

// A typed /compact the compactor refused counts too: the next cold wake does not try the same size again
test('a refused /compact the person typed sets the floor for cold wakes', async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'compact', args: '' })
    expect(seen.compacts).toBe(1)
    await clock.advance(3 * 60000)
    const r = await $.prompt.submit({ text: 'two', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-floor'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.compacts).toBe(1)
  } finally {
    compactOutput = ''
  }
})

// A /compact the person started is running: a cold wake meanwhile does not start a second one
test('a cold wake during a /compact the person typed does not compact again', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  holdCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    const manual = $.command.run({ command: 'compact', args: '' })
    await settle(clock, () => seen.compacts >= 1)
    await $.prompt.submit({ text: 'peer', origin: PEER, wait: false } as never)
    await clock.advance(200)
    expect(seen.compacts).toBe(1)
    expect(seen.log).toContain('"action":"skip-running"')
    releaseCompact()
    await manual
  } finally {
    holdCompact = false
  }
})

// A /compact the person typed that never ends stops counting as running after 20 minutes
test('a /compact the person typed that never ends does not switch the cold guard off for good', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  hangCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    $.command.run({ command: 'compact', args: '' }).catch(() => {})
    await settle(clock, () => seen.compacts >= 1)
    await clock.advance(21 * 60000)
    await $.prompt.submit({ text: 'peer', origin: PEER, wait: false } as never)
    await clock.advance(200)
    await settle(clock, () => seen.compacts >= 2)
    expect(seen.compacts).toBe(2)
  } finally {
    hangCompact = false
  }
})

// A chat change while a resend is out puts the previous chat's messages back in arrival order
test('a /clear while a resend is out puts the messages back in arrival order', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  holdCompact = true
  dropSubmit = /first/
  duringSubmit = null
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await $.prompt.submit({ text: 'second', origin: PEER, wait: false } as never)
    await $.prompt.submit({ text: 'third', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    // the /clear lands while the first resend is out; that resend is then refused
    beforeDrop = async (e) => {
      if (!/first/.test(e.text)) return
      beforeDrop = null
      await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    }
    releaseCompact()
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.fills.length).toBe(1)
    const t = seen.fills[0].text
    expect(t.indexOf('first')).toBeLessThan(t.indexOf('second'))
    expect(t.indexOf('second')).toBeLessThan(t.indexOf('third'))
  } finally {
    holdCompact = false
    dropSubmit = null
    beforeDrop = null
  }
})

// A refusal that comes after the 10-minute deadline is recorded, like one that came in time
test('a compaction refused after its deadline still sets the floor', async ($, on) => {
  compactOutput = 'Not compacted · fast-jev: below 5% minimum: 2% reduction'
  holdCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'one', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    await clock.advance(11 * 60000) // past the deadline: the queue goes as typed
    await settle(clock, () => seen.submits.length >= 1)
    releaseCompact() // and only now the compactor refuses
    await clock.advance(3 * 60000)
    await $.prompt.submit({ text: 'two', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-floor'))
    expect(seen.compacts).toBe(1)
  } finally {
    compactOutput = ''
    holdCompact = false
  }
})

// A prompt with no origin may be the person at the prompt: it compacts first as the person, never framed as a plugin.
// One the host could not classify (a teammate's, or the person's through an unattested channel) goes as typed.
async function unknownOrigin($: any, on: any, origin: unknown, headless: boolean | string = false) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const r = await $.prompt.submit({ text: 'who am I', ...(origin ? { origin } : {}), wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('auto-compact'))
  expect(seen.asks).toBe(0)
  expect(seen.log).toContain('"event":"auto-compact"')
  if (headless) {
    expect(seen.compacts).toBe(0)
    expect('drop' in (r as object)).toBe(false)
    expect(seen.log).toContain(`"action":"skip-${headless === true ? 'headless' : headless}"`)
  } else {
    expect(seen.compacts).toBe(1)
    expect('drop' in (r as object)).toBe(true)
    await settle(clock, () => seen.submits.length >= 1)
    expect(seen.asUsers).toEqual([true]) // maybe the person: resent as the person's, never framed as a plugin's
  }
}
test('a prompt with an unclassified origin goes as typed, not compacted (a resend could keep neither its provenance nor the person)', ($, on) => unknownOrigin($, on, { kind: 'unclassified' }, 'unclassified'))
test("a prompt with no origin is compacted first as the person's", ($, on) => unknownOrigin($, on, undefined))
// An unclassified prompt arriving while a compaction runs is not queued: a resend could not keep its provenance
test('an unclassified prompt during a compaction goes straight on, never queued or resent', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  holdCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    const r = await $.prompt.submit({ text: 'teammate note', origin: { kind: 'unclassified' }, wait: false } as never)
    expect('drop' in (r as object)).toBe(false)
    releaseCompact()
    await settle(clock, () => seen.submits.length >= 1)
    await clock.advance(200)
    expect(seen.submits.some((s) => s.includes('teammate note'))).toBe(false)
  } finally {
    holdCompact = false
  }
})
// A plain -p run's prompt is the person's: dropping it to compact could end the run
test('an sdk prompt in a plain -p run goes as typed, not compacted', async ($, on) => {
  headlessRun = true
  try {
    await unknownOrigin($, on, { kind: 'sdk' }, true)
  } finally {
    headlessRun = false
  }
})
// while an sdk turn in a session that draws on a surface (not a plain -p run) still compacts first
test('an sdk turn in a session with a surface compacts first', async ($, on) => {
  const { r, seen } = await coldPeer($, on, 77, 300000, { kind: 'sdk' })
  expect('drop' in (r as object)).toBe(true)
  expect(seen.compacts).toBe(1)
})
// the app may not have attached a surface yet: its entrypoint says it is the app all the same
test("the desktop app's own sdk turn compacts first before the app attaches", async ($, on) => {
  headlessRun = true
  desktopEntry = true
  try {
    const { r, seen } = await coldPeer($, on, 77, 300000, { kind: 'sdk' })
    expect('drop' in (r as object)).toBe(true)
    expect(seen.compacts).toBe(1)
  } finally {
    headlessRun = false
    desktopEntry = false
  }
})
test("an auto-continuation prompt (after the person's own click) is compacted first as the person's", ($, on) => unknownOrigin($, on, { kind: 'auto-continuation' }))

// A plugin's resend leaves an @ mention unexpanded: the person's prompt with one does not join the queue
test('a prompt of the person with an @ mention does not wait behind a running compaction', async ($, on) => {
  hangCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    expect(seen.compacts).toBe(1)
    const plain = await $.prompt.submit({ text: 'and this', origin: COMPOSER, wait: false } as never)
    const mention = await $.prompt.submit({ text: 'look at @src/x.ts', origin: COMPOSER, wait: false } as never)
    expect('drop' in (plain as object)).toBe(true) // queued behind the compaction
    expect('drop' in (mention as object)).toBe(false) // goes as typed, its mention expanded
    expect(seen.asks).toBe(0) // and is not asked while the compaction runs
  } finally {
    hangCompact = false
  }
})

// An unclassified prompt the engine marks isMeta is an engine notice, not the person: never asked, and never
// compacted for, since a resend could not carry isMeta and would turn a receipt into a turn of its own
test('an unclassified engine notice (isMeta) goes through as is, unasked', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const r = await $.prompt.submit({ text: 'idle notice', origin: { kind: 'unclassified' }, isMeta: true, wait: false } as never)
  await clock.advance(100)
  expect(seen.asks).toBe(0)
  expect(seen.compacts).toBe(0)
  expect('drop' in (r as object)).toBe(false)
  expect(seen.log).toContain('skip-meta')
})

// Final review 2026-11-06: the engine's timed resume after a usage limit is an isMeta auto-continuation that nobody
// clicked: on a cold big chat it compacts first with no dialog, which would otherwise wait with nobody to answer it
test("the engine's own resume after a usage limit (isMeta auto-continuation) compacts first, with no dialog", async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'Your claude.ai usage limit has reset. Continue the task you were working on.', origin: { kind: 'auto-continuation' }, isMeta: true, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length + seen.fills.length >= 1)
  expect('drop' in (r as object)).toBe(true)
  expect(seen.asks).toBe(0)
  expect(seen.order).toEqual(['compact', 'send:[auto-continuation message, resent by cache-keeper]\nYour claude.ai usage limit has reset. Continue the task you were working on.'])
  // Claude Code reports its dropped continue as not run: the toast says it still will
  expect(seen.toasts.some((t) => /automatic continue did not run/.test(t))).toBe(true)
})

// A compaction that never settles must not hold the queue forever
test('a compaction that does not settle in 10 minutes lets the queue go as typed', async ($, on) => {
  hangCompact = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(9 * 60000)
    expect(seen.submits).toEqual([]) // still waiting
    await clock.advance(2 * 60000)
    expect(seen.submits.length).toBe(1)
    expect(seen.log).toContain('"action":"compact-timeout"')
  } finally {
    hangCompact = false
  }
})

test('a failed hourly log prune still lets the fleet drop stale heartbeats', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock } = engine($, on, undefined, kept)
  const runs: any[] = []
  on('process.run', (_: unknown, e: any) => {
    runs.push(e)
    throw new Error('CLI only')
  })
  kept.set('hb:stale', { id: 'stale', updatedAt: 1 })
  await clock.advance(61 * 60000)
  await start($, 1000, clock)
  await settle(clock, () => !kept.has('hb:stale'))
  expect(kept.has('hb:stale')).toBe(false)
  await clock.advance(30000)
  expect(runs.length).toBe(1)
  const { argv, init } = runs[0]
  expect(argv.slice(0, 2)).toEqual(['node', '-e'])
  expect(argv.slice(3)).toEqual(['C:/Users/T/.claude-shared/state', String(30 * 86400000), 'cache-keeper-cold-compact-log-sid-test.txt'])
  expect(init.timeoutMs).toBeGreaterThan(0)
})

test('the cold-compact log is one file per session, stamped in local time', async ($, on) => {
  const { seen } = await coldPeer($, on, 77)
  expect(seen.logPath).toMatch(/cache-keeper-cold-compact-log-sid-test\.txt$/)
  expect(seen.log).toMatch(/"t":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d"/)
})

test('a cold compact that went through is logged as compacted', async ($, on) => {
  const { seen } = await coldPeer($, on, 77)
  expect(seen.log).toContain('"action":"compacted"')
})

// the person's own automatic compaction logs its outcome too, as a peer's does
test("a cold compact of the person's own message is logged as compacted", async ($, on) => {
  const { seen } = await coldPeer($, on, 77, 300000, COMPOSER)
  expect(seen.compacts).toBe(1)
  expect(seen.log).toContain('"action":"compacted"')
})

test("a warm session takes another session's message as is", async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 300000 }) }
  })
  on('session.usage', () => ({ value: {} }))
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(2 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  // a reply in this process: its cache is this process's own, and warm
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  await clock.advance(20 * 60000)
  const r = await $.prompt.submit({ text: 'PR 12 merged; pick up the next one', origin: PEER, wait: false } as never)
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(0)
})

// Owner 2026-11-03 ("no longer prompting to compact on cold cache starts"): a reopened chat
// misses its cache inside the hour too, so the guard compacts before its first send
test('a big chat reopened inside the hour compacts before its first send', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 260000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(31 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Try again', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  expect(seen.asks).toBe(0)
  expect(seen.compacts).toBe(1)
})

// 2026-12-23: on a busy machine the backup copy took longer than the 50 ms timer, so the compaction and the resend ran while the
// prompt hook was still open; the host refused both and the message sat unsent in the prompt box
test('a slow backup copy does not cost the message: compaction and resend wait for the hook to close', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  let open = false
  hookOpen = () => open
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 260000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(31 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    slowSave = true
    open = true
    const sent = $.prompt.submit({ text: 'Try again', origin: COMPOSER, wait: false } as never).then(() => (open = false))
    await clock.advance(3000)
    releaseSave()
    slowSave = false
    await sent
    await settle(clock, () => seen.submits.length > 0)
    expect(seen.compacts).toBe(1)
    expect(seen.submits).toEqual(['Try again'])
    expect(seen.fills).toEqual([])
  } finally {
    hookOpen = () => false
    slowSave = false
  }
})

// The kit gives the mod no reason for this refusal, so the compaction is not tried again here (compactRetry's own tests are below)
test('a compaction and a resend refused while the hook is still closing: the message goes on the second try', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  let closing = true
  hookOpen = () => closing
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 260000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(31 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'Try again', origin: COMPOSER, wait: false } as never)
    await settle(clock, () => seen.log.includes('compact-failed'))
    await clock.advance(100)
    closing = false
    await settle(clock, () => seen.submits.length > 0)
    expect(seen.compacts).toBe(0)
    expect(seen.submits).toEqual(['Try again'])
    expect(seen.fills).toEqual([])
  } finally {
    hookOpen = () => false
  }
})

// The kit reports a handler that threw as "no implementation for command.run", never the host's own words, so the retry is
// tested on a host of its own: `refusals` is what /compact answers first, one entry per try
function refusingHost(refusals: string[]) {
  const seen = { tries: 0, waits: [] as number[] }
  const $ = {
    command: { run: async () => { const why = refusals[seen.tries++]; if (why) throw new Error(why); return { text: '' } } },
    clock: { after: (ms: number, f: () => void) => (seen.waits.push(ms), f()) },
    fs: { exists: async () => false },
  }
  return { $, seen }
}
const HELD = 'cache-statusband: command.run: called from a prompt.submit hook, it would wait on the turn this hook is holding; run it from a later event (turn.complete)'

test('a compaction refused while the prompt hook is closing is tried again after 1, 3 and 10 s, then given up', async () => {
  const twice = refusingHost([HELD, HELD])
  expect(await compactRetry(twice.$, () => false)).toEqual({ text: '' })
  expect(twice.seen).toEqual({ tries: 3, waits: [1000, 3000] })
  const always = refusingHost([HELD, HELD, HELD, HELD, HELD])
  await expect(compactRetry(always.$, () => false)).rejects.toThrow('called from a prompt.submit hook')
  expect(always.seen).toEqual({ tries: 4, waits: [1000, 3000, 10000] })
})

test('a compaction is not tried again after another error, or once the chat changed during the wait', async () => {
  const other = refusingHost(['compactor down'])
  await expect(compactRetry(other.$, () => false)).rejects.toThrow('compactor down')
  expect(other.seen).toEqual({ tries: 1, waits: [] })
  const moved = refusingHost([HELD])
  await expect(compactRetry(moved.$, () => true)).rejects.toThrow('called from a prompt.submit hook')
  expect(moved.seen).toEqual({ tries: 1, waits: [1000] })
})

// A reload of this mod (an update, an enable) fires session.start again in the live process: its own
// heartbeat is moments old, so a warm chat is not taken for a reopened one and is not compacted
test('a reload of the mod does not make a warm chat look reopened', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(5 * 60000)
  kept.set('hb:sid-test', { id: 'sid-test', ctx: 300000, lastActivity: (await clock.now()) - 5 * 60000, reopenedAt: 0, updatedAt: (await clock.now()) - 20000 })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const r = await $.prompt.submit({ text: 'from a peer', origin: PEER, wait: false } as never)
  await clock.advance(100)
  expect(seen.compacts).toBe(0)
  expect(seen.asks).toBe(0)
  expect('drop' in (r as object)).toBe(false)
})

// Without the shared state folder there is no log, and none is made
test('with no ~/.claude-shared/state folder the cold-compact log is not written', async ($, on) => {
  noStateDir = true
  try {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    answer(on, seen, null)
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    const saved = () => [...kept.keys()].filter((k) => k.startsWith('queued:'))
    expect(saved().length).toBe(1)
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 1 && saved().length === 0)
    expect(saved().length).toBe(0)
    expect(seen.compacts).toBe(1)
    expect(seen.log).toBe('')
  } finally {
    noStateDir = false
  }
})

test('a big prompt the guard lets through is logged with why', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 300000 }) }
  })
  on('session.usage', () => ({ value: {} }))
  await clock.advance(60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  await clock.advance(10 * 60000)
  await $.prompt.submit({ text: 'next', origin: COMPOSER, wait: false } as never)
  await settle(clock, () => seen.log !== '') // the hot path does not wait on the log
  expect(seen.log).toContain('"event":"guard-pass"')
  expect(seen.log).toContain('"isCold":false')
  expect(seen.log).toContain('"idleMin":10')
})

test("a small cold session takes another session's message as is", async ($, on) => {
  const small = await coldPeer($, on, 77, 100000)
  expect('drop' in (small.r as object)).toBe(false)
  expect(small.seen.compacts).toBe(0)
})

// Fable 2026-11-05: another plugin submitting the person's own words is compacted first, but resent as the person's
test("another plugin's asUser prompt is resent as the person's words, not framed as the plugin's", async ($, on) => {
  const { r, seen } = await coldPeer($, on, 77, 300000, { kind: 'plugin', name: 'other-mod', asUser: true })
  expect('drop' in (r as object)).toBe(true)
  expect(seen.order).toEqual(['compact', 'send:PR 12 merged; pick up the next one'])
  expect(seen.asUsers).toEqual([true])
})

// Review round 4: the person's own slash command is never compacted first: parked in the box it could be overtaken by a later
// message, and there may be no box. It goes as typed, and what the person typed meanwhile is left alone
test("the person's cold slash command goes as typed, never compacted or put in the box over a draft", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  boxDraft = 'notes typed meanwhile'
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const r = await $.prompt.submit({ text: '/merge-pr 123', command: { name: 'merge-pr', args: '123' }, origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-slash'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.compacts).toBe(0)
    expect(seen.fills).toEqual([])
    expect(seen.log).toContain('"action":"skip-slash"')
  } finally {
    boxDraft = ''
  }
})

// Fable 2026-11-05: the per-session log keeps its newest lines and never grows toward the host's read limit
test('the cold-compact log drops its oldest lines once past 512 Ki characters', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  seen.log = 'OLDEST\n' + 'x'.repeat(99) + '\n'.repeat(1) + ('y'.repeat(99) + '\n').repeat(11000)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'PR 12 merged', origin: PEER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('compact-first'))
  expect(seen.log.length).toBeLessThan(600 * 1024)
  expect(seen.log.startsWith('OLDEST')).toBe(false)
  expect(seen.log.startsWith('y')).toBe(true) // cut at a line boundary
})

// Fable 2026-11-05: a resend the host never answers does not pin the queue; the ones behind it go back to the box
test('a resend the host holds past the deadline hands the rest back instead of swallowing them', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  hangCompact = false
  holdSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await $.prompt.submit({ text: 'second', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await clock.advance(11 * 60000)
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.fills[0].text).toContain('second')
    expect(seen.fills[0].text).not.toContain('first')
    expect(seen.log).toContain('resend-held')
  } finally {
    holdSubmit = null
  }
})

// Fable 2026-11-05: a held resend the host later refuses was never sent, so it goes back to the prompt box
test('a held resend that the host later refuses goes back to the prompt box', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  holdSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await clock.advance(11 * 60000)
    await settle(clock, () => seen.log.includes('resend-held'))
    expect(seen.fills.length).toBe(0)
    heldResolve!({ drop: 'refused' })
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.fills[0].text).toContain('first')
    expect(seen.toasts.some((t) => t.includes('held message was refused'))).toBe(true)
  } finally {
    holdSubmit = null
    heldResolve = null
  }
})

// Fable 2026-11-05: a rotator wake queued behind another message's compaction keeps its unattended fallback
test('a rotator wake queued behind a running compaction still falls back to the plain resend', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  failAsUser = /Usage reset/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    const r = await $.prompt.submit({ text: 'Usage reset: the 5h limit capped, so the CLI account was rotated to C. Go on.', origin: COMPOSER, wait: false } as never)
    expect('drop' in (r as object)).toBe(true) // it waits behind the running compaction
    await clock.advance(100)
    await settle(clock, () => seen.submits.length >= 2)
    expect(seen.compacts).toBe(1)
    expect(seen.submits[1]).toMatch(/^Usage reset:/)
    expect(seen.asUsers[1]).toBe(undefined) // the asUser try threw; the plain resend went in, not the prompt box
    expect(seen.fills).toEqual([])
  } finally {
    failAsUser = null
  }
})

// Fable 2026-11-05 r2: a message parked in the prompt box is logged as put back, not left to read as resent
test('a message put back in the prompt box is logged as put back', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  dropSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('"put-back"'))
    expect(seen.fills.length).toBe(1)
    expect(seen.log).toContain('"put-back"')
  } finally {
    dropSubmit = null
  }
})

// Opus 2026-11-05: a message longer than the kept window is clipped in the log, so the next trim cannot empty it
test('a huge message is clipped in the cold-compact log, so a trim keeps it and the lines before it', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  seen.log = '{"event":"old"}\n'.repeat(70000) // ~1.1 MB of real, newline-terminated lines
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'H'.repeat(700 * 1024), origin: PEER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('compact-first'))
  expect(seen.log).toContain('compact-first')
  expect(seen.log).toContain('"textLen":716800')
  expect(seen.log).toContain('{"event":"old"}') // the trim kept older lines, not just the newest
  expect(seen.log.length).toBeLessThan(700 * 1024)
})

// Fable 2026-11-05 r2: a held resend refused after /clear goes back marked as meant for the previous chat
test('a held resend refused after /clear is put back as meant for the previous chat', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  holdSubmit = /first/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await clock.advance(11 * 60000)
    await settle(clock, () => seen.log.includes('resend-held'))
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    heldResolve!({ drop: 'refused' })
    await settle(clock, () => seen.fills.length >= 1)
    expect(seen.fills[0].text).toContain('first')
    expect(seen.toasts.some((t) => t.includes('meant for the previous chat'))).toBe(true)
  } finally {
    holdSubmit = null
    heldResolve = null
  }
})

// Opus 2026-11-05 r2: the owner's Slack ping is the person's words: compacted first, resent as theirs
test("the owner's Slack ping is compacted first and resent as the person's words", async ($, on) => {
  const { r, seen } = await coldPeer($, on, 77, 300000, { kind: 'slack-ping' })
  expect('drop' in (r as object)).toBe(true)
  expect(seen.order).toEqual(['compact', 'send:PR 12 merged; pick up the next one'])
  expect(seen.asUsers).toEqual([true])
})

// Review round 4: a resend would not attach an @-mentioned file, and parking it in the box lets a later message overtake it: it goes as typed
test("the person's cold prompt with an @ mention goes as typed, never compacted", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'look at @src/x.ts', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('skip-mention'))
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(0)
  expect(seen.fills).toEqual([])
  expect(seen.log).toContain('"action":"skip-mention"')
})
// the same with an attachment on it: not dropped, so no dialog either
test("the person's cold @ prompt with an attachment goes as typed, with no dialog", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'look at @src/x.ts', origin: COMPOSER, attachments: [{ kind: 'image', path: '/repo/a.png' }], wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('skip-mention'))
  expect('drop' in (r as object)).toBe(false)
  expect(seen.asks).toBe(0)
  expect(seen.compacts).toBe(0)
})

// Opus 2026-11-05 r2: a long message that is neither resent nor put back keeps its whole text in a file of its own
test('a long message that could not be resent or put back is kept whole in a lost file', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  refuseFill = true
  dropSubmit = /HUGE/
  const big = 'HUGE' + 'h'.repeat(100 * 1024)
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: big, origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.lost.length >= 1)
    // Only the failed delivery gets a permanent file.
    expect(seen.lost.length).toBe(1)
    expect(seen.lost[0].len).toBeGreaterThan(100 * 1024)
    expect(seen.log).toContain('"textLen"')
  } finally {
    dropSubmit = null
    refuseFill = false
  }
})

// Opus 2026-11-05 r3, now that the person's @ prompt goes as typed: the box and what is typed in it are left alone
test("the person's cold @ prompt leaves a draft in the box alone", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  boxDraft = 'typed meanwhile'
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const r = await $.prompt.submit({ text: 'look at @src/x.ts', origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-mention'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.fills).toEqual([])
    expect(seen.log).not.toContain('not-resent')
  } finally {
    boxDraft = ''
  }
})

test("the person's cold slash command with an @ word is a slash command: as typed, nothing put in the box", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  boxDraft = 'typed meanwhile'
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const r = await $.prompt.submit({ text: '/review @src/x.ts', command: { name: 'review', args: '@src/x.ts' }, origin: COMPOSER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.log.includes('skip-slash'))
    expect('drop' in (r as object)).toBe(false)
    expect(seen.fills).toEqual([])
    expect(seen.log).not.toContain('skip-mention')
  } finally {
    boxDraft = ''
  }
})

// Opus 2026-11-05, reworked 2026-11-11: the person's own slash command never waits behind a compaction (it goes as typed, so it is
// never a head that a /clear could strand), and a /clear still hands the messages that did wait back, marked as meant for the previous chat
test('a /clear during a compaction puts the waiting message back, while the person slash command went as typed', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  hangCompact = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.prompt.submit({ text: 'peer note', origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    const cmd = await $.prompt.submit({ text: '/merge-pr 123', command: { name: 'merge-pr', args: '123' }, origin: COMPOSER, wait: false } as never)
    expect('drop' in (cmd as object)).toBe(false) // not queued behind the compaction
    await clock.advance(100)
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    await settle(clock, () => seen.toasts.some((t) => /meant for the previous chat/.test(t)))
    expect(seen.fills.some((f) => f.text.includes('/merge-pr 123'))).toBe(false)
    expect(seen.fills.some((f) => f.text.includes('peer note'))).toBe(true)
    expect(seen.log).toContain('queued-head')
  } finally {
    hangCompact = false
  }
})

// A message that could be neither resent nor put back is on screen too: the log exists only when ~/.claude-shared/state does
const PEER_WORDS = 'PR 12 merged and the release branch is green again; please pick up the next one on the list and tell me what you find'
test('a message that can be neither resent nor put back is shown in the toast, not only the log', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  refuseFill = true
  dropSubmit = /PR 12 merged/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: PEER_WORDS, origin: PEER, isMeta: true, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.toasts.some((t) => /could not be sent again/.test(t)))
    // the words that were sent, not the sender's frame, and cut to 80 characters
    expect(seen.toasts.join(' ')).toContain(PEER_WORDS.slice(0, 60))
    expect(seen.toasts.join(' ')).not.toContain('resent by cache-keeper')
  } finally {
    dropSubmit = null
    refuseFill = false
  }
})
test('a message handed back after a /clear that the box refuses is shown in the toast', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  hangCompact = true
  refuseFill = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await $.prompt.submit({ text: PEER_WORDS, origin: PEER, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.compacts >= 1)
    await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
    await settle(clock, () => seen.toasts.some((t) => /could not be sent/.test(t)))
    expect(seen.toasts.join(' ')).toContain(PEER_WORDS.slice(0, 60))
    expect(seen.toasts.join(' ')).not.toContain('resent by cache-keeper')
  } finally {
    hangCompact = false
    refuseFill = false
  }
})

// the words in that toast are masked as the band's labels are while the screen is being recorded
test('a message shown in a failure toast is masked while recording', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  refuseFill = true
  recordingOn = true
  dropSubmit = /deploy/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    // the fake key is built at runtime: a whole key literal in source trips secret scanners on every copy of this file
    const key = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwx'
    await $.prompt.submit({ text: `deploy with ${key} now`, origin: PEER, isMeta: true, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.toasts.some((t) => /could not be sent again/.test(t)))
    const toast = seen.toasts.filter((t) => /could not be sent again/.test(t)).join(' ')
    expect(toast).toContain('deploy with')
    expect(toast).not.toContain(key.slice(0, 19))
  } finally {
    dropSubmit = null
    refuseFill = false
    recordingOn = false
  }
})

test('the board masks waiting reasons and running tools only while recording', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock } = engine($, on, { label: 'A' }, kept)
  const key = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwx'
  const tool = `mcp__vault__${key}`
  const peer = { ctx: 1000, updatedAt: await clock.now() }
  kept.set('hb:waiting', { ...peer, id: 'waiting', label: 'peer one', state: 'waiting', waitingFor: `permission for ${tool}` })
  kept.set('hb:working', { ...peer, id: 'working', label: 'peer two', state: 'working', tool })
  const board = async () => JSON.stringify(await $.ui.render({ component: 'Pane', surface: 'terminal', requestId: 'cache-board', props: { bodyColumns: 100 } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(31000)
  const visible = await board()
  expect(visible).toContain(`needs you: permission for ${tool}`)
  expect(visible).toContain(`running ${tool}`)
  recordingOn = true
  try {
    await clock.advance(31000)
    const masked = await board()
    expect(masked).toContain('needs you: permission for mcp__vault__••••••••')
    expect(masked).toContain('running mcp__vault__••••••••')
    expect(masked).not.toContain(key.slice(0, 19))
    expect((kept.get('hb:waiting') as { waitingFor: string }).waitingFor).toBe(`permission for ${tool}`)
    expect((kept.get('hb:working') as { tool: string }).tool).toBe(tool)
  } finally {
    recordingOn = false
  }
})

// what another session waits on (a tool's name) is masked in the waiting toast as its label is
test('a sensitive-looking tool name in the waiting toast is masked while recording', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  recordingOn = true
  try {
    // the fake key is built at runtime: a whole key literal in source trips secret scanners on every copy of this file
    const key = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwx'
    const peer = { id: 'peer', label: 'peer chat', ctx: 1000, updatedAt: await clock.now(), state: 'working', waitingFor: '' }
    kept.set('hb:peer', peer)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await clock.advance(31000)
    kept.set('hb:peer', { ...peer, updatedAt: await clock.now(), state: 'waiting', waitingFor: `permission for mcp__vault__${key}` })
    await clock.advance(31000)
    await settle(clock, () => seen.toasts.some((t) => /is waiting on you/.test(t)))
    const toast = seen.toasts.filter((t) => /is waiting on you/.test(t)).join(' ')
    expect(toast).toContain('permission for')
    expect(toast).not.toContain(key.slice(0, 19))
  } finally {
    recordingOn = false
  }
})

// Only a lost message's first 200 characters are masked (the masker is slow on long text); the word the cut falls in is dropped
async function maskedLostToast($: any, on: any, text: string) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  refuseFill = true
  recordingOn = true
  dropSubmit = /deploy/
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text, origin: PEER, isMeta: true, wait: false } as never)
    await clock.advance(100)
    await settle(clock, () => seen.toasts.some((t) => /could not be sent again/.test(t)))
    return seen.toasts.filter((t) => /could not be sent again/.test(t)).join(' ')
  } finally {
    dropSubmit = null
    refuseFill = false
    recordingOn = false
  }
}
test('a JWT crossing the cut of a long lost message is never shown, not even its start', async ($, on) => {
  // the signature is beyond the cut, so the JWT pattern could never match there: the whole token must be dropped
  const jwt = 'ey' + 'J' + 'A'.repeat(150) + '.' + 'B'.repeat(150) + '.' + 'C'.repeat(20)
  const toast = await maskedLostToast($, on, `deploy with ${jwt} now`)
  expect(toast).toContain('deploy with')
  expect(toast).not.toContain(jwt.slice(0, 20))
})
test('a short key at the start of a long lost message is still masked', async ($, on) => {
  const key = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwx'
  const toast = await maskedLostToast($, on, `deploy with ${key} now ` + 'word '.repeat(5000))
  expect(toast).toContain('deploy with')
  expect(toast).toContain('•')
  expect(toast).not.toContain(key.slice(0, 19))
})

test('a long key word pulled into view by masking never shows the cut-off token after it', async ($, on) => {
  // the first word masks down to a few characters, so what follows it would be on screen: the token the cut falls in is dropped
  const key = 'sk-' + 'ant-' + 'a'.repeat(180)
  const gh = 'gh' + 'p_' + 'b'.repeat(36)
  const toast = await maskedLostToast($, on, `deploy ${key} ${gh} now`)
  expect(toast).toContain('deploy')
  expect(toast).not.toContain('gh' + 'p_')
})
test('a lost message that is one long word shows its length, not an empty quote', async ($, on) => {
  const toast = await maskedLostToast($, on, 'deploy' + 'x'.repeat(5000))
  expect(toast).toContain('(5006 characters)')
})
test("a lost message's own bidi controls are removed, so they cannot break the toast's isolate", async ($, on) => {
  const toast = await maskedLostToast($, on, 'deploy ' + String.fromCharCode(0x2067) + 'now')
  expect(toast).toContain('deploy now')
  expect(toast).not.toContain(String.fromCharCode(0x2067))
})

// a held resend the host later refuses, with the box refusing the put-back too: the toast shows the words
test('a held message refused later and not put back is shown in the toast', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  holdSubmit = /PR 12 merged/
  refuseFill = true
  try {
    await clock.advance(60000)
    kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    await $.prompt.submit({ text: PEER_WORDS, origin: PEER, isMeta: true, wait: false } as never)
    await clock.advance(100)
    await clock.advance(11 * 60000)
    await settle(clock, () => seen.log.includes('resend-held'))
    heldResolve!({ drop: 'refused' })
    await settle(clock, () => seen.toasts.some((t) => t.includes('could not be put back')))
    const toast = seen.toasts.filter((t) => t.includes('could not be put back')).join(' ')
    expect(toast).toContain(PEER_WORDS.slice(0, 60))
    expect(toast).not.toContain('resent by cache-keeper')
  } finally {
    holdSubmit = null
    heldResolve = null
    refuseFill = false
  }
})

// another plugin's context rides on the prompt, and a resend could not carry it: it goes as typed
test("the person's cold send carrying context another plugin added goes as typed, never compacted", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.prompt.submit({ text: 'approve, B', origin: COMPOSER, context: ['a reminder from another plugin'], wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.log.includes('skip-context'))
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(0)
  expect(seen.asks).toBe(0)
  expect(seen.log).toContain('"action":"skip-context"')
})

// no seat files configured: the wake-up still marks the chat cold and compacts it first
test('a rotator wake-up on a big chat compacts first even with no seat file configured', { options: { rotatorWakePattern: SETUP.options.rotatorWakePattern } }, async ($, on) => {
  const { clock, seen } = engine($, on)
  answer(on, seen, null)
  await start($, 300000, clock)
  const r = await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
  expect('drop' in (r as object)).toBe(true)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 1)
  expect(seen.compacts).toBe(1)
  expect(seen.submits[0]).toMatch(/^Usage reset:/)
  expect(seen.asks).toBe(0)
})

// Opus 2026-11-05 r8: a /clear after a rotation leaves an empty chat, which a peer message must not compact
test('after a rotation and /clear, a peer message does not compact the empty new chat', SETUP, async ($, on) => {
  const seat = { label: 'A' }
  const { clock, seen } = engine($, on, seat)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  await start($, 300000, clock)
  seat.label = 'G'
  await clock.advance(5 * 60000)
  await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 1)
  expect(seen.compacts).toBe(1)
  await ($ as any).classic.SessionStart({ source: 'clear', transcript_path: '' })
  await clock.advance(100)
  const r = await $.prompt.submit({ text: 'a note from a peer', origin: PEER, wait: false } as never)
  await clock.advance(200)
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(1)
})

test('after a rotation the chat has used, /fork leaves the forked chat uncompacted for a peer', SETUP, async ($, on) => {
  const seat = { label: 'A' }
  const { clock, seen } = engine($, on, seat)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 290000 }) }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  seat.label = 'G'
  await clock.advance(5 * 60000)
  await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 1)
  expect(seen.compacts).toBe(1)
  // the resumed turn runs on the new account, so the cache there is written
  await clock.advance(1000)
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  await clock.advance(1000)
  await ($ as any).classic.SessionStart({ source: 'fork', transcript_path: '' })
  await clock.advance(100)
  const r = await $.prompt.submit({ text: 'a note from a peer', origin: PEER, wait: false } as never)
  await clock.advance(200)
  expect('drop' in (r as object)).toBe(false)
  expect(seen.compacts).toBe(1)
})

test('a fork made right after a compaction is not compacted again for a peer', SETUP, async ($, on) => {
  const seat = { label: 'A' }
  const { clock, seen } = engine($, on, seat)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  await start($, 300000, clock)
  seat.label = 'G'
  await clock.advance(5 * 60000)
  await $.prompt.submit({ text: 'Usage reset: the weekly limit capped, so the CLI account was rotated to G. Go on.', origin: COMPOSER, wait: false } as never)
  await clock.advance(100)
  await settle(clock, () => seen.submits.length >= 1)
  expect(seen.compacts).toBe(1)
  // no request runs between the compaction and the fork
  await ($ as any).classic.SessionStart({ source: 'fork', transcript_path: '' })
  await clock.advance(100)
  await $.prompt.submit({ text: 'a note from a peer', origin: PEER, wait: false } as never)
  await clock.advance(200)
  expect(seen.compacts).toBe(1)
})

test('a fork of a big chat idle past its cache lifetime compacts first for a peer', SETUP, async ($, on) => {
  const { clock, seen } = engine($, on)
  answer(on, seen, null)
  on('classic.SessionStart', () => ({}))
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 290000 }) }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: {} }))
  await start($, 300000, clock)
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  await clock.advance(3 * 60 * 60000)
  await ($ as any).classic.SessionStart({ source: 'fork', transcript_path: '' })
  await clock.advance(100)
  const r = await $.prompt.submit({ text: 'a note from a peer', origin: PEER, wait: false } as never)
  expect('drop' in (r as object)).toBe(true)
  await settle(clock, () => seen.compacts >= 1)
  expect(seen.compacts).toBe(1)
})


test('the last assistant usage can report its cache window on reopen', async () => {
  const row = (minutes: number) => JSON.stringify({ type: 'assistant', message: { usage: {
    cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: minutes === 60 ? 500 : 0, ephemeral_5m_input_tokens: minutes === 5 ? 500 : 0 },
  } } })
  expect(lastContext([row(60), row(5)])?.ttl).toBe(5)
  expect(lastContext([row(5), row(60)])?.ttl).toBe(60)
})

for (const field of ['floor', 'refusedAt']) {
  test(`a reopened chat retains its ${field} for the growth check`, SETUP, async ($, on) => {
    const kept = new Map<string, unknown>()
    const { clock, seen } = engine($, on, { label: 'A' }, kept)
    kept.set('last:sid-test', { ctx: 300000, at: 1, [field]: 240000 })
    await clock.advance(77 * 60000)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const r = await $.prompt.submit({ text: 'next', origin: COMPOSER, wait: false } as never)
    expect('drop' in (r as object)).toBe(false)
    await clock.advance(100)
    expect(seen.compacts).toBe(0)
  })
}

test('a silent ultrareview note keeps its metadata even behind a cold send', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  kept.set('last:sid-test', { ctx: 300000, at: 1 })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'first', origin: PEER, wait: false } as never)
  const r = await $.prompt.submit({ text: 'The user stopped the ultrareview session above. Do not respond to the stop notification.', origin: { kind: 'task-notification' }, isMeta: true, wait: false } as never)
  expect('drop' in (r as object)).toBe(false)
  await clock.advance(100)
  expect(seen.compacts).toBe(1)
})

for (const [guard, delay, expected] of [['on', 5, 0], ['off', 80, 0], ['on', 80, 1]] as const) {
  test(`auto-resume with guard ${guard} after ${delay} minutes runs ${expected} compactions`, { options: { autoResume: true } }, async ($, on) => {
    const { clock, seen } = engine($, on)
    on('classic.StopFailure', () => ({}))
    on('turn.step', async function* () {
      return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 300000 }) }
    })
    await start($, 300000, clock)
    await $.command.run({ command: 'cache', args: 'guard ' + guard })
    const it = ($ as any).turn.step({ model: 'claude-opus-5-5', messages: [] })
    if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
    else await it
    const resetsAt = new Date((1 + delay) * 60000).toISOString()
    await $.session.measure({ context: { tokens: 300000, window: 1000000, percent: 30 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt }], changed: [] } as never)
    await ($ as any).classic.StopFailure({ error: 'rate_limit', error_details: "You've hit your usage limit" })
    await clock.advance((delay + 2) * 60000)
    expect(seen.submits).toEqual(['Resume'])
    expect(seen.compacts).toBe(expected)
  })
}

test("recovery puts only the current chat's saved messages in the box without sending", SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  kept.set('queued:sid-test:100:1', { at: 100, text: 'review before sending' })
  kept.set('queued:other:100:1', { at: 100, text: 'another chat' })
  await start($, 300000, clock)
  expect(seen.fills.length).toBe(0)
  await $.command.run({ command: 'cache', args: 'recover' })
  expect(seen.fills).toEqual([{ text: 'Recovered drafts (check before sending):\n\nreview before sending', mode: 'append' }])
  expect(seen.submits.length).toBe(0)
  expect(kept.has('queued:sid-test:100:1')).toBe(false)
  expect(kept.has('queued:other:100:1')).toBe(true)
})

// the store's file was damaged on 2026-12-02: every read failed, the start stopped, and the terminal's band lost the model and effort
test('a store that cannot be read still gives the terminal its model, effort and seat, and keep warm still pings', SETUP, async ($, on) => {
  const broken = () => { throw new Error('Unexpected non-whitespace character after JSON') }
  const kept = { get: broken, set: broken, delete: broken, keys: broken } as never
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  let pings = 0
  on('model.fork', () => (pings++, { value: { text: 'ok', usage: usage({ cache_read_input_tokens: 300000 }) } }))
  on('turn.step', async function* () {
    return { answer: '', toolUses: [], usage: usage({ cache_read_input_tokens: 300000 }) }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({ value: { context: { tokens: 300000, window: 1000000 } } }))
  await start($, 300000, clock)
  const it = ($ as any).turn.step({ model: 'claude-opus-5-5', effort: 'high', messages: [] })
  if (it && typeof it[Symbol.asyncIterator] === 'function') for await (const _ of it) void _
  else await it
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'end_turn' } as never)
  const band = JSON.stringify(await $.ui.render({ component: 'AbovePrompt', surface: 'terminal', props: { bodyColumns: 200 } } as never))
  expect(band).toContain('Opus 5.5')
  expect(band).toMatch(/high/i)
  expect(band).toMatch(/seat A/i)
  await clock.advance(53 * 60000)
  await settle(clock, () => pings > 0)
  expect(pings).toBeGreaterThan(0)
  // with keep warm off, the warning before the cache goes cold still comes
  await $.command.run({ command: 'keepwarm', args: 'off' })
  await clock.advance(56 * 60000)
  await settle(clock, () => seen.toasts.some((x) => /cache goes cold in/.test(x)))
  expect(seen.toasts.join(' ')).toMatch(/This session: 300k-token cache goes cold in/)
})
