// ABOUTME: Drives a live Codex thread through the managed daemon: queues a job's text with the job id as the
// ABOUTME: client message id, and reports the state of the turn that job started.
import { isDeepStrictEqual } from 'node:util'
import type { JobSettings, SandboxPolicy } from './access.ts'
import { droppedSettings, loadJob, loadSentJob, needsRestore, pendingSettings, recordSettings, withSettingsLock, type SentJob } from './job.ts'
import { Daemon, DaemonCallError, discoverDaemon, type RawThread, type RawTurn } from './daemon.ts'
import { SendRefusedError, TargetClosedError, type SendAccess, type SettingsChange, type EndedTurn, type Target, type TargetActivity, type Transport, type TurnState } from './transport.ts'

const daemon = async (): Promise<Daemon> => new Daemon((await discoverDaemon()).socket)

// A closed thread still answers thread/read from its rollout and still takes thread/queue/add, into a queue nothing runs until the thread is resumed.
const isClosed = (thread: RawThread): boolean => thread.status.type === 'notLoaded'

const pollThread = async (codex: Daemon, target: string, jobId: string): Promise<TurnState> => {
  // Queue before turns: a job only moves from the queue to the turns, so this order cannot miss one that just started.
  const queue = await codex.queueList(target)
  const thread = await codex.readThread(target)
  const sent = thread.turns.find(candidate => candidate.items.some(item => item.type === 'userMessage' && item.clientId === jobId))
  // A daemon restart ends the running turn as interrupted, and Codex then continues the work in a new turn that names
  // the interrupted one as its root (measured on codex 0.169.0, 2026-11-15). The last such turn is where the job stands.
  // A turn that resumes a resumed turn was seen naming the first one; one naming the turn before it is followed too.
  const followed = new Set(sent?.status === 'interrupted' ? [sent.id] : [])
  let continuation: RawTurn | undefined
  for (const candidate of thread.turns) {
    if (followed.has(candidate.id) || candidate.rootTurnId === undefined || !followed.has(candidate.rootTurnId)) continue
    followed.add(candidate.id)
    continuation = candidate
  }
  const turn = continuation ?? sent
  const resumed = continuation === undefined ? {} : { resumedAfterRestart: true as const }
  const queued = JSON.stringify(queue).includes(jobId)
  if (isClosed(thread) && turn === undefined && queued) {
    return { kind: 'closed', reason: `thread ${target} has closed; it can run only if that thread is resumed with the job still in its queue. To run it elsewhere: abandon ${jobId}, then send the brief to a live thread from: targets. Abandon does not remove the queued copy, so the job still runs if that thread is resumed` }
  }
  if (queued) return { kind: 'queued' }
  if (turn === undefined) return { kind: 'lost' }
  if (turn.status === 'inProgress') return thread.status.activeFlags.includes('waitingOnApproval') ? { kind: 'waitingOnApproval' } : { kind: 'running' }
  const finalMessage = turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer').at(-1)?.text ?? null
  if (turn.status === 'completed') return { kind: 'ended', status: 'completed', finalMessage, error: null, ...resumed }
  const failed: EndedTurn = { kind: 'ended', status: 'failed', finalMessage, error: `turn status ${turn.status}: ${JSON.stringify(turn.error)}`, ...resumed }
  return turn.status === 'interrupted' ? { kind: 'interrupted', ended: failed } : failed
}

export const listTargets = async (codex: Daemon): Promise<Target[]> =>
  Promise.all((await codex.loadedThreads()).map(id => codex.readThreadSummary(id).then(
    (thread): Target => {
      if (thread.ephemeral) return { agent: 'codex', id, readable: false, reason: 'ephemeral helper thread' }
      // A brief goes to the session a person opened, which runs its own subagents.
      if (thread.threadSource === 'subagent') return { agent: 'codex', id, readable: false, reason: 'Codex subagent thread' }
      const activity: TargetActivity = thread.status.type === 'active'
        ? { status: thread.status.activeFlags.includes('waitingOnApproval') ? 'needsApproval' : 'working', turnStartedAt: new Date(thread.recencyAt * 1000).toISOString() }
        : { status: 'idle', turnStartedAt: null }
      return { agent: 'codex', id, readable: true, name: thread.name, cwd: thread.cwd, preview: thread.preview, ...activity }
    },
    (error: unknown): Target => {
      // The daemon refuses to read a short-lived helper thread; it is listed as such. Any other failure is not a fact about the thread.
      if (!(error instanceof DaemonCallError)) throw error
      return { agent: 'codex', id, readable: false, reason: error.message }
    },
  )))

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

class RestorePending extends Error {}

// A setting still at the job's value goes back to prior; one someone changed during the job stays as they set it.
const undo = <T>(current: T, prior: T, applied: T): T => isDeepStrictEqual(current, applied) ? prior : current

// A sandbox of the same type throughout goes back setting by setting, so a writable root someone added during the job does not
// keep the network the job turned on.
const undoSandbox = (current: SandboxPolicy, prior: SandboxPolicy, applied: SandboxPolicy): SandboxPolicy => {
  if (current.type !== applied.type || prior.type !== applied.type) return undo(current, prior, applied)
  const settings = current as Record<string, unknown>
  // Safe: prior and applied have current's type, so they hold the same keys, and every value kept or put back is one of theirs.
  return Object.fromEntries(Object.keys(settings).map(key =>
    [key, undo(settings[key], (prior as Record<string, unknown>)[key], (applied as Record<string, unknown>)[key])])) as SandboxPolicy
}

// The settings that undo a job on a thread that now holds current.
const undoJob = (current: JobSettings, prior: JobSettings, applied: JobSettings): JobSettings => ({
  sandbox: undoSandbox(current.sandbox, prior.sandbox, applied.sandbox),
  approvalPolicy: undo(current.approvalPolicy, prior.approvalPolicy, applied.approvalPolicy),
  approvalsReviewer: undo(current.approvalsReviewer, prior.approvalsReviewer, applied.approvalsReviewer),
})

// A resume loads the thread and starts its queue. A reload already resets the sandbox.
const restore = async (connection: Daemon | undefined, id: string, onFailure: 'retry' | 'drop' = 'retry'): Promise<void> => {
  const { target, settings } = loadSentJob(id)
  if (!needsRestore(settings)) return
  const { prior, applied } = settings
  try {
    const codex = connection ?? await daemon()
    if (await codex.threadStatus(target) !== 'notLoaded') {
      const read = await codex.readSettings(target, id)
      if (read.kind === 'unrecognised') throw new Error(`thread ${target} job ${id} received ${read.reason}`)
      const { sandbox, approvalPolicy, approvalsReviewer } = read.settings
      const current = { sandbox, approvalPolicy, approvalsReviewer }
      const restored = undoJob(current, prior, applied)
      if (!isDeepStrictEqual(restored, current)) await codex.updateSettings(target, restored)
    } else if (prior.approvalsReviewer !== applied.approvalsReviewer || !isDeepStrictEqual(prior.approvalPolicy, applied.approvalPolicy)) {
      const queue = await codex.queueList(target)
      if (queue.length !== 0) throw new Error(`resuming would start a parked job (queue length ${queue.length})`)
      await codex.resumeWithApprovals(target, id, prior)
    }
  } catch (error) {
    const pending = message(error)
    recordSettings(id, current => {
      if (!needsRestore(current)) return undefined
      if (onFailure === 'retry') return { ...current, pending }
      return { kind: 'widened', prior: current.prior, applied: current.applied, restoredAt: null, droppedAt: new Date().toISOString(), dropReason: pending }
    })
    if (onFailure === 'drop') return
    throw new RestorePending(`thread ${target} job ${id} still needs its settings restored because ${pending}`)
  }
  recordSettings(id, current => needsRestore(current)
    ? { kind: 'widened', prior: current.prior, applied: current.applied, restoredAt: new Date().toISOString() }
    : undefined)
}

const restoreIfEnded = async (codex: Daemon, job: SentJob, caller: 'send' | 'targets'): Promise<void> => {
  if (job.outcome === null) {
    const state = await pollThread(codex, job.target, job.id)
    if (state.kind !== 'ended') {
      if (caller === 'send') return
      if (state.kind !== 'interrupted') {
        throw new RestorePending(`thread ${job.target} job ${job.id} is ${state.kind} and still holds widened settings. Run wait ${job.id} or abandon ${job.id}.`)
      }
    }
  }
  await restore(codex, job.id)
}

const restoreAfterFailure = async (codex: Daemon, id: string, error: unknown): Promise<never> => {
  try {
    await restore(codex, id)
  } catch (failure) {
    const reason = `${message(error)}. ${message(failure)}`
    if (error instanceof SendRefusedError) throw new SendRefusedError(reason)
    throw new Error(reason)
  }
  throw error
}

const requireOpenJob = (target: string, id: string): void => {
  if (loadJob(id).outcome !== null) {
    throw new SendRefusedError(`thread ${target} job ${id} was abandoned before it was queued`)
  }
}

const prepare = async (codex: Daemon, target: string, id: string, access: SendAccess, onSandbox: (sandbox: SandboxPolicy) => void): Promise<SettingsChange> => {
  let status = await codex.threadStatus(target)
  if (status === 'notLoaded') throw new TargetClosedError(target)
  const pending = pendingSettings(target)
  const failures: string[] = []
  for (const job of pending) {
    try {
      await restoreIfEnded(codex, job, 'send')
    } catch (error) {
      failures.push(`Wait for job ${job.id} or abandon it. ${message(error)}`)
    }
  }
  if (failures.length) throw new Error(failures.join(' '))
  if (pending.length > 0) {
    const [holder] = pendingSettings(target)
    if (holder) throw new Error(`job ${holder.id} still holds the settings. Wait for it or abandon it.`)
    status = await codex.threadStatus(target)
    if (status === 'notLoaded') throw new TargetClosedError(target)
  }
  const readSettings = () => codex.readSettings(target, id).catch((error: unknown) => {
    if (error instanceof DaemonCallError && error.code === -32601) {
      return { kind: 'unrecognised' as const, reason: 'Per-job settings need codex-cli 0.178.0.' }
    }
    throw error
  })
  const dropped = droppedSettings(target)
  let checked: Awaited<ReturnType<typeof readSettings>> | undefined
  if (dropped.length) {
    status = await codex.threadStatus(target)
    if (status === 'notLoaded') throw new TargetClosedError(target)
    checked = await readSettings()
    for (const job of dropped) {
      const manual = `Set these settings by hand in thread ${target}. ${JSON.stringify(job.prior)}`
      if (checked.kind === 'unrecognised') {
        throw new Error(`dropped job ${job.id} settings could not be read (${checked.reason}). ${manual}`)
      }
      const { sandbox, approvalPolicy, approvalsReviewer } = checked.settings
      const current = { sandbox, approvalPolicy, approvalsReviewer }
      const restored = undoJob(current, job.prior, job.applied)
      const fields = (['sandbox', 'approvalPolicy', 'approvalsReviewer'] as const).filter(field => !isDeepStrictEqual(restored[field], current[field]))
      if (fields.length) throw new Error(`dropped job ${job.id} still holds ${fields.join(', ')}. ${manual}`)
    }
  }
  // A job can keep the thread's settings without a mode or while queued. A missing
  // sandbox description must not prevent delivery when no settings change is needed.
  const unchanged = async (reason: string): Promise<SettingsChange> => {
    const read = checked ?? await readSettings().catch(() => undefined)
    if (read?.kind === 'known') onSandbox(read.settings.sandbox)
    return { kind: 'unchanged', reason }
  }
  const { decide } = access
  if (typeof decide !== 'function') return unchanged(decide.reason)
  if (status !== 'idle') return unchanged(`Thread status is ${status}.`)
  const queue = await codex.queueList(target)
  if (queue.length !== 0) return unchanged(`Thread queue length is ${queue.length}.`)
  status = await codex.threadStatus(target)
  if (status === 'notLoaded') throw new TargetClosedError(target)
  if (status !== 'idle') return unchanged(`Thread status is ${status}.`)
  const read = checked ?? await readSettings()
  if (read.kind === 'unrecognised') return { kind: 'unchanged', reason: read.reason }
  const { sandbox, approvalPolicy, approvalsReviewer } = read.settings
  const prior = structuredClone({ sandbox, approvalPolicy, approvalsReviewer })
  const decision = decide(read.settings)
  onSandbox(decision.kind === 'widen' ? decision.settings.sandbox : prior.sandbox)
  if (decision.kind === 'unchanged') return decision
  const applied = decision.settings
  requireOpenJob(target, id)
  access.beforeWiden(prior, applied)
  try {
    await codex.updateSettings(target, applied)
  } catch (error) {
    // Only an explicit refusal rules out a change to the thread.
    if (!(error instanceof DaemonCallError)) return restoreAfterFailure(codex, id, error)
    recordSettings(id, { kind: 'unchanged', reason: message(error) })
    throw error
  }
  return { kind: 'widened', prior, applied }
}

const send = async (target: string, jobId: string, text: string, access: SendAccess): Promise<SettingsChange> => {
  const codex = await daemon()
  let change: SettingsChange
  let built: string | undefined
  try {
    // prepare reports the sandbox before it changes any setting, so a job its sandbox cannot run is refused untouched.
    change = await prepare(codex, target, jobId, access, sandbox => { built = access.messageForSandbox(sandbox) })
  } catch (error) {
    if (error instanceof TargetClosedError || error instanceof SendRefusedError) throw error
    throw new SendRefusedError(`thread ${target} refused job ${jobId} because ${message(error)}`)
  }
  try {
    // Built here when the thread's settings could not be read. Nothing has reached the thread, so a failure here refuses the
    // job.
    try {
      text = built ?? access.messageForSandbox(undefined)
    } catch (error) {
      if (error instanceof SendRefusedError) throw error
      throw new SendRefusedError(`thread ${target} refused job ${jobId} because ${message(error)}`)
    }
    requireOpenJob(target, jobId)
    await codex.queueAdd(target, text, jobId)
  } catch (error) {
    if (change.kind === 'widened') return restoreAfterFailure(codex, jobId, error)
    recordSettings(jobId, change)
    throw error
  }
  return change
}

export const restoreSettings = async (job: SentJob, mode: 'restore' | 'targets' | 'finalAttempt' = 'restore'): Promise<void> => {
  if (job.transport !== 'codex') return
  try {
    await withSettingsLock(job.target, job.id, async () => {
      const current = loadSentJob(job.id)
      if (!needsRestore(current.settings)) return
      if (mode === 'targets') await restoreIfEnded(await daemon(), current, 'targets')
      else await restore(undefined, current.id, mode === 'finalAttempt' ? 'drop' : 'retry')
    })
  } catch (error) {
    if (error instanceof RestorePending) throw error
    throw new Error(`Could not restore settings for thread ${job.target} job ${job.id}. ${message(error)}`)
  }
}

export const codexTransport: Transport = {
  async send(target, jobId, text, access) {
    let acquired = false
    try {
      return await withSettingsLock(target, jobId, () => {
        acquired = true
        return send(target, jobId, text, access)
      })
    } catch (error) {
      if (acquired) throw error
      throw new SendRefusedError(message(error))
    }
  },
  async poll(target, jobId) {
    return pollThread(await daemon(), target, jobId)
  },
  async liveCwd(target) {
    const thread = await (await daemon()).readThread(target)
    if (isClosed(thread)) throw new TargetClosedError(target)
    return thread.cwd
  },
  async targets() {
    return listTargets(await daemon())
  },
  // The daemon offers no call that removes a queued submission, so the queued copy stays.
  async abandon() {},
}
