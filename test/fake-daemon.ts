// ABOUTME: A stand-in for Codex's managed daemon, run as its own process so discoverDaemon finds it by command line and socket.
// ABOUTME: Answers the calls send and wait make; each thread read takes its status, cwd and turns from a JSON file the test rewrites.
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { WebSocketServer } from '#ws'
import type { RawTurn } from '../src/daemon.ts'

// queueAddFails: the call answers an error, with the job left out of the queue ('rejected') or put in it ('accepted', the response was lost).
// queueLost: the queue no longer holds what was added.
// after: the state that holds once thread/read has answered `reads` times since the test last wrote the file.
export type FakeState = {
  cwd: string; status: { type: string; activeFlags?: string[] }; turns: RawTurn[]
  hold?: string[]
  readFails?: boolean
  loseUpdateReply?: boolean
  updateReply?: { index: number; frame: unknown }
  settings?: unknown; updateFails?: boolean; resumeMissing?: boolean; requestId?: 1 | 2
  queueAddFails?: 'rejected' | 'accepted'; queueLost?: boolean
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
  state()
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
  return current.after !== undefined && reads > current.after.reads ? current.after.state : current
}

const answer = (method: string, params: Record<string, unknown>): unknown => {
  switch (method) {
    case 'thread/resume':
      if ('approvalPolicy' in params && state().settings === undefined) {
        return { ...params, sandbox: { type: 'readOnly', networkAccess: false }, activePermissionProfile: null }
      }
      return updated ?? state().settings
    case 'thread/settings/update':
      applyUpdate(params)
      return {}
    case 'thread/read': {
      state()
      reads += 1
      const { cwd, status, turns } = state()
      return { thread: { name: null, cwd, preview: '', status, turns } }
    }
    case 'thread/queue/add': {
      const entry = { id: `submission-${queue.length}`, input: params.input, clientUserMessageId: String(params.clientUserMessageId) }
      queue.push(entry)
      return { queuedSubmission: entry }
    }
    case 'thread/loaded/list':
      return { data: [] }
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
  const fails = frame.method === 'thread/queue/add' ? state().queueAddFails : undefined
  if (fails === 'accepted') answer(frame.method, frame.params)
  if (fails !== undefined) return client.send(JSON.stringify({ id: 2, error: { code: -32000, message: 'queue add failed' } }))
  client.send(JSON.stringify({ id: 2, result: answer(frame.method, frame.params) }))
}))
http.listen(socket, () => console.log('ready'))
