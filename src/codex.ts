// ABOUTME: Drives a live Codex thread through the managed daemon: queues a job's text with the job id as the
// ABOUTME: client message id, and reports the state of the turn that job started.
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as pause } from 'node:timers/promises'
import type { JobOfTurn, SteerJob, TurnJob } from './talk.ts'
import type { JobSettings, SandboxPolicy, ThreadSettings } from './access.ts'
import { beginTalkDelivery, droppedSettings, isTalk, loadRecord, loadSentJob, loadTalk, needsRestore, needsTalkRestore, pendingSettings, pendingTalks, recordSettings,
  recordTalkDelivery, recordTalkSettings, settleTalk, storedTalks, withSettingsLock, type NarrowedSettings, type PendingTalkSettings, type SentJob, type TalkJob } from './job.ts'
import { Daemon, DaemonCallError, discoverDaemon, type RawThread, type RawTurn } from './daemon.ts'
import { SendRefusedError, TargetClosedError, type SendAccess, type SettingsChange, type EndedTurn, type TalkTransport, type Target, type TargetActivity, type Transport, type TurnState } from './transport.ts'

const daemon = async (): Promise<Daemon> => new Daemon((await discoverDaemon()).socket)

// A closed thread still answers thread/read from its rollout and still takes thread/queue/add, into a queue nothing runs until the thread is resumed.
const isClosed = (thread: RawThread): boolean => thread.status.type === 'notLoaded'

const startingJob = (turn: RawTurn): string | undefined => {
  if (turn.rootTurnId !== undefined && turn.rootTurnId !== turn.id) return undefined
  const id = turn.items.find(item => item.type === 'userMessage')?.clientId
  return id && /^(?:errand|relay)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ? id : undefined
}

export const jobOfTurn: JobOfTurn = async (threadId, turnId) => {
  return traceTurn(threadId, turnId, (await daemon()).newestTurns(threadId))
}

export const traceTurn = async (threadId: string, turnId: string, turns: AsyncIterable<RawTurn> | Iterable<RawTurn>): Promise<TurnJob> => {
  let wanted = turnId
  const chain = new Set<string>()
  for await (const turn of turns) {
    if (turn.id !== wanted) continue
    if (chain.size > 0 && turn.status !== 'interrupted') {
      return { kind: 'ambiguous', reason: `thread ${threadId} turn ${turnId} names a ${turn.status} ancestor ${wanted}` }
    }
    if (turn.rootTurnId === undefined || turn.rootTurnId === turn.id) {
      if (!turn.items.some(item => item.type === 'userMessage')) {
        return { kind: 'ambiguous', reason: `thread ${threadId} turn ${wanted} has no user message` }
      }
      const jobId = startingJob(turn)
      return jobId === undefined ? { kind: 'none' } : { kind: 'job', jobId, turnId }
    }
    chain.add(turn.id)
    wanted = turn.rootTurnId
    if (chain.has(wanted)) return { kind: 'ambiguous', reason: `thread ${threadId} repeats turn ${wanted} tracing ${turnId}` }
  }
  if (chain.size === 0) return { kind: 'ambiguous', reason: `thread ${threadId} lacks turn ${turnId}` }
  return { kind: 'ambiguous', reason: `thread ${threadId} lacks turn ${wanted} needed to trace ${turnId}` }
}

const jobTurn = async (codex: Daemon, target: string, jobId: string, sentAt: string) => {
  const sentSecond = Math.floor(Date.parse(sentAt) / 1000)
  const newer: RawTurn[] = []
  let sent: RawTurn | undefined
  for await (const candidate of codex.newestTurns(target)) {
    if (candidate.startedAt !== null && candidate.startedAt < sentSecond) break
    if (startingJob(candidate) === jobId) {
      sent = candidate
      break
    }
    if (candidate.rootTurnId && candidate.rootTurnId !== candidate.id) newer.push(candidate)
  }
  // A daemon restart ends the running turn as interrupted, and Codex then continues the work in a new turn that names
  // the interrupted one as its root (measured on codex 0.169.0, 2026-11-15). The last such turn is where the job stands.
  // A turn that resumes a resumed turn was seen naming the first one; one naming the turn before it is followed too.
  const followed = new Set(sent?.status === 'interrupted' ? [sent.id] : [])
  let continuation: RawTurn | undefined
  for (const candidate of newer.reverse()) {
    if (followed.has(candidate.id) || candidate.rootTurnId === undefined || !followed.has(candidate.rootTurnId)) continue
    followed.add(candidate.id)
    continuation = candidate
  }
  return { turn: continuation ?? sent, resumed: continuation !== undefined }
}

type CodexState = Extract<TurnState, { kind: 'queued' | 'closed' | 'lost' | 'waitingOnApproval' | 'ended' | 'interrupted' }>
  | { kind: 'running'; turnId: string }

const pollThread = async (codex: Daemon, target: string, jobId: string): Promise<CodexState> => {
  // Queue before turns: a job only moves from the queue to the turns, so this order cannot miss one that just started.
  const queue = await codex.queueList(target)
  const thread = await codex.threadInfo(target)
  const job = loadRecord(jobId)
  if (job.delivery === 'queued') throw new Error(`job ${jobId} has not been sent`)
  const queued = queue.some(entry => typeof entry === 'object' && entry !== null &&
    'clientUserMessageId' in entry && entry.clientUserMessageId === jobId)
  if (isClosed(thread) && queued) {
    if (isTalk(job)) return { kind: 'closed', reason: `thread ${target} has closed with talk ${jobId} parked. Run abandon ${jobId} to delete the parked copy before sending another talk.` }
    return { kind: 'closed', reason: `thread ${target} has closed; it can run only if that thread is resumed with the job still in its queue. To run it elsewhere: abandon ${jobId}, then send the brief to a live thread from: targets. Abandon does not remove the queued copy, so the job still runs if that thread is resumed` }
  }
  if (queued) return { kind: 'queued' }
  const found = await jobTurn(codex, target, jobId, job.sentAt)
  const { turn } = found
  const resumed = found.resumed ? { resumedAfterRestart: true as const } : {}
  if (turn === undefined) return { kind: 'lost' }
  if (turn.status === 'inProgress') return thread.status.activeFlags.includes('waitingOnApproval') ? { kind: 'waitingOnApproval' } : { kind: 'running', turnId: turn.id }
  const finalMessage = turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer').at(-1)?.text ?? null
  if (turn.status === 'completed') return { kind: 'ended', status: 'completed', finalMessage, error: null, ...resumed }
  const failed: EndedTurn = { kind: 'ended', status: 'failed', finalMessage, error: `turn status ${turn.status}: ${JSON.stringify(turn.error)}`, ...resumed }
  return turn.status === 'interrupted' ? { kind: 'interrupted', ended: failed } : failed
}

export const steerJob = async (job: SentJob | TalkJob, reply: Parameters<SteerJob>[1]): ReturnType<SteerJob> => {
  if (job.transport !== 'codex') return { kind: 'refused', reason: `${job.transport} does not support steering` }
  if (job.outcome !== null) return { kind: 'ended' }
  let requested = false
  try {
    const codex = await daemon()
    const state = await pollThread(codex, job.target, job.id)
    switch (state.kind) {
      case 'queued':
      case 'closed': return { kind: 'notStarted' }
      case 'waitingOnApproval': return state
      case 'ended': return { kind: 'ended' }
      case 'interrupted':
      case 'lost': return { kind: 'refused', reason: `job ${job.id} is ${state.kind}. Run wait ${job.id}.` }
      case 'running': {
        if (loadRecord(job.id).outcome !== null) return { kind: 'ended' }
        await codex.steer(job.target, state.turnId, reply, () => { requested = true })
        return { kind: 'sent', turnId: state.turnId }
      }
    }
  } catch (error) {
    if (error instanceof DaemonCallError) {
      const reason = error.daemonMessage
      if (requested && error.code === -32600 && (reason === 'no active turn to steer' ||
        /^expected active turn id `[^`]+` but found `[^`]+`$/.test(reason))) return { kind: 'ended' }
      return { kind: 'refused', reason }
    }
    return { kind: requested ? 'unknown' : 'refused', reason: message(error) }
  }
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
  if (loadRecord(id).outcome !== null) {
    throw new SendRefusedError(`thread ${target} job ${id} was abandoned before it was queued`)
  }
}

const priorJobs = async (codex: Daemon, target: string, id: string) => {
  let status = await codex.threadStatus(target)
  if (status === 'notLoaded') throw new TargetClosedError(target)
  const talks = pendingTalks(target)
  for (const talk of talks) {
    const settings = await recoverTalk(codex, talk, 'check')
    if (needsTalkRestore(settings)) {
      throw new Error(`talk ${talk.id} still holds the settings. Wait for it or abandon it.`)
    }
  }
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
  if (pending.length > 0 || talks.length > 0) {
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
  for (const talk of storedTalks()) {
    const { settings } = talk
    if (talk.target === target && settings.kind === 'narrowed' && settings.droppedAt !== undefined) {
      dropped.push({ id: talk.id, prior: settings.prior, applied: settings.applied })
    }
  }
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
  return { status, checked, readSettings }
}

const prepare = async (codex: Daemon, target: string, id: string, access: SendAccess, onSandbox: (sandbox: SandboxPolicy) => void): Promise<SettingsChange> => {
  const previous = await priorJobs(codex, target, id)
  let { status } = previous
  const { checked, readSettings } = previous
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

type RestoreMode = Parameters<TalkTransport['restoreTalk']>[1]

const refuseTalk = (id: string, error: string): void => {
  settleTalk(id, { kind: 'abandoned', error, finalMessage: null, changes: null, capturedAt: new Date().toISOString() }, 'refused')
}

const talkSettings = async (codex: Daemon, { target, id }: TalkJob): Promise<ThreadSettings> => {
  const read = await codex.readSettings(target, id)
  if (read.kind !== 'known') throw new Error(read.reason)
  return read.settings
}

const parkedId = async (codex: Daemon, job: TalkJob): Promise<string | undefined> => {
  for (const entry of await codex.queueList(job.target)) {
    if (typeof entry !== 'object' || !entry || !('clientUserMessageId' in entry) || entry.clientUserMessageId !== job.id) continue
    if (!('id' in entry) || typeof entry.id !== 'string' || !entry.id) throw new Error(`missing submission id for talk ${job.id}`)
    return entry.id
  }
  return undefined
}

const notePending = (id: string, change: { pending: string } | { deleted: true }): void => {
  const { settings } = loadTalk(id)
  if (needsTalkRestore(settings)) {
    recordTalkSettings(id, { ...settings, ...change })
  }
}

// A failed delete can race a start. Read the queue before the turns so a transition cannot hide the copy.
const cancelOrLocate = async (codex: Daemon, job: TalkJob): Promise<'removed' | 'started' | 'absent'> => {
  const { target, id } = job
  const parked = await parkedId(codex, job)
  if (parked) {
    const deleted = await codex.queueDelete(target, parked).catch((error: unknown) => {
      throw new RestorePending(`thread ${target}: could not confirm deletion of submission ${parked}. Retry abandon ${id}. ${message(error)}`)
    })
    if (deleted) {
      notePending(id, { deleted: true })
      return 'removed'
    }
    const remaining = await parkedId(codex, job)
    if (remaining) throw new RestorePending(`thread ${target}: submission ${remaining} still parked. Retry abandon ${id} to delete it.`)
  }
  return (await jobTurn(codex, target, id, job.sentAt)).turn ? 'started' : 'absent'
}

// A person can change profiles without changing the sandbox or the approval policy.
const samePermissions = (a: ThreadSettings, b: ThreadSettings): boolean =>
  isDeepStrictEqual(a.activePermissionProfile, b.activePermissionProfile) && isDeepStrictEqual(a.sandbox, b.sandbox)

const restoreThread = async (codex: Daemon, job: TalkJob, settings: PendingTalkSettings): Promise<void> => {
  const { target, id } = job
  if (await codex.threadStatus(target) === 'notLoaded') throw new Error(`thread ${target} is unloaded`)
  const current = await talkSettings(codex, job)
  // Retry a partial restore against its read-back so we preserve changes the person made since that attempt.
  const prior = settings.mismatch?.expected ?? settings.prior
  const applied = settings.mismatch?.received ?? { ...settings.applied, activePermissionProfile: null }
  // A restore can put back the original roots without the named profile that supplied them.
  const missingProfile = current.activePermissionProfile === null && prior.activePermissionProfile !== null && isDeepStrictEqual(current.sandbox, prior.sandbox)
  const permissions = samePermissions(current, applied) || missingProfile ? prior : current
  const expected: ThreadSettings = {
    sandbox: permissions.sandbox, activePermissionProfile: permissions.activePermissionProfile,
    approvalPolicy: undo(current.approvalPolicy, prior.approvalPolicy, applied.approvalPolicy),
    approvalsReviewer: undo(current.approvalsReviewer, prior.approvalsReviewer, applied.approvalsReviewer),
  }
  if (isDeepStrictEqual(current, expected)) return
  if (samePermissions(current, expected) && current.activePermissionProfile !== null) {
    await codex.updateSettings(target, { approvalPolicy: expected.approvalPolicy, approvalsReviewer: expected.approvalsReviewer })
  } else {
    await codex.updateSettings(target, expected, expected.activePermissionProfile?.id)
  }
  const received = await talkSettings(codex, job)
  if (!isDeepStrictEqual(received, expected)) {
    const latest = loadTalk(id).settings
    if (needsTalkRestore(latest)) recordTalkSettings(id, { ...latest, mismatch: { expected, received } })
    throw new Error(`talk ${id} expected ${JSON.stringify(expected)} after restore, received ${JSON.stringify(received)}`)
  }
}

// Only called with the thread lock. An outcome (including abandonment) does not prove a queued copy cannot run.
const recoverTalk = async (connection: Daemon | undefined, job: TalkJob, mode: RestoreMode): Promise<TalkJob['settings']> => {
  const { target, id, settings } = job
  if (settings.kind === 'narrowed' && !needsTalkRestore(settings)) return settings
  if (settings.kind === 'unchanged' && mode === 'check' && (job.outcome || job.delivery === 'sent')) return settings
  let safe = job.delivery === 'refused' || (settings.kind === 'narrowed' && (settings.beforeQueue || settings.deleted))
  try {
    const codex = connection ?? await daemon()
    if (settings.kind === 'narrowed' && settings.beforeQueue) refuseTalk(id, 'send stopped before queuing the talk')
    if (settings.kind === 'narrowed' && settings.deleted) refuseTalk(id, 'removed parked talk before it started')
    if (!safe) {
      const copy = await cancelOrLocate(codex, job)
      if (copy === 'removed') refuseTalk(id, `removed talk ${id} from thread ${target} before it started`)
      if (copy === 'started' && job.delivery !== 'sent') recordTalkDelivery(id, 'sent')
      if (copy === 'absent' && mode === 'check') {
        throw new RestorePending(`thread ${target}: no start or deletion confirmed for talk ${id}. Retry wait ${id} or abandon ${id}.`)
      }
      safe = true
    }
    if (settings.kind === 'unchanged') return settings
    const { prior, applied } = settings
    await restoreThread(codex, job, settings)
    recordTalkSettings(id, { kind: 'narrowed', prior, applied, restoredAt: new Date().toISOString() })
  } catch (error) {
    if (settings.kind === 'unchanged') throw error
    const pending = message(error)
    if (mode === 'finalAttempt' && safe) {
      recordTalkSettings(id, { kind: 'narrowed', prior: settings.prior, applied: settings.applied,
        restoredAt: null, droppedAt: new Date().toISOString(), dropReason: pending })
    } else {
      notePending(id, { pending })
      if (mode !== 'check') throw new RestorePending(`thread ${target} talk ${id} still needs its settings restored because ${pending}`)
    }
  }
  return loadTalk(id).settings
}

const narrowThread = async (codex: Daemon, job: TalkJob): Promise<void> => {
  const { target, id } = job
  const { status } = await priorJobs(codex, target, id)
  if (status !== 'idle') throw new Error(`thread status is ${status}`)
  if ((await codex.queueList(target)).length) throw new Error('thread queue is not empty')
  if (await codex.threadStatus(target) !== 'idle') throw new Error('thread is no longer idle')
  const { activePermissionProfile, sandbox, approvalPolicy, approvalsReviewer } = await talkSettings(codex, job)
  const prior = { sandbox, approvalPolicy, approvalsReviewer, activePermissionProfile }
  const applied: NarrowedSettings['applied'] = { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer }
  if (activePermissionProfile === null && isDeepStrictEqual({ sandbox, approvalPolicy, approvalsReviewer }, applied)) {
    recordTalkSettings(id, { kind: 'unchanged', reason: 'Thread already read-only without network or approvals.' })
    return
  }
  requireOpenJob(target, id)
  recordTalkSettings(id, { kind: 'narrowed', prior, applied, restoredAt: null, beforeQueue: true })
  await codex.updateSettings(target, applied)
  const checked = await talkSettings(codex, job)
  if (!isDeepStrictEqual(checked, { ...applied, activePermissionProfile: null })) throw new Error(`read-only settings not confirmed for talk ${id}`)
}

const sendTalk = async (job: TalkJob): Promise<TalkJob['settings']> => {
  const { target, id } = job
  if (job.delivery !== 'sending' || job.outcome !== null || job.settings.kind !== 'unchanged') {
    throw new SendRefusedError(`talk ${id} is not awaiting its first send`)
  }
  let codex: Daemon | undefined
  try {
    codex = await daemon()
    await narrowThread(codex, job)
    requireOpenJob(target, id)
    if (!beginTalkDelivery(id)) throw new Error('talk is no longer open')
  } catch (error) {
    const reason = error instanceof DaemonCallError && error.code === -32600 && error.daemonMessage.includes('no rollout found')
      ? 'type one message in that Codex session first, then send again' : message(error)
    refuseTalk(id, reason)
    await recoverTalk(codex, loadTalk(id), 'check')
    throw new SendRefusedError(`thread ${target} refused talk ${id}: ${reason}`)
  }

  const refuse = async (reason: string): Promise<never> => {
    refuseTalk(id, reason)
    await recoverTalk(codex, loadTalk(id), 'check')
    throw new SendRefusedError(reason)
  }
  try {
    let submission: string | undefined
    try {
      submission = await codex.queueAdd(target, job.message, id)
    } catch (error) {
      if (!(error instanceof DaemonCallError)) throw error
      // An error reply with a visible submission or turn is not proof of rejection.
      if (await parkedId(codex, job) || (await jobTurn(codex, target, id, job.sentAt)).turn) throw error
      return refuse(`thread ${target} refused talk ${id}: ${message(error)}`)
    }
    if (!submission) throw new Error(`thread ${target} did not confirm a queue id for ${id}`)
    const deadline = Date.now() + 5000
    for (;;) {
      const parked = await parkedId(codex, job)
      if (!parked && (await jobTurn(codex, target, id, job.sentAt)).turn) break
      const overtaken = parked === submission && await codex.threadStatus(target) === 'active'
      if (overtaken || Date.now() >= deadline) {
        const copy = await cancelOrLocate(codex, job)
        if (copy === 'started') break
        if (copy === 'absent') throw new Error(`submission ${submission} is missing from the queue and turns`)
        return refuse(`${overtaken ? 'another turn started first' : 'start timed out'}; removed talk ${id} from thread ${target}`)
      }
      await pause(100)
    }
  } catch (error) {
    if (error instanceof SendRefusedError) throw error
    recordTalkDelivery(id, 'unknown')
    notePending(id, { pending: message(error) })
    throw new Error(`delivery of talk ${id} is unknown; check it with: wait ${id}`, { cause: error })
  }
  recordTalkDelivery(id, 'sent')
  return recoverTalk(codex, loadTalk(id), 'check')
}

export const talkTransport: TalkTransport = {
  async sendTalk(job) {
    let acquired = false
    try {
      return await withSettingsLock(job.target, job.id, () => {
        acquired = true
        return sendTalk(loadTalk(job.id))
      })
    } catch (error) {
      if (acquired) throw error
      refuseTalk(job.id, message(error))
      throw new SendRefusedError(`thread ${job.target} refused talk ${job.id}: ${message(error)}`)
    }
  },
  restoreTalk: (job, mode) => withSettingsLock(job.target, job.id, () => recoverTalk(undefined, loadTalk(job.id), mode)),
}

export const threadCwd = async (target: string): Promise<string> => {
  const thread = await (await daemon()).threadInfo(target)
  if (isClosed(thread)) throw new TargetClosedError(target)
  return thread.cwd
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
  liveCwd: threadCwd,
  async targets() {
    return listTargets(await daemon())
  },
  // Abandoning a build leaves its queued submission in place.
  async abandon() {},
}
