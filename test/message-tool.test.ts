// ABOUTME: Tests the MCP server Codex runs for message_claude as a child process: the protocol it answers, the messages it stores
// ABOUTME: with the thread, turn and call each came from, and every reason it refuses one.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { inbox } from '../src/inbox.ts'
import type { TurnJob } from '../src/talk.ts'

const SERVER = join(import.meta.dirname, 'message-server.ts')
const ROOT = join(import.meta.dirname, '..')
const JOB = 'errand-12345678-abcd-4567-89ab-0123456789ab'

const stateWithJob = (t: TestContext, fields: object = {}): string => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-tool-')))
  t.after(() => rmSync(state, { recursive: true, force: true }))
  mkdirSync(join(state, 'claude-errands', 'jobs'), { recursive: true })
  writeFileSync(join(state, 'claude-errands', 'jobs', `${JOB}.json`), JSON.stringify({ id: JOB, transport: 'codex', target: 'thread-a', worktree: '/work', delivery: 'sent', outcome: null, ...fields }))
  return state
}

type Reply = { jsonrpc: string; id: number | null; result?: unknown; error?: unknown }

// Writes the lines to the server, closes its input, and returns its replies by id, once it has exited by itself: JSON-RPC
// lets a server answer in any order.
const serverReplies = (state: string, turns: Record<string, TurnJob | string>, lines: (object | string)[]): Reply[] => {
  const input = lines.map(line => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join('')
  const result = spawnSync(process.execPath, [SERVER, JSON.stringify(turns)], { input, env: { ...process.env, XDG_STATE_HOME: state, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  return result.stdout.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Reply).sort((a, b) => (a.id ?? -1) - (b.id ?? -1))
}

const version = (JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string }).version

test('the server answers initialize, ping and tools/list, answers no notification, and refuses any other request', t => {
  const replies = serverReplies(stateWithJob(t), {}, [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0.180.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 'resources/list' },
    'not JSON',
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'other_tool', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/list' },
  ])
  const tools = replies.find(reply => reply.id === 4)
  assert.deepEqual(replies.filter(reply => reply !== tools), [
    { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'the line is not JSON' } },
    { jsonrpc: '2.0', id: 0, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claude-errands', version } } },
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'this server has no method "resources/list"' } },
    { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'this server has no tool "other_tool"' } },
  ])
  const [tool, ...others] = (tools?.result as { tools: { name: string; inputSchema: unknown; annotations: unknown }[] }).tools
  assert.deepEqual(others.map(other => other.name), ['commit_changes'])
  assert.equal(tool?.name, 'message_claude')
  assert.partialDeepStrictEqual(tool?.inputSchema, { properties: { to: { type: 'string' } } })
  // For a destructive tool codex-cli 0.180.0 asked the person under on-request, and rejected the call under never.
  for (const annotations of [tool, ...others].map(each => each?.annotations)) assert.deepEqual(annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false })
})

const THREAD_META = { threadId: 'thread-a', callId: 'call-1', 'x-codex-turn-metadata': { turn_id: 'turn-1' } }
const toolCall = (id: number, args: unknown, meta: unknown = THREAD_META) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'message_claude', arguments: args, _meta: meta } })
const ofJob = (turnId: string): Record<string, TurnJob> => ({ [turnId]: { kind: 'job', jobId: JOB, turnId } })
// What each call's tool text says, parsed.
const toolResults = (replies: Reply[]): unknown[] => replies.map(reply => {
  const { content } = reply.result as { content: { type: string; text: string }[] }
  assert.deepEqual(content.map(({ type }) => type), ['text'])
  return JSON.parse(content[0]?.text ?? '') as unknown
})
const stored = (state: string, id: string) => JSON.parse(readFileSync(join(state, 'claude-errands', 'messages', JOB, `${id}.json`), 'utf8')) as Record<string, unknown>

test('a call stores its message for the job of its turn, and the same call run again gives the first message back', t => {
  const state = stateWithJob(t)
  // U+2028 is valid inside a JSON string and must not end the line.
  const text = 'load() returns null now.\u2028Which code should it be?'
  assert.deepEqual(toolResults(serverReplies(state, ofJob('turn-1'), [toolCall(1, { text, blocked: true })])), [{ kind: 'stored', jobId: JOB, messageId: 'm1' }])
  const { storedAt: _, ...record } = stored(state, 'm1')
  assert.deepEqual(record, { id: 'm1', jobId: JOB, threadId: 'thread-a', turnId: 'turn-1', callId: 'call-1', text, blocked: true, acknowledgedAt: null, answeredAt: null })
  assert.deepEqual(toolResults(serverReplies(state, ofJob('turn-1'), [toolCall(1, { text, blocked: true }), toolCall(2, { text: 'Another.' }, { ...THREAD_META, callId: 'call-2' })])), [
    { kind: 'stored', jobId: JOB, messageId: 'm1' }, { kind: 'stored', jobId: JOB, messageId: 'm2' },
  ])
  assert.equal(stored(state, 'm2').blocked, false)
})

const noTurn = (field: string): string => `the call does not say ${field}, so claude-errands cannot tell which job it belongs to`
for (const [scenario, args, meta, answer, reason] of [
  ['names no thread', { text: 'Hi.' }, { ...THREAD_META, threadId: undefined }, { kind: 'none' }, noTurn('which thread made it (_meta.threadId)')],
  ['names no turn', { text: 'Hi.' }, { ...THREAD_META, 'x-codex-turn-metadata': {} }, { kind: 'none' }, noTurn('which turn made it (_meta["x-codex-turn-metadata"].turn_id)')],
  ['has no call id', { text: 'Hi.' }, { ...THREAD_META, callId: undefined }, { kind: 'none' }, noTurn('which call it is (_meta.callId)')],
  ['has no text', { text: ' \n' }, THREAD_META, ofJob('turn-1')['turn-1'], 'text must be a string that is not empty'],
  ['has a blocked that is no boolean', { text: 'Hi.', blocked: 'yes' }, THREAD_META, ofJob('turn-1')['turn-1'], 'blocked must be true or false'],
  // An agent that misspells blocked must learn that its question does not count as one.
  ['has an argument the tool does not take', { text: 'Hi.', block: true }, THREAD_META, ofJob('turn-1')['turn-1'], 'the tool takes text, blocked and to, not "block"'],
  ['comes from a turn no job started', { text: 'Hi.' }, THREAD_META, { kind: 'none' }, 'No Claude Code with this plugin is open in the thread folder or above it.'],
  ['names a listener during a job', { text: 'Hi.', to: '10-42' }, THREAD_META, ofJob('turn-1')['turn-1'], 'A job message goes to its own Claude. Leave out to.'],
  ['names an invalid listener', { text: 'Hi.', to: '../outside' }, THREAD_META, { kind: 'none' }, 'to must be a listener id from choose'],
  ['has no readable thread folder', { text: 'Hi.' }, { ...THREAD_META, threadId: 'missing' }, { kind: 'none' }, 'Cannot find the thread folder: thread unavailable'],
  ['comes from a turn whose job is not certain', { text: 'Hi.' }, THREAD_META, { kind: 'ambiguous', reason: 'turn-0 is missing' }, 'claude-errands cannot tell which job this turn belongs to: turn-0 is missing'],
  ['comes from a turn that cannot be looked up', { text: 'Hi.' }, THREAD_META, 'no managed Codex daemon', 'claude-errands could not look up the job of this turn: no managed Codex daemon'],
] as const) {
  test(`a call that ${scenario} is refused with the reason and stores nothing`, t => {
    const state = stateWithJob(t)
    assert.deepEqual(toolResults(serverReplies(state, { 'turn-1': answer as TurnJob | string }, [toolCall(1, args, meta)])), [{ kind: 'refused', reason }])
    assert.equal(existsSync(join(state, 'claude-errands', 'messages')), false)
  })
}

for (const [scenario, fields] of [['went to another thread', { target: 'thread-b' }], ['is a pi job', { transport: 'pi', target: 'thread-a' }]] as const) {
  test(`a call from a turn that names a job that ${scenario} is refused and stores nothing`, t => {
    const state = stateWithJob(t, fields)
    assert.deepEqual(toolResults(serverReplies(state, ofJob('turn-1'), [toolCall(1, { text: 'Hi.' })])), [{ kind: 'refused', reason: `job ${JOB} did not go to this Codex thread` }])
    assert.equal(existsSync(join(state, 'claude-errands', 'messages')), false)
  })
}

test('a call for a job claude-errands holds no record of is refused, and one whose message cannot be written is unknown', t => {
  const state = stateWithJob(t)
  const missing = 'errand-00000000-0000-4000-8000-000000000000'
  assert.deepEqual(toolResults(serverReplies(state, { 'turn-1': { kind: 'job', jobId: missing, turnId: 'turn-1' } }, [toolCall(1, { text: 'Hi.' })])),
    [{ kind: 'refused', reason: `claude-errands could not look up the job of this turn: no job record ${missing} in ${join(state, 'claude-errands', 'jobs')}` }])
  writeFileSync(join(state, 'claude-errands', 'messages'), 'a file where the folder goes')
  assert.deepEqual(toolResults(serverReplies(state, ofJob('turn-1'), [toolCall(1, { text: 'Hi.' })])),
    [{ kind: 'unknown', reason: `the message may not be stored: ENOTDIR: not a directory, mkdir '${join(state, 'claude-errands', 'messages', JOB)}'` }])
})

test('commit_changes returns the same commit for a repeated call in one server', t => {
  const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'commit-tool-')))
  t.after(() => rmSync(worktree, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.com')
  git('commit', '-qm', 'initial', '--allow-empty')
  const parent = git('rev-parse', 'HEAD'), gitDir = join(worktree, '.git')
  const state = stateWithJob(t, { worktree, allowedPaths: ['note'], branch: 'main', commitGrant: { gitDir, commonDir: gitDir, branch: 'main' } })
  writeFileSync(join(worktree, 'note'), 'content')
  const params = { name: 'commit_changes', arguments: { message: 'Save note', paths: ['note'] }, _meta: THREAD_META }
  const replies = serverReplies(state, ofJob('turn-1'), [1, 2].map(id => ({ jsonrpc: '2.0', id, method: 'tools/call', params })))
  assert.equal(replies[0]?.error, undefined)
  const expected = { kind: 'committed', commit: git('rev-parse', 'HEAD'), parent, paths: ['note'] }
  assert.deepEqual(toolResults(replies), [expected, expected])
  assert.equal(git('rev-parse', 'HEAD^'), parent)
  assert.equal(git('show', 'HEAD:note'), 'content')
})

test('a personal turn reaches its listener, asks when tied and honors the choice, but grants no commit', t => {
  const state = stateWithJob(t)
  const prior = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = state
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prior
  })
  const startedAt = new Date('2026-12-16T09:20:22Z')
  const first = inbox.listen({ pid: 10, startedAt }, state, 20)
  const call = toolCall(1, { text: 'Read the parser.' })
  assert.deepEqual(toolResults(serverReplies(state, {}, [call, { ...call, id: 2 }])), [
    { kind: 'stored', messageId: 'd1' }, { kind: 'stored', messageId: 'd1' },
  ])
  const second = inbox.listen({ pid: 11, startedAt }, state, 20)
  const meta = { ...THREAD_META, callId: 'call-2' }
  const args = { text: 'Which branch?', blocked: true }
  assert.deepEqual(toolResults(serverReplies(state, {}, [toolCall(1, args, meta)])), [
    { kind: 'choose', listeners: [first, second].map(({ id, root, startedAt }) => ({ to: id, root, startedAt })) },
  ])
  const commit = { ...call, params: { name: 'commit_changes', arguments: { message: 'Save', paths: ['note'] }, _meta: meta } }
  assert.deepEqual(toolResults(serverReplies(state, {}, [commit, toolCall(2, { ...args, to: second.id }, meta)])), [
    { kind: 'refused', reason: 'No job started this turn.', paths: [], next: 'leave to Claude' },
    { kind: 'stored', messageId: 'd1' },
  ])
  for (const listener of [first, second]) {
    const result = inbox.unheard(listener)
    assert.equal(result.kind, 'messages')
    assert.equal(result.messages.length, 1)
    const [message] = result.messages
    assert.equal(message?.text, listener === first ? 'Read the parser.' : args.text)
    assert.equal(message?.blocked, listener === second)
    assert.equal(message?.cwd, state)
  }
})

test('a direct message storage failure is unknown', t => {
  const state = stateWithJob(t)
  writeFileSync(join(state, 'claude-errands', 'locks'), 'not a directory')
  const [result] = toolResults(serverReplies(state, {}, [toolCall(1, { text: 'Question' })]))
  assert.partialDeepStrictEqual(result, { kind: 'unknown' })
})
