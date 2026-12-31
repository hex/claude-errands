// ABOUTME: Routes messages from personal Codex turns to Claude processes by project folder.
// ABOUTME: Each Claude keeps its messages across reader restarts, including receipts for repeated calls.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { stateDir, withJobLock, writeAtomically } from './job.ts'
import type { DirectMessage, Inbox, Listener, ListenerId, ListenerReader } from './talk.ts'

type RecordFile = { listener: Listener; messages: DirectMessage[]; closed: boolean }
const folder = () => join(stateDir(), 'inbox')
export const isListenerId = (id: string): id is ListenerId => /^[1-9]\d*-\d+$/.test(id)
export const inboxPath = (id: ListenerId): string => {
  if (!isListenerId(id)) throw new Error('Invalid listener id')
  return join(folder(), id + '.json')
}
const read = (id: ListenerId): RecordFile => JSON.parse(readFileSync(inboxPath(id), 'utf8'))
const save = (record: RecordFile) => writeAtomically(inboxPath(record.listener.id), JSON.stringify(record) + '\n')

// Selection and replay detection span listeners, so every reader and sender shares one record lock.
const locked = <T>(run: () => T) => withJobLock('inbox', run)
const current = ({ id, readerPid }: ListenerReader) => {
  if (!isListenerId(id) || !existsSync(inboxPath(id))) return
  const record = read(id)
  if (!record.closed && record.listener.readerPid === readerPid) return record
}

const processes = (listing: string) => {
  const starts = new Map<number, string>()
  for (const line of listing.trim().split('\n')) {
    const [, pid, state, time] = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line) ?? []
    if (!pid || !state || !time) throw new Error(`Invalid process listing: ${line}`)
    if (!state.startsWith('Z')) starts.set(Number(pid), new Date(time + ' UTC').toISOString())
  }
  return starts
}

export const inboxFor = (listing: () => string): Inbox => ({
  listen: ({ pid, startedAt }, root, readerPid) => locked(() => {
    const second = Math.floor(startedAt.getTime() / 1000)
    const listener: Listener = { id: `${pid}-${second}`, claudePid: pid, startedAt: new Date(second * 1000).toISOString(), root: realpathSync(root), readerPid }
    mkdirSync(folder(), { recursive: true, mode: 0o700 })
    const messages = existsSync(inboxPath(listener.id)) ? read(listener.id).messages : []
    save({ listener, messages, closed: false })
    return listener
  }),
  close: listener => locked(() => {
    const record = current(listener)
    if (record) save({ ...record, closed: true })
  }),
  unheard: listener => locked(() => {
    const record = current(listener)
    return record ? { kind: 'messages', messages: record.messages.filter(m => !m.heardAt) } : { kind: 'replaced' }
  }),
  markHeard: (listener, id) => locked(() => {
    const record = current(listener)
    const message = record?.messages.find(m => m.id === id)
    if (record && message && !message.heardAt) {
      message.heardAt = new Date().toISOString()
      save(record)
    }
  }),
  store: (call, to) => locked(() => {
    if (!isAbsolute(call.cwd) || !statSync(call.cwd, { throwIfNoEntry: false })?.isDirectory()) return { kind: 'refused', reason: 'The thread folder no longer exists.' }
    const cwd = realpathSync(call.cwd)
    const files = existsSync(folder()) ? readdirSync(folder()).sort() : []
    const starts = files.length ? processes(listing()) : new Map<number, string>()
    const candidates: RecordFile[] = []
    let prior: DirectMessage | undefined
    for (const file of files) {
      const id = file.slice(0, -5)
      if (!file.endsWith('.json') || !isListenerId(id)) continue
      const record = read(id)
      const { listener } = record
      if (starts.get(listener.claudePid) !== listener.startedAt) {
        rmSync(inboxPath(id))
        continue
      }
      prior ??= record.messages.find(m => m.threadId === call.threadId && m.turnId === call.turnId && m.callId === call.callId)
      if (record.closed || !starts.has(listener.readerPid) || (to !== undefined && id !== to)) continue
      if (cwd === listener.root || cwd.startsWith(join(listener.root, sep))) candidates.push(record)
    }
    if (prior) return { kind: 'stored', message: prior }
    const [record] = candidates.sort((a, b) => b.listener.root.length - a.listener.root.length)
    if (!record) return to === undefined ? { kind: 'nobody' } : { kind: 'refused', reason: 'That Claude is not open in the thread folder or above it.' }
    const listeners = candidates.map(r => r.listener).filter(l => l.root === record.listener.root)
    if (listeners.length > 1) return { kind: 'choose', listeners }
    const message: DirectMessage = {
      ...call, listener: record.listener.id, id: `d${record.messages.length + 1}`, storedAt: new Date().toISOString(), heardAt: null,
    }
    record.messages.push(message)
    save(record)
    return { kind: 'stored', message }
  }),
})

export const inbox = inboxFor(() => execFileSync('/bin/ps', ['-axo', 'pid=,state=,lstart='], {
  encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
}))
