// The hourly log cleanup, against a real temporary folder (claude plugin test cannot touch real files).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PRUNE_LOGS_JS } from './register.mjs'

const DAY = 86400000
const LOG = 'cache-keeper-cold-compact-log-'
const prune = (dir, ...node) => spawnSync(process.execPath, [...node, '-e', PRUNE_LOGS_JS, dir, String(30 * DAY), `${LOG}me.txt`])

test('only old logs of other chats go; anything that may hold an undelivered message stays', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'prune-logs-'))
  try {
    const put = (name, days, text = '{"action":"compact"}\n') => {
      fs.writeFileSync(join(dir, name), text)
      const at = new Date(Date.now() - days * DAY)
      fs.utimesSync(join(dir, name), at, at)
    }
    put(`${LOG}old.txt`, 31)
    put(`${LOG}new.txt`, 29)
    put(`${LOG}me.txt`, 90)
    put(`${LOG}undelivered.txt`, 90, '{"action":"not-resent","text":"typed"}\n') // the only copy if its lost file failed
    put('cache-keeper-lost-x-1-1.txt', 400)
    put('other.txt', 400)
    fs.mkdirSync(join(dir, `${LOG}folder.txt`))
    const before = fs.readdirSync(dir)
    assert.equal(prune(dir).status, 0)
    assert.deepEqual(fs.readdirSync(dir), before.filter((name) => name !== `${LOG}old.txt`))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// a message lost in a crash never gets a 'not-resent' line: these lines are then its only record
for (const action of ['queued-head', 'queued-behind-compact', 'resend-held']) {
  test(`an old log with the typed text of a ${action} line stays`, () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'prune-logs-'))
    try {
      const log = join(dir, `${LOG}old.txt`)
      fs.writeFileSync(log, `${JSON.stringify({ sid: 'old', action, text: 'typed' })}\n`)
      fs.utimesSync(log, new Date(0), new Date(0))
      assert.equal(prune(dir).status, 0)
      assert.ok(fs.existsSync(log))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

// the attachment dialog's "Other" box: words typed there are logged as the answer, not as text
test('an old log with an answer typed in the attachment dialog stays', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'prune-logs-'))
  try {
    const log = join(dir, `${LOG}old.txt`)
    fs.writeFileSync(log, `${JSON.stringify({ sid: 'old', event: 'asked', answer: 'typed' })}\n`)
    fs.utimesSync(log, new Date(0), new Date(0))
    assert.equal(prune(dir).status, 0)
    assert.ok(fs.existsSync(log))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing folder is left alone', () => {
  assert.equal(prune(join(tmpdir(), `prune-logs-missing-${process.pid}`)).status, 0)
})

test('a log written between the check and the delete stays', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'prune-logs-'))
  try {
    const log = join(dir, `${LOG}old.txt`), late = join(dir, 'late.cjs')
    fs.writeFileSync(log, '{"action":"compact"}\n')
    fs.utimesSync(log, new Date(0), new Date(0))
    // stands in for the resumed chat: writes as soon as the script has read the log
    fs.writeFileSync(late, `const fs = require('fs'), read = fs.readFileSync
let done
fs.readFileSync = (path, ...rest) => {
  const text = read(path, ...rest)
  if (!done && String(path).endsWith('old.txt')) { done = true; fs.appendFileSync(path, '{"action":"not-resent"}') }
  return text
}`)
    assert.equal(prune(dir, '-r', late).status, 0)
    assert.match(fs.readFileSync(log, 'utf8'), /not-resent/)
    assert.deepEqual(fs.readdirSync(dir).sort(), [`${LOG}old.txt`, 'late.cjs'].sort())
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
