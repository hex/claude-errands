// ABOUTME: Exercises listener selection, reader replacement and delivery against a temporary inbox.
// ABOUTME: The process listing fixes the second each synthetic Claude started.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { inboxFor } from '../src/inbox.ts'
import type { DirectCall, Listener } from '../src/talk.ts'

const start = 'Wed Dec 16 09:20:22 2026'
const claude = (pid: number) => ({ pid, startedAt: new Date(start + ' UTC') })
const fixture = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-')))
  const prior = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = root
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prior
    rmSync(root, { recursive: true, force: true })
  })
  const live = new Set([10, 11, 12, 20, 21])
  const inbox = inboxFor(() => [...live].map(pid => pid + ' S ' + start).join('\n'))
  const call: DirectCall = { cwd: root, threadId: 'thread', turnId: 'turn', callId: 'one', text: 'Question', blocked: true }
  const messages = (listener: Listener) => {
    const result = inbox.unheard(listener)
    assert.equal(result.kind, 'messages')
    return result.messages
  }
  return { root, inbox, call, live, messages }
}

test('the nearest real folder wins, a tie needs a choice and an explicit parent is allowed', t => {
  const { root, inbox, call } = fixture(t)
  const child = join(root, 'sub')
  mkdirSync(child)
  symlinkSync(child, join(root, 'link'))
  const parent = inbox.listen(claude(10), root, 20)
  const first = inbox.listen(claude(11), join(root, 'link'), 20)
  const inside = { ...call, cwd: child }
  const result = inbox.store(inside, undefined)
  assert.equal(result.kind, 'stored')
  assert.equal(result.message.listener, first.id)
  const second = inbox.listen(claude(12), child, 21)
  const another = { ...inside, callId: 'two' }
  assert.deepEqual(inbox.store(another, undefined), { kind: 'choose', listeners: [first, second] })
  assert.equal(inbox.store(another, parent.id).kind, 'stored')
  assert.equal(inbox.store({ ...call, callId: 'three' }, first.id).kind, 'refused')
})

test('no outside id is a path, and a vanished cwd has no destination', t => {
  const { root, inbox, call } = fixture(t)
  const listener = inbox.listen(claude(10), root, 20)
  assert.equal(inbox.store(call, '../outside' as Listener['id']).kind, 'refused')
  assert.equal(inbox.store({ ...call, cwd: join(root, 'gone') }, undefined).kind, 'refused')
  assert.deepEqual(inbox.unheard({ ...listener, id: '../outside' as Listener['id'] }), { kind: 'replaced' })
})

test('a later process with the same pid and a dead Claude both lose their records', t => {
  const { root, inbox, call, live } = fixture(t)
  const stale = inbox.listen({ pid: 10, startedAt: new Date(0) }, root, 20)
  const exited = inbox.listen(claude(11), root, 20)
  live.delete(11)
  assert.deepEqual(inbox.store(call, undefined), { kind: 'nobody' })
  for (const { id } of [stale, exited]) assert.equal(existsSync(join(root, 'claude-errands', 'inbox', id + '.json')), false)
})

test('a dead reader leaves messages, a replaced reader cannot acknowledge or close, and hearing one preserves later arrivals', t => {
  const { root, inbox, call, live, messages } = fixture(t)
  const first = inbox.listen(claude(10), root, 20)
  const stored = inbox.store(call, undefined)
  assert.equal(stored.kind, 'stored')
  live.delete(20)
  assert.deepEqual(inbox.store({ ...call, callId: 'two' }, undefined), { kind: 'nobody' })
  const next = inbox.listen(claude(10), root, 21)
  assert.deepEqual(inbox.unheard(first), { kind: 'replaced' })
  inbox.markHeard(first, 'd1')
  inbox.close(first)
  assert.deepEqual(messages(next), [stored.message])
  inbox.store({ ...call, callId: 'two' }, undefined)
  inbox.markHeard(next, 'd1')
  assert.deepEqual(messages(next).map(m => m.id), ['d2'])
  inbox.close(next)
  assert.equal(inbox.store({ ...call, callId: 'three' }, next.id).kind, 'refused')
  assert.deepEqual(messages(inbox.listen(claude(10), root, 21)).map(m => m.id), ['d2'])
})

test('concurrent calls get distinct ids and replay after a change of destination never delivers twice', async t => {
  const { root, inbox, call, messages } = fixture(t)
  const listener = inbox.listen(claude(10), root, 20)
  const script = `
    import { inboxFor } from './src/inbox.ts'
    const inbox = inboxFor(() => '10 S ${start}\\n20 S ${start}')
    inbox.store(JSON.parse(process.argv[1]), undefined)
  `
  await Promise.all(['one', 'two', 'one'].map(callId => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ ...call, callId })])))
  const heard = messages(listener)
  assert.deepEqual(heard.map(m => m.id), ['d1', 'd2'])
  assert.deepEqual(new Set(heard.map(m => m.callId)), new Set(['one', 'two']))
  inbox.listen(claude(11), root, 21)
  assert.deepEqual(inbox.store(call, undefined), { kind: 'stored', message: heard.find(m => m.callId === 'one') })
})
