// ABOUTME: Finds the managed Codex daemon of the current Codex home and speaks its WebSocket JSON-RPC:
// ABOUTME: queue a prompt into a thread, list the queue, read the turns, list loaded threads.
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { ApprovalPolicy, JobSettings, SandboxPolicy, ThreadSettings } from './access.ts'
import WebSocket from '#ws'

const run = promisify(execFile)
const CALL_TIMEOUT_MS = 15_000
// The process list ps prints can pass Node's 1 MiB default when many processes carry long argument lists.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

export const runWithTimeout = async (program: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> => {
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    return await run(program, args, { signal, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES })
  } catch (error) {
    if (signal.aborted) throw new Error(`${program} did not finish within ${timeoutMs} ms`, { cause: error })
    if (error instanceof RangeError && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(`${program} wrote more than ${MAX_OUTPUT_BYTES} bytes to stdout`, { cause: error })
    }
    throw error
  }
}

export type RawItem = { type: string; clientId?: string | null; text?: string; phase?: string }
// rootTurnId: the turn this one continues; a turn that continues none names itself.
export type RawTurn = { id: string; rootTurnId?: string; status: string; error: unknown; items: RawItem[] }
export type RawThread = { id: string; name: string | null; cwd: string; preview: string; status: { type: string; activeFlags: string[] }; turns: RawTurn[] }
// ephemeral: a short-lived helper Codex starts during a turn (it names the thread), not a session a person works in.
// threadSource: who opened the thread; 'user' for a person's session, 'subagent' for one a Codex session spawned.
export type ThreadSummary = Omit<RawThread, 'turns'> & { ephemeral: boolean; threadSource: string; recencyAt: number }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const codexHome = (): string => realpathSync(process.env.CODEX_HOME ?? `${homedir()}/.codex`)

const managedDaemonPids = (processes: string, prefix: string): number[] => {
  const pids: number[] = []
  for (const line of processes.split('\n')) {
    const match = /^(\d+) (.*)$/.exec(line.trim())
    if (match === null) continue
    const [, pid, command] = match
    if (pid === undefined || command === undefined) throw new Error(`ps line has no pid and command: ${JSON.stringify(line)}`)
    if (command.startsWith(prefix) && command.includes(' --managed-daemon')) pids.push(Number(pid))
  }
  return pids
}

// No Codex session is open: an observed state, which callers that only look around may report as "none".
export class NoDaemonError extends Error {}

export const discoverDaemon = async (): Promise<{ pid: number; socket: string }> => {
  const prefix = `${codexHome()}/packages/app-server-daemon/`
  const { stdout: processes } = await runWithTimeout('/bin/ps', ['-axo', 'pid=,command='], 5000)
  const pids = managedDaemonPids(processes, prefix)
  if (pids.length === 0) throw new NoDaemonError(`no managed Codex daemon runs under ${prefix}`)
  const [pid] = pids
  if (pids.length !== 1 || pid === undefined) throw new Error(`expected one managed daemon under ${prefix}, found pids ${JSON.stringify(pids)}`)
  const { stdout } = await runWithTimeout('/usr/sbin/lsof', ['-a', '-p', String(pid), '-U', '-Fn'], 5000)
  const sockets = [...new Set(stdout.split('\n').filter(line => line.startsWith('n/private/tmp/codex-daemon-')).map(line => line.slice(1)))]
  const [socket] = sockets
  if (sockets.length !== 1 || socket === undefined) throw new Error(`expected one codex-daemon socket held by process ${pid}, found ${JSON.stringify(sockets)}`)
  return { pid, socket }
}

const parseItem = (raw: unknown, threadId: string): RawItem => {
  if (!isRecord(raw) || typeof raw.type !== 'string') throw new Error(`thread ${threadId} has an item without a type: ${JSON.stringify(raw)}`)
  if (raw.type === 'agentMessage' && typeof raw.text !== 'string') throw new Error(`thread ${threadId} has an agentMessage without text: ${JSON.stringify(raw)}`)
  return {
    type: raw.type,
    ...(typeof raw.clientId === 'string' ? { clientId: raw.clientId } : {}),
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.phase === 'string' ? { phase: raw.phase } : {}),
  }
}

const parseTurn = (turn: unknown, threadId: string): RawTurn => {
  if (!isRecord(turn) || typeof turn.id !== 'string' || typeof turn.status !== 'string' || !Array.isArray(turn.items)) {
    throw new Error(`thread ${threadId} has a malformed turn: ${JSON.stringify(turn).slice(0, 300)}`)
  }
  return { id: turn.id, ...(typeof turn.rootTurnId === 'string' ? { rootTurnId: turn.rootTurnId } : {}), status: turn.status, error: turn.error ?? null, items: turn.items.map(item => parseItem(item, threadId)) }
}

const parseThread = (result: unknown, threadId: string): RawThread => {
  const thread = isRecord(result) ? result.thread : undefined
  if (!isRecord(thread) || !Array.isArray(thread.turns) || !isRecord(thread.status) || typeof thread.status.type !== 'string') {
    throw new Error(`daemon thread/read for ${threadId} returned no thread with turns and status: ${JSON.stringify(result).slice(0, 300)}`)
  }
  return {
    id: threadId,
    name: typeof thread.name === 'string' ? thread.name : null,
    cwd: typeof thread.cwd === 'string' ? thread.cwd : '',
    preview: typeof thread.preview === 'string' ? thread.preview : '',
    // Only an active thread carries flags, such as waitingOnApproval.
    status: { type: thread.status.type, activeFlags: Array.isArray(thread.status.activeFlags) ? thread.status.activeFlags.filter(flag => typeof flag === 'string') : [] },
    turns: thread.turns.map(turn => parseTurn(turn, threadId)),
  }
}

/** An error the daemon answered a call with, keeping its JSON-RPC code so a caller can tell one refusal from another. */
export class DaemonCallError extends Error {
  readonly code: unknown
  readonly daemonMessage: string

  constructor(message: string, error: unknown) {
    super(message)
    this.code = isRecord(error) ? error.code : undefined
    this.daemonMessage = isRecord(error) && typeof error.message === 'string' ? error.message : ''
  }

  isTurnlessThread(): boolean {
    return this.code === -32601 && this.daemonMessage.includes('list_turns')
  }
}

type SettingsRead = { kind: 'known'; settings: ThreadSettings } | { kind: 'unrecognised'; reason: string }

class UnrecognisedSetting extends Error {}

const parseSettings = (result: unknown, thread: string, job: string): SettingsRead => {
  const invalid = (field: string, value: unknown): never => {
    throw new Error(`thread ${thread} job ${job} received invalid ${field} ${JSON.stringify(value)}`)
  }
  const unknownValue = (field: string, value: string): never => {
    throw new UnrecognisedSetting(`unrecognised ${field} ${JSON.stringify(value)}`)
  }
  const object = (field: string, value: unknown) => isRecord(value) ? value : invalid(field, value)
  const keys = (field: string, value: Record<string, unknown>, allowed: string[]) => {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) unknownValue(`${field} key`, key)
  }
  const bool = (field: string, value: unknown) => typeof value === 'boolean' ? value : invalid(field, value)
  const string = (field: string, value: unknown) => typeof value === 'string' ? value : invalid(field, value)
  const sandbox = (value: unknown): SandboxPolicy => {
    const policy = object('sandbox', value)
    const type = string('sandbox.type', policy.type)
    switch (type) {
      case 'dangerFullAccess':
        keys('sandbox', policy, ['type'])
        return { type }
      case 'externalSandbox': {
        keys('sandbox', policy, ['type', 'networkAccess'])
        const networkAccess = string('sandbox.networkAccess', policy.networkAccess)
        if (networkAccess !== 'restricted' && networkAccess !== 'enabled') return unknownValue('sandbox.networkAccess', networkAccess)
        return { type, networkAccess }
      }
      case 'readOnly':
        keys('sandbox', policy, ['type', 'networkAccess'])
        return { type, networkAccess: bool('sandbox.networkAccess', policy.networkAccess) }
      case 'workspaceWrite': {
        keys('sandbox', policy, ['type', 'networkAccess', 'writableRoots', 'excludeTmpdirEnvVar', 'excludeSlashTmp'])
        const roots = policy.writableRoots
        if (!Array.isArray(roots) || !roots.every(root => typeof root === 'string')) return invalid('sandbox.writableRoots', roots)
        return {
          type, writableRoots: roots, networkAccess: bool('sandbox.networkAccess', policy.networkAccess),
          excludeTmpdirEnvVar: bool('sandbox.excludeTmpdirEnvVar', policy.excludeTmpdirEnvVar),
          excludeSlashTmp: bool('sandbox.excludeSlashTmp', policy.excludeSlashTmp),
        }
      }
      default: return unknownValue('sandbox.type', type)
    }
  }
  const approval = (value: unknown): ApprovalPolicy => {
    if (value === 'untrusted' || value === 'on-request' || value === 'never') return value
    if (typeof value === 'string') return unknownValue('approvalPolicy', value)
    const policy = object('approvalPolicy', value)
    keys('approvalPolicy', policy, ['granular'])
    const flags = object('approvalPolicy.granular', policy.granular)
    keys('approvalPolicy.granular', flags, ['sandbox_approval', 'rules', 'skill_approval', 'request_permissions', 'mcp_elicitations'])
    const flag = (name: string) => bool(`approvalPolicy.granular.${name}`, flags[name])
    return { granular: {
      sandbox_approval: flag('sandbox_approval'), rules: flag('rules'), skill_approval: flag('skill_approval'),
      request_permissions: flag('request_permissions'), mcp_elicitations: flag('mcp_elicitations'),
    } }
  }
  const profile = (value: unknown): ThreadSettings['activePermissionProfile'] => {
    if (value === null) return null
    const raw = object('activePermissionProfile', value)
    keys('activePermissionProfile', raw, ['id', 'extends'])
    return { id: string('activePermissionProfile.id', raw.id), extends: raw.extends === null ? null : string('activePermissionProfile.extends', raw.extends) }
  }
  try {
    const raw = object('thread/resume', result)
    const approvalsReviewer = string('approvalsReviewer', raw.approvalsReviewer)
    if (approvalsReviewer !== 'user' && approvalsReviewer !== 'auto_review' && approvalsReviewer !== 'guardian_subagent') {
      return unknownValue('approvalsReviewer', approvalsReviewer)
    }
    return { kind: 'known', settings: {
      sandbox: sandbox(raw.sandbox), approvalPolicy: approval(raw.approvalPolicy), approvalsReviewer,
      activePermissionProfile: profile(raw.activePermissionProfile),
    } }
  } catch (error) {
    if (error instanceof UnrecognisedSetting) return { kind: 'unrecognised', reason: error.message }
    throw error
  }
}

export class Daemon {
  private readonly socket: string

  constructor(socket: string) {
    this.socket = socket
  }

  // initialize -> initialized -> the request. The daemon also pushes notifications; only frames answering ids 1 and 2 matter.
  private call(method: string, params: unknown, onRequest?: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${this.socket}:/`)
      const fail = (error: Error): void => {
        clearTimeout(timer)
        ws.terminate()
        reject(error)
      }
      const timer = setTimeout(() => fail(new Error(`daemon ${method} got no answer within ${CALL_TIMEOUT_MS} ms`)), CALL_TIMEOUT_MS)
      ws.once('close', () => {
        clearTimeout(timer)
        reject(new Error(`daemon ${method} closed before answering`))
      })
      ws.on('error', error => fail(new Error(`daemon ${method} on ${this.socket}: ${error.message}`)))
      // The reply id the connection waits for: 1 until initialize answers, then 2. A reply to the other id is invalid.
      let awaiting: 1 | 2 = 1
      ws.on('open', () => ws.send(JSON.stringify({
        id: 1, method: 'initialize',
        params: { clientInfo: { name: 'claude-errands', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } },
      })))
      ws.on('message', bytes => {
        let frame: unknown
        try {
          frame = JSON.parse(String(bytes))
        } catch (error) {
          // A throw here would escape the event callback and leave the promise unsettled.
          return fail(new Error(`daemon ${method} sent a frame that is not JSON: ${String(bytes).slice(0, 200)}`, { cause: error }))
        }
        if (!isRecord(frame) || 'method' in frame || (frame.id !== 1 && frame.id !== 2)) return
        const operation = awaiting === 1 ? 'initialize' : method
        if (frame.id !== awaiting) return fail(new Error(`daemon ${operation} sent an invalid reply ${String(bytes).slice(0, 200)}`))
        const { error } = frame
        if (!('result' in frame) && isRecord(error) && Number.isInteger(error.code) && typeof error.message === 'string') {
          return fail(new DaemonCallError(`daemon ${operation} failed: ${JSON.stringify(error)}`, error))
        }
        if ('error' in frame || !('result' in frame)) {
          return fail(new Error(`daemon ${operation} sent an invalid reply ${String(bytes).slice(0, 200)}`))
        }
        if (frame.id === 1) {
          awaiting = 2
          ws.send(JSON.stringify({ method: 'initialized' }))
          ws.send(JSON.stringify({ id: 2, method, params }))
          onRequest?.()
          return
        }
        clearTimeout(timer)
        ws.close()
        resolve(frame.result)
      })
    })
  }

  async readSettings(threadId: string, jobId: string): Promise<SettingsRead> {
    return parseSettings(await this.call('thread/resume', { threadId, excludeTurns: true }), threadId, jobId)
  }

  async updateSettings(threadId: string, settings: JobSettings | Omit<JobSettings, 'sandbox'>, permissions?: string): Promise<void> {
    const { approvalPolicy, approvalsReviewer } = settings
    const policy = permissions !== undefined ? { permissions } : 'sandbox' in settings ? { sandboxPolicy: settings.sandbox } : {}
    const result = await this.call('thread/settings/update', { threadId, ...policy, approvalPolicy, approvalsReviewer })
    if (!isRecord(result) || Object.keys(result).length !== 0) {
      throw new Error(`thread ${threadId} received invalid thread/settings/update result ${JSON.stringify(result)}`)
    }
  }

  async resumeWithApprovals(threadId: string, jobId: string, prior: JobSettings): Promise<void> {
    const { approvalPolicy, approvalsReviewer } = prior
    const result = await this.call('thread/resume', { threadId, excludeTurns: true, approvalPolicy, approvalsReviewer })
    const read = parseSettings(result, threadId, jobId)
    if (read.kind === 'unrecognised') throw new Error(`thread ${threadId} job ${jobId} received ${read.reason}`)
    for (const field of ['approvalPolicy', 'approvalsReviewer'] as const) {
      const actual = read.settings[field]
      if (!isDeepStrictEqual(actual, prior[field])) {
        throw new Error(`thread ${threadId} job ${jobId} received ${field} ${JSON.stringify(actual)} instead of ${JSON.stringify(prior[field])}`)
      }
    }
  }

  async threadInfo(threadId: string): Promise<RawThread> {
    return parseThread(await this.call('thread/read', { threadId, includeTurns: false }), threadId)
  }

  async threadStatus(threadId: string): Promise<string> {
    return (await this.threadInfo(threadId)).status.type
  }

  async *newestTurns(threadId: string): AsyncGenerator<RawTurn & { startedAt: number | null }> {
    let cursor: string | null = null
    const seen = new Set<string>()
    do {
      // Newest first by default. A single older turn can push an otherwise small page over the socket limit.
      const page = await this.call('thread/turns/list', { threadId, cursor, limit: 1, itemsView: 'full' })
      if (!isRecord(page) || !Array.isArray(page.data) || !(page.nextCursor === null || typeof page.nextCursor === 'string')) {
        throw new Error(`daemon thread/turns/list for ${threadId} returned an invalid page: ${JSON.stringify(page).slice(0, 300)}`)
      }
      for (const raw of page.data) {
        const turn = parseTurn(raw, threadId)
        const startedAt: unknown = raw.startedAt
        if (startedAt !== null && (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt))) {
          throw new Error(`thread ${threadId} turn ${turn.id} has invalid startedAt: ${JSON.stringify(startedAt)}`)
        }
        yield { ...turn, startedAt }
      }
      cursor = page.nextCursor
      if (cursor !== null) {
        if (seen.has(cursor)) throw new Error(`thread ${threadId} repeated turn cursor ${cursor}`)
        seen.add(cursor)
      }
    } while (cursor !== null)
  }

  async steer(threadId: string, expectedTurnId: string, message: { id: string; text: string }, onRequest: () => void): Promise<void> {
    const result = await this.call('turn/steer', {
      threadId, expectedTurnId, input: [{ type: 'text', text: message.text }], clientUserMessageId: message.id,
    }, onRequest)
    if (!isRecord(result) || result.turnId !== expectedTurnId) {
      throw new Error(`thread ${threadId} expected turn/steer to confirm ${expectedTurnId}, received ${JSON.stringify(result)}`)
    }
  }

  async queueAdd(threadId: string, text: string, clientId: string): Promise<string | undefined> {
    const result = await this.call('thread/queue/add', { threadId, input: [{ type: 'text', text }], clientUserMessageId: clientId })
    if (!isRecord(result) || !isRecord(result.queuedSubmission) || result.queuedSubmission.clientUserMessageId !== clientId ||
      typeof result.queuedSubmission.id !== 'string' || !result.queuedSubmission.id) {
      // A build needs only the successful RPC. A talk needs the id to cancel a parked submission.
      return undefined
    }
    return result.queuedSubmission.id
  }

  async queueDelete(threadId: string, queuedSubmissionId: string): Promise<boolean> {
    const result = await this.call('thread/queue/delete', { threadId, queuedSubmissionId })
    if (!isRecord(result) || typeof result.deleted !== 'boolean') throw new Error(`daemon thread/queue/delete for ${threadId} submission ${queuedSubmissionId} returned ${JSON.stringify(result)}`)
    return result.deleted
  }

  async queueList(threadId: string): Promise<unknown[]> {
    const result = await this.call('thread/queue/list', { threadId })
    if (!isRecord(result) || !Array.isArray(result.data)) throw new Error(`daemon thread/queue/list for ${threadId} returned no data array: ${JSON.stringify(result)}`)
    return result.data
  }

  async readThread(threadId: string): Promise<RawThread> {
    try {
      return parseThread(await this.call('thread/read', { threadId, includeTurns: true }), threadId)
    } catch (error) {
      if (!(error instanceof DaemonCallError && error.isTurnlessThread())) throw error
      // codex-cli 0.162.1 refuses includeTurns for a thread that has never run a turn (measured 2026-10-14):
      // read it without turns, so a fresh session can take its first brief.
      return this.threadInfo(threadId)
    }
  }

  // The thread without its turns: what a listing shows, without the daemon sending, or this parsing, every turn.
  async readThreadSummary(threadId: string): Promise<ThreadSummary> {
    const result = await this.call('thread/read', { threadId, includeTurns: false })
    const thread = parseThread(result, threadId)
    const raw = isRecord(result) && isRecord(result.thread) ? result.thread : {}
    const { ephemeral, threadSource, recencyAt } = raw
    if (typeof ephemeral !== 'boolean') throw new Error(`daemon thread/read for ${threadId} returned no ephemeral flag: ${JSON.stringify(result).slice(0, 300)}`)
    if (typeof threadSource !== 'string') throw new Error(`daemon thread/read for ${threadId} returned no threadSource: ${JSON.stringify(result).slice(0, 300)}`)
    if (typeof recencyAt !== 'number' || !Number.isFinite(new Date(recencyAt * 1000).getTime())) throw new Error(`daemon thread/read for ${threadId} returned invalid recencyAt: ${JSON.stringify(recencyAt)}`)
    return { id: thread.id, name: thread.name, cwd: thread.cwd, preview: thread.preview, status: thread.status, ephemeral, threadSource, recencyAt }
  }

  async loadedThreads(): Promise<string[]> {
    const result = await this.call('thread/loaded/list', { cursor: null, limit: 100 })
    if (!isRecord(result) || !Array.isArray(result.data)) throw new Error(`daemon thread/loaded/list returned no data array: ${JSON.stringify(result)}`)
    return result.data.map(id => {
      if (typeof id !== 'string' || id === '') throw new Error(`daemon thread/loaded/list returned an invalid thread id: ${JSON.stringify(id)}`)
      return id
    })
  }
}
