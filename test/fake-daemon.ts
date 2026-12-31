// ABOUTME: A stand-in for Codex's managed daemon, run as its own process so discoverDaemon finds it by command line and socket.
// ABOUTME: Answers the calls send and wait make; each thread read takes its status, cwd and turns from a JSON file the test rewrites.
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { WebSocketServer } from '#ws'
import type { SandboxPolicy } from '../src/access.ts'
import type { RawTurn } from '../src/daemon.ts'

// queueAddFails: the call answers an error, with the job left out of the queue ('rejected') or put in it ('accepted'). 'lostReply' disconnects after admission.
// queueLost: the queue no longer holds what was added.
// after: the state that holds once thread/read has answered `reads` times since the test last wrote the file.
// loaded: the threads the daemon lists as open, each read as this one thread; none without it.
export type FakeState = {
  loaded?: string[]
  cwd: string; status: { type: string; activeFlags?: string[] }; turns: RawTurn[]
  hold?: string[]
  longHistory?: boolean
  steerReply?: 'disconnect' | { code: number; message: string }
  readFails?: boolean
  workspaceProfileSandbox?: SandboxPolicy
  ignoreUpdate?: boolean
  loseUpdateReply?: boolean
  updateReply?: { index: number; frame: unknown }
  settings?: unknown; updateFails?: boolean; resumeMissing?: boolean; requestId?: 1 | 2
  queueAddFails?: 'rejected' | 'accepted' | 'lostReply'; queueLost?: boolean
  queueDeleteFails?: boolean
  onAdd?: 'start' | 'otherTurn'
  after?: { reads: number; state: FakeState }
}
type Queued = { id: string; input: unknown; clientUserMessageId: string }

const [socket, stateFile] = process.argv.slice(3)
if (socket === undefined || stateFile === undefined) throw new Error('usage: fake-daemon.ts --managed-daemon <socket> <state file>')

const queue: Queued[] = []
let written = ''
let reads = 0
let updates = 0
// The settings the last thread/settings/update set, as the thread holds them until the test next writes the state file.
let updated: unknown
const applyUpdate = (params: Record<string, unknown>): void => {
  const { settings: launch, workspaceProfileSandbox } = state()
  if (!('permissions' in params) && !('sandboxPolicy' in params)) {
    const current = updated ?? launch
    if (typeof current === 'object' && current !== null) {
      updated = { ...current, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer }
    }
    return
  }
  if (params.permissions === ':workspace' && typeof launch === 'object' && launch !== null && 'sandbox' in launch) {
    updated = { sandbox: workspaceProfileSandbox ?? launch.sandbox, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
      activePermissionProfile: { id: ':workspace', extends: null } }
    return
  }
  updated = { sandbox: params.sandboxPolicy, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, activePermissionProfile: null }
}

const state = (): FakeState => {
  const text = readFileSync(stateFile, 'utf8')
  if (text !== written) {
    written = text
    reads = 0
    updated = undefined
  }
  const current = JSON.parse(text) as FakeState
  const entry = queue[0]
  if (current.onAdd && entry) {
    current.status = { type: 'active' }
    current.turns = [{ id: 'active', status: 'inProgress', error: null, items: [
      { type: 'userMessage', clientId: current.onAdd === 'start' ? entry.clientUserMessageId : 'person' },
    ] }]
  }
  return current.after !== undefined && reads > current.after.reads ? current.after.state : current
}

const oldTurn = () => ({ id: 'old', startedAt: 1, status: 'completed', error: null, items: [{ type: 'agentMessage', text: 'x'.repeat(100 * 1024 * 1024) }] })

const answer = (method: string, params: Record<string, unknown>): unknown => {
  switch (method) {
    case 'thread/resume':
      if ('approvalPolicy' in params && state().settings === undefined) {
        return { ...params, sandbox: { type: 'readOnly', networkAccess: false }, activePermissionProfile: null }
      }
      return updated ?? state().settings
    case 'thread/settings/update':
      if (!state().ignoreUpdate) applyUpdate(params)
      return {}
    case 'thread/read': {
      state()
      reads += 1
      const { cwd, status, turns, longHistory } = state()
      if (params.includeTurns && longHistory) {
        turns.unshift(oldTurn())
      }
      return { thread: { name: null, cwd, preview: '', status, turns: params.includeTurns ? turns : [], ephemeral: false, threadSource: 'user', recencyAt: 1_700_000_000 } }
    }
    case 'thread/turns/list': {
      const { turns, longHistory } = state()
      const offset = Number(params.cursor)
      const end = offset + Number(params.limit)
      const data = turns.reverse().slice(offset, end).map(turn => ({ startedAt: Math.floor(Date.now() / 1000), ...turn }))
      if (longHistory && end > turns.length) {
        data.push(oldTurn())
      }
      const total = turns.length + (longHistory ? 1 : 0)
      return { data, nextCursor: end < total ? String(end) : null }
    }
    case 'thread/queue/add': {
      const entry = { id: `submission-${queue.length}`, input: params.input, clientUserMessageId: String(params.clientUserMessageId) }
      queue.push(entry)
      return { queuedSubmission: entry }
    }
    case 'thread/queue/delete': {
      const index = queue.findIndex(entry => entry.id === params.queuedSubmissionId)
      const entry = queue[index]
      if (!entry || state().turns.some(turn => turn.items.some(item => item.clientId === entry.clientUserMessageId))) return { deleted: false }
      queue.splice(index, 1)
      return { deleted: true }
    }
    case 'thread/loaded/list':
      return { data: state().loaded ?? [] }
    case 'thread/queue/list': {
      if (state().queueLost === true) return { data: [] }
      // A job leaves the queue when its turn starts.
      const started = new Set(state().turns.flatMap(turn => turn.items.map(item => item.clientId)))
      return { data: queue.filter(entry => !started.has(entry.clientUserMessageId)) }
    }
    default:
      throw new Error(`fake daemon has no method ${method}`)
  }
}

// The calls held on each method, oldest first; each message from the test releases the oldest.
const held = new Map<string, (() => void)[]>()
process.on('message', (method: string) => {
  held.get(method)?.shift()?.()
})

const http = createServer()
new WebSocketServer({ server: http }).on('connection', client => client.on('message', async bytes => {
  const frame = JSON.parse(String(bytes)) as { id?: number; method: string; params: Record<string, unknown> }
  const current = state()
  if (current.requestId === frame.id && frame.id !== undefined) {
    client.send(JSON.stringify({ id: frame.id, method: 'item/commandExecution/requestApproval', params: {} }))
  }
  if (frame.id === 1) return client.send(JSON.stringify({ id: 1, result: {} }))
  if (frame.id !== 2) return
  const call = { method: frame.method, params: frame.params }
  appendFileSync(`${stateFile}.calls`, JSON.stringify(call) + '\n')
  if (frame.method === 'turn/steer') {
    if (current.steerReply === 'disconnect') return client.close()
    if (current.steerReply) return client.send(JSON.stringify({ id: 2, error: current.steerReply }))
    const active = current.turns.find(turn => turn.status === 'inProgress')
    return client.send(JSON.stringify({ id: 2, result: { turnId: active?.id } }))
  }
  if (frame.method === 'thread/read' && current.readFails) {
    return client.send(JSON.stringify({ id: 2, error: { code: -32600, message: 'thread unavailable' } }))
  }
  if (frame.method === 'thread/resume' && current.resumeMissing) {
    return client.send(JSON.stringify({ id: 2, error: { code: -32601, message: 'method not found' } }))
  }
  if (frame.method === 'thread/settings/update') {
    const dir = join(stateFile, '..', 'claude-errands', 'jobs')
    const snapshots = readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')).settings)
    appendFileSync(`${stateFile}.snapshots`, JSON.stringify(snapshots) + '\n')
    updates += 1
    // A reply that goes wrong leaves the update applied, as a lost reply can.
    if (current.updateReply?.index === updates) {
      applyUpdate(frame.params)
      return client.send(JSON.stringify(current.updateReply.frame))
    }
    if (current.loseUpdateReply && updates === 1) {
      applyUpdate(frame.params)
      return client.send('lost reply')
    }
    if (current.status.type === 'notLoaded' || current.updateFails) {
      const message = current.updateFails ? 'update refused' : `thread not found: ${frame.params.threadId}`
      return client.send(JSON.stringify({ id: 2, error: { code: -32600, message } }))
    }
  }
  if (current.hold?.includes(frame.method)) {
    await new Promise<void>(resolve => {
      held.set(frame.method, [...held.get(frame.method) ?? [], resolve])
      process.send?.(frame.method)
    })
  }
  if (frame.method === 'thread/queue/delete' && state().queueDeleteFails) {
    return client.send(JSON.stringify({ id: 2, error: { code: -32000, message: 'queue delete failed' } }))
  }
  const fails = frame.method === 'thread/queue/add' ? state().queueAddFails : undefined
  if (fails === 'accepted' || fails === 'lostReply') answer(frame.method, frame.params)
  if (fails === 'lostReply') return client.close()
  if (fails !== undefined) return client.send(JSON.stringify({ id: 2, error: { code: -32000, message: 'queue add failed' } }))
  client.send(JSON.stringify({ id: 2, result: answer(frame.method, frame.params) }))
}))
http.listen(socket, () => console.log('ready'))
