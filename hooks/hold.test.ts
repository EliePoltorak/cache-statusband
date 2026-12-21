import { expect, mock, test as kitTest } from 'claude-code/testing'
// The kit's 5 s per test fails whichever test is running when other sessions load the machine (2026-11-03)
const test = (name: string, a: any, b?: any) => (b ? kitTest(name, { timeoutMs: 30000, ...a }, b) : kitTest(name, { timeoutMs: 30000 }, a))
import { ago, borrowedLimits, capFirst, fableLimit, HUES, paint, pattern, resumeTime, spentWindows, lastContext, modelName, planWindows, untilText } from './register.mjs'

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
    on('store.set', async (_: unknown, e: any) => (storeGate && (await storeGate), kept.set(e.key, e.value), { value: undefined }))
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
    if (e.command === 'compact' && hookHeld) return Promise.reject(new Error('cache-statusband: command.run: called from a prompt.submit hook, it would wait on the turn this hook is holding; run it from a later event (turn.complete) (host check)'))
    if (e.command === 'compact') seen.compacts++, seen.order.push('compact')
    if (e.command === 'compact' && failCompact) throw new Error('compactor down')
    if (e.command === 'compact' && hangCompact) return new Promise(() => {})
    if (e.command === 'compact' && holdCompact) return new Promise((res) => (releaseCompact = () => res({ text: compactOutput })))
    return { text: e.command === 'compact' ? compactOutput : '' }
  })
  on('prompt.submit', async (_: unknown, e: any) => {
    if (e.origin?.kind === 'plugin' && hookHeld) return { drop: 'host check: held' }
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
// the prompt.submit hook of the person's message has not returned yet
let hookHeld = false
let storeGate: Promise<unknown> | null = null
let openGate: () => void = () => {}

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


async function settle(clock: any, done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await clock.advance(10)
}

// 2026-12-21 maint-442: a slow queue backup (store.set > 50 ms) kept the hook held when the 50 ms compact timer fired
test('a slow queue backup does not strand the prompt: the compact runs after the hook returns', SETUP, async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // the store write takes 400 ms of the mock clock
  storeGate = new Promise((res) => (openGate = () => res(0)))
  hookHeld = true
  const sub = ($.prompt.submit({ text: 'carry on', origin: COMPOSER, wait: false } as never) as Promise<unknown>).finally(() => { hookHeld = false })
  await clock.advance(1000) // well past the 50 ms compact timer, with the store write still pending
  openGate()
  await clock.advance(10)
  const r = await sub
  expect('drop' in (r as object)).toBe(true)
  await settle(clock, () => seen.submits.length > 0)
  await clock.advance(20000)
  expect(seen.compacts).toBe(1)
  expect(seen.submits).toEqual(['carry on'])
  expect(seen.fills).toEqual([])
})

async function coldHeld($: any, on: any) {
  const kept = new Map<string, unknown>()
  const { clock, seen } = engine($, on, { label: 'A' }, kept)
  answer(on, seen, null)
  await clock.advance(60000)
  kept.set('last:sid-test', { ctx: 300000, at: await clock.now(), model: 'claude-opus-5-5' })
  await clock.advance(77 * 60000)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  hookHeld = true
  const r = await $.prompt.submit({ text: 'carry on', origin: COMPOSER, wait: false } as never)
  expect('drop' in (r as object)).toBe(true)
  return { clock, seen }
}
// never released: after the retries the failure is logged loudly and the prompt is not lost
test('a compact refused for good is logged as compact-failed and the prompt goes back to the box', SETUP, async ($, on) => {
  const { clock, seen } = await coldHeld($, on)
  await clock.advance(30000)
  await settle(clock, () => seen.log.includes('put-back'))
  // the kit drops a handler after its first throw, so the retry itself is not exercised here (README of this change)
  expect(seen.log).toContain('"action":"compact-failed"')
  expect(seen.log).toContain('"action":"put-back"')
  expect(JSON.stringify(seen.fills)).toMatch(/carry on/)
  hookHeld = false
})
