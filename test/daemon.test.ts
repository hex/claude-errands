// ABOUTME: Tests the daemon client against a real local socket server that misbehaves, so a bad frame
// ABOUTME: rejects the call instead of crashing the process.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { WebSocketServer } from '#ws'
import { Daemon, NoDaemonError, discoverDaemon, runWithTimeout } from '../src/daemon.ts'

test('a program that exceeds its timeout rejects with the program and deadline', { timeout: 7000 }, async () => {
  await assert.rejects(runWithTimeout('/bin/sleep', ['5'], 100), { message: '/bin/sleep did not finish within 100 ms' })
})

test('a program that finishes before its timeout returns stdout', { timeout: 7000 }, async () => {
  const { stdout } = await runWithTimeout('/bin/echo', ['ok'], 5000)
  assert.equal(stdout, 'ok\n')
})

test('a program that writes more than a mebibyte returns all of it', { timeout: 7000 }, async () => {
  const { stdout } = await runWithTimeout('/usr/bin/head', ['-c', '2000000', '/dev/zero'], 5000)
  assert.equal(stdout.length, 2_000_000)
})

test('a program that writes past the output limit rejects with the program and limit', { timeout: 15000 }, async () => {
  await assert.rejects(runWithTimeout('/usr/bin/head', ['-c', String(65 * 1024 * 1024), '/dev/zero'], 10000), { message: '/usr/bin/head wrote more than 67108864 bytes to stdout' })
})

test('a frame that is not JSON rejects the call with the method name', async () => {
  const socket = join(realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-daemon-'))), 'sock')
  const http = createServer()
  const server = new WebSocketServer({ server: http })
  server.on('connection', client => client.send('this is not json'))
  await new Promise<void>(resolve => http.listen(socket, resolve))
  try {
    await assert.rejects(new Daemon(socket).queueList('thread-a'), { message: /^daemon thread\/queue\/list sent a frame that is not JSON: this is not json/ })
  } finally {
    server.close()
    http.close()
  }
})

// A daemon that answers initialize, then thread/read the way codex-cli 0.162.1 does for a thread that has
// never run a turn: includeTurns:true is refused with -32601, includeTurns:false answers with no turns.
const freshThreadDaemon = async (reads: unknown[], fields: Record<string, unknown> = {}): Promise<{ socket: string, close: () => void }> => {
  const socket = join(realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-daemon-'))), 'sock')
  const http = createServer()
  const server = new WebSocketServer({ server: http })
  server.on('connection', client => client.on('message', bytes => {
    const frame = JSON.parse(String(bytes))
    if (frame.id === 1) return client.send(JSON.stringify({ id: 1, result: {} }))
    if (frame.id !== 2) return
    reads.push(frame.params)
    if (frame.params.includeTurns) return client.send(JSON.stringify({ id: 2, error: { code: -32601, message: 'list_turns is not supported yet' } }))
    client.send(JSON.stringify({ id: 2, result: { thread: { name: null, cwd: '/work', preview: '', status: { type: 'idle' }, turns: [], ...fields } } }))
  }))
  await new Promise<void>(resolve => http.listen(socket, resolve))
  return { socket, close: () => { server.close(); http.close() } }
}

test('a thread that has never run a turn reads as one with no turns', async () => {
  const reads: unknown[] = []
  const daemon = await freshThreadDaemon(reads)
  try {
    const thread = await new Daemon(daemon.socket).readThread('fresh')
    assert.deepEqual({ cwd: thread.cwd, turns: thread.turns }, { cwd: '/work', turns: [] })
    assert.deepEqual(reads, [{ threadId: 'fresh', includeTurns: true }, { threadId: 'fresh', includeTurns: false }])
  } finally {
    daemon.close()
  }
})

test('a thread summary carries recencyAt in Unix seconds without reading turns', async () => {
  const reads: unknown[] = []
  const daemon = await freshThreadDaemon(reads, { ephemeral: false, threadSource: 'user', recencyAt: 1700000000 })
  try {
    const thread = await new Daemon(daemon.socket).readThreadSummary('fresh')
    assert.equal(thread.recencyAt, 1700000000)
    assert.deepEqual(reads, [{ threadId: 'fresh', includeTurns: false }])
  } finally {
    daemon.close()
  }
})

for (const recencyAt of [undefined, 'recent', null, 1e20]) {
  test(`a thread summary rejects recencyAt ${JSON.stringify(recencyAt)}`, async () => {
    const daemon = await freshThreadDaemon([], { ephemeral: false, threadSource: 'user', recencyAt })
    try {
      await assert.rejects(new Daemon(daemon.socket).readThreadSummary('fresh'), {
        message: `daemon thread/read for fresh returned invalid recencyAt: ${JSON.stringify(recencyAt)}`,
      })
    } finally {
      daemon.close()
    }
  })
}

test('a Codex home with no managed daemon running is told apart from any other discovery failure', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-home-')))
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  try {
    await assert.rejects(discoverDaemon(), (error: unknown) => {
      assert.ok(error instanceof NoDaemonError)
      assert.equal(error.message, `no managed Codex daemon runs under ${home}/packages/app-server-daemon/`)
      return true
    })
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
})

const withReplies = async (replies: unknown[], run: (daemon: Daemon) => Promise<void>): Promise<unknown[]> => {
  const socket = join(realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-daemon-'))), 'sock')
  const http = createServer()
  const server = new WebSocketServer({ server: http })
  const frames: unknown[] = []
  server.on('connection', client => client.on('message', bytes => {
    const frame = JSON.parse(String(bytes))
    if (frame.method === 'initialize') return client.send(JSON.stringify({ id: 1, result: {} }))
    if (frame.method === 'initialized') return
    frames.push(frame)
    if (frame.method) for (const reply of replies) client.send(JSON.stringify(reply))
  }))
  await new Promise<void>(resolve => http.listen(socket, resolve))
  try {
    await run(new Daemon(socket))
    return frames
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    http.close()
  }
}

test('a server approval request with the call id gets no answer and cannot replace the reply', async () => {
  const frames = await withReplies([
    { id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-a' } },
    { id: 2, result: { data: ['queued'] } },
  ], async daemon => {
    assert.deepEqual(await daemon.queueList('thread-a'), ['queued'])
  })
  assert.deepEqual(frames, [{ id: 2, method: 'thread/queue/list', params: { threadId: 'thread-a' } }])
})

const settings = {
  approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
  sandbox: { type: 'workspaceWrite', writableRoots: ['/work'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: true },
} as const
const current = { ...settings, activePermissionProfile: { id: 'profile', extends: null } }

test('a settings read asks for no turns and retains every policy field', async () => {
  const calls = await withReplies([{ id: 2, result: { ...current, thread: {} } }], async daemon => {
    assert.deepEqual(await daemon.readSettings('t', 'j'), { kind: 'known', settings: current })
  })
  assert.deepEqual(calls, [{ id: 2, method: 'thread/resume', params: { threadId: 't', excludeTurns: true } }])
})

test('updates replace the sandbox and a resume restores only approvals', async () => {
  const prior = { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } } as const
  const calls = await withReplies([{ id: 2, result: {} }], async daemon => {
    await daemon.updateSettings('t', prior)
  })
  const resumed = await withReplies([{ id: 2, result: { ...prior, activePermissionProfile: null } }], async daemon => {
    await daemon.resumeWithApprovals('t', 'j', prior)
  })
  assert.deepEqual([...calls, ...resumed], [
    { id: 2, method: 'thread/settings/update', params: { threadId: 't', sandboxPolicy: prior.sandbox, approvalPolicy: 'untrusted', approvalsReviewer: 'user' } },
    { id: 2, method: 'thread/resume', params: { threadId: 't', excludeTurns: true, approvalPolicy: 'untrusted', approvalsReviewer: 'user' } },
  ])
})

const granular = { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: false, mcp_elicitations: true }
for (const sandbox of [{ type: 'externalSandbox', networkAccess: 'enabled' }, { type: 'dangerFullAccess' }, { type: 'readOnly', networkAccess: false }]) {
  test(`settings preserve ${sandbox.type} and granular approvals`, async () => {
    const result = { ...settings, sandbox, approvalPolicy: { granular }, activePermissionProfile: null }
    await withReplies([{ id: 2, result }], async daemon => {
      assert.deepEqual(await daemon.readSettings('t', 'j'), { kind: 'known', settings: result })
    })
  })
}

for (const [fields, reason] of [
  [{ sandbox: { type: 'locked' } }, 'sandbox.type "locked"'],
  [{ sandbox: { ...settings.sandbox, extra: true } }, 'sandbox key "extra"'],
  [{ approvalPolicy: 'custom' }, 'approvalPolicy "custom"'],
  [{ approvalPolicy: { granular: { ...granular, more: true } } }, 'approvalPolicy.granular key "more"'],
  [{ approvalsReviewer: 'bot' }, 'approvalsReviewer "bot"'],
  [{ activePermissionProfile: { ...current.activePermissionProfile, rule: false } }, 'activePermissionProfile key "rule"'],
] as const) {
  test(`settings leave unrecognised ${reason} alone`, async () => {
    await withReplies([{ id: 2, result: { ...current, ...fields } }], async daemon => {
      assert.deepEqual(await daemon.readSettings('t', 'j'), { kind: 'unrecognised', reason: `unrecognised ${reason}` })
    })
  })
}
for (const [fields, reason] of [
  [{ sandbox: { type: 'readOnly' } }, 'sandbox.networkAccess undefined'],
  [{ sandbox: { ...settings.sandbox, writableRoots: [42] } }, 'sandbox.writableRoots [42]'],
  [{ approvalPolicy: { granular: { ...granular, rules: 1 } } }, 'approvalPolicy.granular.rules 1'],
  [{ approvalsReviewer: null }, 'approvalsReviewer null'],
  [{ activePermissionProfile: undefined }, 'activePermissionProfile undefined'],
] as const) {
  test(`settings reject malformed ${reason}`, async () => {
    await withReplies([{ id: 2, result: { ...current, ...fields } }], async daemon => {
      await assert.rejects(daemon.readSettings('t', 'j'), { message: `thread t job j received invalid ${reason}` })
    })
  })
}

for (const result of [null, [], false, { extra: true }]) {
  test(`settings update rejects result ${JSON.stringify(result)}`, async () => {
    await withReplies([{ id: 2, result }], async daemon => {
      await assert.rejects(daemon.updateSettings('t', { ...settings, sandbox: { type: 'dangerFullAccess' } }), {
        constructor: Error, message: `thread t received invalid thread/settings/update result ${JSON.stringify(result)}`,
      })
    })
  })
}

for (const error of [{ code: 1.5, message: 'x' }, { code: 1, message: false }, 'x'.repeat(250)]) {
  test(`a malformed error is inconclusive for ${JSON.stringify(error).slice(0, 40)}`, async () => {
    const reply = { id: 2, error }
    await withReplies([reply], async daemon => {
      await assert.rejects(daemon.queueList('t'), {
        constructor: Error, message: `daemon thread/queue/list sent an invalid reply ${JSON.stringify(reply).slice(0, 200)}`,
      })
    })
  })
}

test('a second initialize reply after the request is sent is inconclusive, never a refusal', async () => {
  const late = { id: 1, error: { code: -32600, message: 'late' } }
  await withReplies([late, { id: 2, result: {} }], async daemon => {
    await assert.rejects(daemon.updateSettings('t', { ...settings, sandbox: { type: 'dangerFullAccess' } }), {
      constructor: Error, message: `daemon thread/settings/update sent an invalid reply ${JSON.stringify(late)}`,
    })
  })
})
