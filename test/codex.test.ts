// ABOUTME: Tests how the Codex transport lists sessions against a real local socket server: a thread the daemon
// ABOUTME: refuses to read is listed as unreadable, a read that breaks fails the whole listing, and turns are never read.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { WebSocketServer } from '#ws'
import { codexTransport, listTargets, traceTurn, steerJob, talkTransport } from '../src/codex.ts'
import { captureTalkOutcome, withUnanswered } from '../src/outcome.ts'
import { beginTalkDelivery, settleTalk, loadTalk, pendingTalks, recordTalkSettings, saveTalk, type TalkJob } from '../src/job.ts'
import type { FakeState } from './fake-daemon.ts'
import { Daemon } from '../src/daemon.ts'

test('a personal turn has no job, but a missing turn or missing first message cannot establish that', async () => {
  const turns = [
    { id: 'typed', status: 'inProgress', error: null, items: [{ type: 'userMessage' }] },
    { id: 'empty', status: 'completed', error: null, items: [] },
  ]
  assert.deepEqual(await traceTurn('thread', 'typed', turns), { kind: 'none' })
  assert.deepEqual(await traceTurn('thread', 'absent', turns), { kind: 'ambiguous', reason: 'thread thread lacks turn absent' })
  assert.equal((await traceTurn('thread', 'empty', turns)).kind, 'ambiguous')
})

const writable = {
  sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: null,
} as const
const restricted = { ...writable, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }

const talkSession = async (t: TestContext, options: Partial<FakeState>) => {
  const root = mkdtempSync('/private/tmp/codex-daemon-')
  const home = join(root, 'home')
  const bin = join(home, 'packages', 'app-server-daemon')
  mkdirSync(bin, { recursive: true })
  const node = join(bin, 'node')
  symlinkSync(process.execPath, node)
  const priorHome = process.env.CODEX_HOME
  const priorState = process.env.XDG_STATE_HOME
  process.env.CODEX_HOME = home
  process.env.XDG_STATE_HOME = root
  const socket = join(root, 'sock')
  const file = join(root, 'thread.json')
  const set = (state: Partial<FakeState>) => writeFileSync(file, JSON.stringify({ cwd: root, status: { type: 'idle' }, turns: [], settings: writable, ...state }))
  set(options)
  const child = spawn(node, [join(import.meta.dirname, 'fake-daemon.ts'), '--managed-daemon', socket, file])
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit')
      child.kill()
      await done
    }
    if (priorHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = priorHome
    if (priorState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = priorState
    rmSync(root, { recursive: true, force: true })
  })
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) })
  const job: TalkJob = {
    kind: 'talk', purpose: { kind: 'proposal', repo: root }, id: 'errand-11111111-2222-3333-4444-555555555555',
    target: 'thread', transport: 'codex', sessionId: null, briefPath: '/task', briefCopy: '/copy', message: 'Propose a split.',
    delivery: 'sending', outcome: null, sentAt: new Date().toISOString(), settings: { kind: 'unchanged', reason: 'Before send.' },
  }
  saveTalk(job)
  const daemon = new Daemon(socket)
  return { job, daemon, set, settings: () => daemon.readSettings(job.target, job.id) }
}

test('a talk refuses a busy writable thread without queuing anything', async t => {
  const { job, daemon, settings } = await talkSession(t, { status: { type: 'active' } })
  await assert.rejects(talkTransport.sendTalk(job), { message: `thread thread refused talk ${job.id}: thread status is active` })
  assert.deepEqual(await daemon.queueList(job.target), [])
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
  assert.equal(loadTalk(job.id).delivery, 'refused')
})

test('a rejected queue add refuses the talk and restores the thread', async t => {
  const { job, settings } = await talkSession(t, { queueAddFails: 'rejected' })
  await assert.rejects(talkTransport.sendTalk(job), /refused talk .*queue add failed/)
  assert.equal(loadTalk(job.id).delivery, 'refused')
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
  assert.deepEqual(pendingTalks(), [])
})

test('a talk still parked at the start deadline is removed and refused', async t => {
  const { job, settings, daemon } = await talkSession(t, {})
  await assert.rejects(talkTransport.sendTalk(job), /removed talk .* from thread thread/)
  assert.deepEqual(await daemon.queueList(job.target), [])
  assert.equal(loadTalk(job.id).delivery, 'refused')
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
})

const abandoned = { kind: 'abandoned', error: null, finalMessage: null, changes: null, capturedAt: '2026-10-01T00:01:00.000Z' } as const

test('abandon can restore when neither the queue nor the turns hold the talk', async t => {
  const { job, settings } = await talkSession(t, { queueAddFails: 'lostReply', queueLost: true })
  await assert.rejects(talkTransport.sendTalk(job), /delivery of talk .* is unknown/)
  settleTalk(job.id, abandoned, 'unknown')
  await talkTransport.restoreTalk(job, 'abandon')
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
  assert.deepEqual(pendingTalks(), [])
})

test('a writable read-back refuses the talk before queuing it', async t => {
  const { job, daemon } = await talkSession(t, { ignoreUpdate: true, onAdd: 'start' })
  await assert.rejects(talkTransport.sendTalk(job), /read-only settings not confirmed/)
  assert.equal(loadTalk(job.id).delivery, 'refused')
  assert.deepEqual((await daemon.readThread(job.target)).turns, [])
})

test('abandon before delivery keeps the proof that no queue attempt began', async t => {
  const { job } = await talkSession(t, {})
  recordTalkSettings(job.id, {
    kind: 'narrowed', restoredAt: null, beforeQueue: true,
    prior: { ...writable, sandbox: { ...writable.sandbox, writableRoots: [] } },
    applied: { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  })
  settleTalk(job.id, abandoned, 'unknown')
  assert.equal(beginTalkDelivery(job.id), false)
  const { settings } = loadTalk(job.id)
  assert.ok(settings.kind === 'narrowed' && settings.restoredAt === null && settings.droppedAt === undefined && settings.beforeQueue)
})

test('a lost queue reply holds read-only across build sends until the talk starts, preserving user changes', async t => {
  const { job, set, settings } = await talkSession(t, { queueAddFails: 'lostReply', queueLost: true })
  await assert.rejects(talkTransport.sendTalk(job), { message: `delivery of talk ${job.id} is unknown; check it with: wait ${job.id}` })
  assert.equal(loadTalk(job.id).delivery, 'unknown')
  assert.deepEqual(await settings(), { kind: 'known', settings: restricted })
  await assert.rejects(codexTransport.send(job.target, 'build', 'Edit', {
    decide: { kind: 'unchanged', reason: 'No mode.' }, beforeWiden: () => assert.fail(), messageForSandbox: () => assert.fail(),
  }), { message: `thread thread refused job build because talk ${job.id} still holds the settings. Wait for it or abandon it.` })
  assert.deepEqual(await settings(), { kind: 'known', settings: restricted })
  set({ settings: { ...restricted, approvalsReviewer: 'auto_review' }, status: { type: 'active' },
    turns: [{ id: 'turn', status: 'inProgress', error: null, items: [{ type: 'userMessage', clientId: job.id }] }] })
  await talkTransport.restoreTalk(job, 'check')
  assert.deepEqual(await settings(), { kind: 'known', settings: { ...writable, approvalsReviewer: 'auto_review' } })
  assert.deepEqual(pendingTalks(), [])
})

test('a talk restores at its own start and deletes the parked copy if another prompt wins', async t => {
  const { job, daemon, set, settings } = await talkSession(t, { onAdd: 'otherTurn' })
  await assert.rejects(talkTransport.sendTalk(job), { message: `another turn started first; removed talk ${job.id} from thread thread` })
  assert.equal(loadTalk(job.id).delivery, 'refused')
  assert.deepEqual(await daemon.queueList(job.target), [])
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
  set({ onAdd: 'start' })
  const next = { ...job, id: 'errand-22222222-2222-3333-4444-555555555555' }
  saveTalk(next)
  const result = await talkTransport.sendTalk(next)
  assert.ok(result.kind === 'narrowed' && result.restoredAt !== null)
  assert.equal(loadTalk(next.id).delivery, 'sent')
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
})

test('a crash before the queue attempt leaves proof that restoring is safe', async t => {
  const { job, settings } = await talkSession(t, { settings: restricted })
  recordTalkSettings(job.id, {
    kind: 'narrowed', restoredAt: null, beforeQueue: true,
    prior: { sandbox: { ...writable.sandbox, writableRoots: [] }, approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: null },
    applied: { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  })
  await talkTransport.restoreTalk(job, 'check')
  assert.equal(loadTalk(job.id).delivery, 'refused')
  assert.deepEqual(await settings(), { kind: 'known', settings: writable })
  assert.deepEqual(pendingTalks(), [])
})

test('abandon deletes a parked talk and only a final failed restore drops its settings', async t => {
  const { job, daemon, set } = await talkSession(t, { queueAddFails: 'lostReply' })
  await assert.rejects(talkTransport.sendTalk(job), { message: `delivery of talk ${job.id} is unknown; check it with: wait ${job.id}` })
  set({ settings: restricted, updateFails: true })
  await assert.rejects(talkTransport.restoreTalk(job, 'abandon'), { name: 'Error', message: `thread thread talk ${job.id} still needs its settings restored because daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}` })
  assert.deepEqual(await daemon.queueList(job.target), [])
  assert.equal(pendingTalks().length, 1)
  const result = await talkTransport.restoreTalk(job, 'finalAttempt')
  assert.ok(result.kind === 'narrowed' && result.droppedAt !== undefined)
  assert.equal(result.dropReason, 'daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}')
  assert.deepEqual(pendingTalks(), [])
})

test('a check restores approvals and keeps the named profile the person selected during a talk', async t => {
  const { job, set, settings } = await talkSession(t, {
    settings: { ...writable, approvalsReviewer: 'auto_review' }, queueAddFails: 'lostReply',
  })
  await assert.rejects(talkTransport.sendTalk(job), /delivery of talk .* is unknown/)
  assert.deepEqual(await settings(), { kind: 'known', settings: { ...restricted, approvalsReviewer: 'auto_review' } })
  set({
    onAdd: 'start',
    settings: {
      ...restricted, approvalsReviewer: 'auto_review',
      sandbox: { ...writable.sandbox, writableRoots: ['/extra'] },
      activePermissionProfile: { id: ':workspace', extends: null },
    },
  })
  await talkTransport.restoreTalk(job, 'check')
  assert.deepEqual(await settings(), { kind: 'known', settings: {
    sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: ['/extra'], excludeTmpdirEnvVar: true, excludeSlashTmp: true },
    activePermissionProfile: { id: ':workspace', extends: null },
    approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
  } })
  const saved = loadTalk(job.id).settings
  assert.ok(saved.kind === 'narrowed' && typeof saved.restoredAt === 'string')
})

test('a profile restored without its added root stays pending on the next check', async t => {
  const { job, settings } = await talkSession(t, {
    onAdd: 'start',
    settings: {
      ...writable, sandbox: { ...writable.sandbox, writableRoots: ['/extra'] },
      activePermissionProfile: { id: ':workspace', extends: null },
    },
    workspaceProfileSandbox: { ...writable.sandbox, writableRoots: [] },
  })
  const first = await talkTransport.sendTalk(job)
  assert.ok(first.kind === 'narrowed' && first.restoredAt === null && first.pending?.includes('/extra'))
  assert.deepEqual(await settings(), { kind: 'known', settings: {
    ...writable, activePermissionProfile: { id: ':workspace', extends: null },
  } })
  await talkTransport.restoreTalk(job, 'check')
  const saved = loadTalk(job.id).settings
  assert.ok(saved.kind === 'narrowed' && saved.restoredAt === null && saved.pending?.includes('/extra'))
  assert.deepEqual(pendingTalks().map(talk => talk.id), [job.id])
})

test('a named workspace returns with its profile after the talk starts', async t => {
  const launch = { ...writable, activePermissionProfile: { id: ':workspace', extends: null } }
  const { job, settings } = await talkSession(t, { settings: launch, onAdd: 'start' })
  const result = await talkTransport.sendTalk(job)
  assert.ok(result.kind === 'narrowed' && result.restoredAt !== null)
  assert.deepEqual(await settings(), { kind: 'known', settings: launch })
})

test('a talk can be steered and a restart without continuation leaves a failed turn', async t => {
  const { job, set } = await talkSession(t, { onAdd: 'start' })
  await talkTransport.sendTalk(job)
  assert.deepEqual(await steerJob(loadTalk(job.id), { id: 'reply', text: 'Use the second option.' }), { kind: 'sent', turnId: 'active' })
  set({ turns: [{ id: 'active', status: 'interrupted', error: null, items: [{ type: 'userMessage', clientId: job.id }] }] })
  const interrupted = await codexTransport.poll(job.target, job.id)
  assert.ok(interrupted.kind === 'interrupted')
  const { capturedAt, ...outcome } = withUnanswered(captureTalkOutcome(interrupted.ended), ['m1'])
  assert.deepEqual(outcome, { kind: 'failed', finalMessage: null, error: 'turn status interrupted: null', changes: null })
})

type Answer = { result: unknown } | { error: unknown }

// Answers initialize, then the one call of each connection by method, thread id and whether turns were asked for.
const fakeDaemon = async (answer: (method: string, threadId: unknown, includeTurns: unknown) => Answer): Promise<{ daemon: Daemon, close: () => void }> => {
  const socket = join(realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-codex-'))), 'sock')
  const http = createServer()
  const server = new WebSocketServer({ server: http })
  server.on('connection', client => client.on('message', bytes => {
    const frame = JSON.parse(String(bytes))
    if (frame.id === 1) return client.send(JSON.stringify({ id: 1, result: {} }))
    if (frame.id === 2) client.send(JSON.stringify({ id: 2, ...answer(frame.method, frame.params?.threadId, frame.params?.includeTurns) }))
  }))
  await new Promise<void>(resolve => http.listen(socket, resolve))
  return { daemon: new Daemon(socket), close: () => { server.close(); http.close() } }
}

const thread = { name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', status: { type: 'idle', activeFlags: [] }, recencyAt: 1700000000, turns: [], ephemeral: false, threadSource: 'user' }

for (const [status, expected] of [
  [{ type: 'active', activeFlags: [] }, { status: 'working', turnStartedAt: '2023-11-14T22:13:20.000Z' }],
  [{ type: 'active', activeFlags: ['waitingOnApproval'] }, { status: 'needsApproval', turnStartedAt: '2023-11-14T22:13:20.000Z' }],
  [{ type: 'active', activeFlags: ['waitingOnUserInput'] }, { status: 'working', turnStartedAt: '2023-11-14T22:13:20.000Z' }],
  [{ type: 'systemError', activeFlags: ['waitingOnApproval'] }, { status: 'idle', turnStartedAt: null }],
] as const) {
  test(`a thread with status ${status.type} and flags ${JSON.stringify(status.activeFlags)} is ${expected.status}`, async () => {
    const fake = await fakeDaemon(method => method === 'thread/loaded/list'
      ? { result: { data: ['session'] } }
      : { result: { thread: { ...thread, status } } })
    try {
      assert.deepEqual(await listTargets(fake.daemon), [
        { agent: 'codex', id: 'session', readable: true, name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', ...expected },
      ])
    } finally {
      fake.close()
    }
  })
}

test('a thread the daemon refuses to read is listed as unreadable beside the readable ones', async () => {
  const fake = await fakeDaemon((method, threadId) => {
    if (method === 'thread/loaded/list') return { result: { data: ['readable', 'ephemeral'] } }
    if (threadId === 'readable') return { result: { thread } }
    return { error: { code: -32600, message: 'ephemeral thread cannot be read' } }
  })
  try {
    assert.deepEqual(await listTargets(fake.daemon), [
      { agent: 'codex', id: 'readable', readable: true, name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', status: 'idle', turnStartedAt: null },
      { agent: 'codex', id: 'ephemeral', readable: false, reason: 'daemon thread/read failed: {"code":-32600,"message":"ephemeral thread cannot be read"}' },
    ])
  } finally {
    fake.close()
  }
})

test('a thread read that breaks fails the listing instead of hiding the thread', async () => {
  const fake = await fakeDaemon((method, threadId) => {
    if (method === 'thread/loaded/list') return { result: { data: ['readable', 'broken'] } }
    if (threadId === 'readable') return { result: { thread } }
    return { result: { unexpected: true } }
  })
  try {
    await assert.rejects(listTargets(fake.daemon), { message: 'daemon thread/read for broken returned no thread with turns and status: {"unexpected":true}' })
  } finally {
    fake.close()
  }
})

test('a listing reads threads without their turns, so a turn it could not parse cannot fail it', async () => {
  const unparseableTurn = { id: 'turn-1', status: 'completed', error: null, items: [{ text: 'an item without a type' }] }
  const fake = await fakeDaemon((method, threadId, includeTurns) => {
    if (method === 'thread/loaded/list') return { result: { data: ['long'] } }
    return { result: { thread: { ...thread, turns: includeTurns === false ? [] : [unparseableTurn] } } }
  })
  try {
    assert.deepEqual(await listTargets(fake.daemon), [
      { agent: 'codex', id: 'long', readable: true, name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', status: 'idle', turnStartedAt: null },
    ])
  } finally {
    fake.close()
  }
})

test('an ephemeral helper thread is listed as unreadable even though a read without turns answers', async () => {
  const fake = await fakeDaemon((method, threadId) => {
    if (method === 'thread/loaded/list') return { result: { data: ['readable', 'title-helper'] } }
    if (threadId === 'readable') return { result: { thread } }
    return { result: { thread: { ...thread, name: null, preview: '', ephemeral: true } } }
  })
  try {
    assert.deepEqual(await listTargets(fake.daemon), [
      { agent: 'codex', id: 'readable', readable: true, name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', status: 'idle', turnStartedAt: null },
      { agent: 'codex', id: 'title-helper', readable: false, reason: 'ephemeral helper thread' },
    ])
  } finally {
    fake.close()
  }
})

test('a thread a Codex subagent runs in is listed as unreadable, not as a session', async () => {
  const fake = await fakeDaemon((method, threadId) => {
    if (method === 'thread/loaded/list') return { result: { data: ['readable', 'subagent'] } }
    if (threadId === 'readable') return { result: { thread } }
    return { result: { thread: { ...thread, name: null, threadSource: 'subagent' } } }
  })
  try {
    assert.deepEqual(await listTargets(fake.daemon), [
      { agent: 'codex', id: 'readable', readable: true, name: 'Build the parser', cwd: '/work/app', preview: 'Build the parser\nthen test it', status: 'idle', turnStartedAt: null },
      { agent: 'codex', id: 'subagent', readable: false, reason: 'Codex subagent thread' },
    ])
  } finally {
    fake.close()
  }
})
