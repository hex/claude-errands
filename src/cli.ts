// ABOUTME: claude-errands's command line. send queues a validated brief to a live agent session and prints a job id, or with --after
// ABOUTME: holds it until the job before it ends clean, when drain sends it; wait reports how a job ended; targets and nearby list
// ABOUTME: sessions; abandon releases a worktree; setup-pi installs the pi/omp extension.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decideAccess, type DecideAccess } from './access.ts'
import { agentsTransport, listAgentSessions, type StrayFile } from './agents.ts'
import { parseBrief, type Brief } from './brief.ts'
import { codexTransport, restoreSettings } from './codex.ts'
import { NoDaemonError } from './daemon.ts'
import { claimWorktree, commonGitDir, firstStep, gitAccess, loadJob, loadSentJob, needsRestore, openJobFor, pendingSettings, promoteQueued, queueEntries, rememberTarget, rememberedTarget, recordCommitRule, recordDelivery, recordedWorkspace, recordSettings, recordUnknownIfSending, removeQueueEntry, resolveWorkspace, saveJob, saveQueuedJob, settleJob, settleQueued, stateDir, storedJobs, threadRefusal, waitsInQueue, worktreeHolds, type Job, type Outcome, type QueueAccess, type QueuedJob, type RecordedSettings, type ResolvedWorkspace, type SentJob, type StoredJob, type StoredOutcome, type WrittenJob } from './job.ts'
import { recordLoaded } from './loaded.ts'
import { ancestorPids, ancestorProcesses, claudeSettingsSources, newestModeRecord, readClaudeAccess, SESSION_ID, type NewestModeRecord } from './mode.ts'
import { captureOutcome } from './outcome.ts'
import { nextStep, queuedAccess } from './queue.ts'
import { SendRefusedError, TargetClosedError, type SendAccess, type Target, type Transport, type TurnState } from './transport.ts'
import type { DrainReport, StoppedJob } from '../types/index.d.ts'

// A target is pi:<session id>, omp:<session id>, or a bare Codex thread id.
const agentOf = (target: string): Job['transport'] => target.startsWith('pi:') ? 'pi' : target.startsWith('omp:') ? 'omp' : 'codex'
const transportFor = (agent: Job['transport']): Transport => agent === 'codex' ? codexTransport : agentsTransport
// Where the person answers an approval.
const PANE: Record<Job['transport'], string> = { codex: 'Codex', pi: 'pi', omp: 'omp' }
const SESSION_NOUN: Record<Job['transport'], string> = { codex: 'thread', pi: 'session', omp: 'session' }
const LOST_POLLS_BEFORE_FAILING = 3
// Codex starts the turn that resumes an interrupted one within a second of ending it (0.02 to 0.97 s in six rollouts).
const INTERRUPTED_MS_BEFORE_FAILING = 5000
// About two minutes at the default 30-second interval: time for a person at the pane to answer before Claude tells them.
const APPROVAL_POLLS_BEFORE_STOPPING = 5
const WAITING_ON_APPROVAL_EXIT = 3
// The same span for a pi or omp brief that was handed over and has not appeared while its session reports nothing going.
const NOT_ADMITTED_POLLS_BEFORE_STOPPING = 5
const NOT_ADMITTED_EXIT = 4

// Ends the command with its own exit code, so a caller can tell this stop from a failure, which exits 1.
class StopError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.exitCode = exitCode
  }
}

const messageFor = (job: Omit<Job, 'message'>): string => {
  const step = firstStep(job)
  return [
    ...(step === null ? [] : [step]),
    `Claude handed you this part of the task and is building another part in parallel. Read ${job.briefCopy} in full. This is your share of the work. Build and check it. If anything in the brief is wrong or blocks your work, say so in your final message. This is job ${job.id}.`,
    // A thread in the folder above the worktree starts in the wrong repository.
    `Work only in ${job.worktree}; run every command and git command there.`,
  ].join('\n')
}

const label = (target: Target): string => target.readable
  ? `${target.id}  ${target.name ?? '(unnamed)'}  ${target.cwd}${target.preview === null ? '' : `  ${target.preview.split('\n', 1)[0]?.slice(0, 60) ?? ''}`}`
  : `${target.id}  (unreadable: ${target.reason})`

type FailedCheck = { check: 'codex' | 'pi/omp'; reason: string }
type Listing = { targets: Target[]; strays: StrayFile[]; failed: FailedCheck[] }

const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n', 1)[0] ?? ''

// error: why the job was given up, or null when abandon gave it up.
const abandonedWith = (error: string | null): Outcome => ({ kind: 'abandoned', finalMessage: null, error, changes: null, capturedAt: new Date().toISOString() })

// Every session of every agent. A check that fails is reported, so its sessions read as unknown, not absent.
const listEverything = async (): Promise<Listing> => {
  const [codex, agents] = await Promise.allSettled([codexTransport.targets(), listAgentSessions()])
  const failed: FailedCheck[] = []
  const targets: Target[] = []
  let strays: StrayFile[] = []
  if (codex.status === 'fulfilled') targets.push(...codex.value)
  else if (!(codex.reason instanceof NoDaemonError)) failed.push({ check: 'codex', reason: oneLine(codex.reason) })
  if (agents.status === 'fulfilled') {
    targets.push(...agents.value.targets)
    strays = agents.value.strays
  } else failed.push({ check: 'pi/omp', reason: oneLine(agents.reason) })
  return { targets, strays, failed }
}

const chooseTarget = async (given: string | undefined): Promise<string> => {
  if (given !== undefined) return given
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID
  const remembered = sessionId === undefined ? undefined : rememberedTarget(sessionId)
  if (remembered !== undefined) return remembered
  const listing = (await listEverything()).targets.map(target => `  ${label(target)}`).join('\n')
  throw new Error(sessionId === undefined
    ? `--target is required: CLAUDE_CODE_SESSION_ID is not set, so no target can be remembered. Loaded threads:\n${listing}`
    : `--target is required: no target is remembered for this Claude session. Loaded threads:\n${listing}`)
}

const describeSettings = (change: RecordedSettings): string => change.kind === 'unchanged'
  ? `Settings unchanged. ${change.reason}`
  : `Settings widened from ${JSON.stringify(change.prior)} to ${JSON.stringify(change.applied)}.${change.pending ? ` Restore pending because ${change.pending}` : change.restoredAt ? ' Settings restored.' : ''}`

// What a job's settings follow: a decision from Claude's permission mode, or why the thread keeps its own settings.
type JobAccess = SendAccess['decide']

const NO_MODE: JobAccess = { kind: 'unchanged', reason: 'No Claude permission mode is known for this send.' }

const refuseHeldWorktree = (worktree: string): void => {
  const open = openJobFor(worktree)
  if (open !== undefined) throw new Error(`worktree ${worktree} is held by job ${open.id}, which has no outcome yet; wait for it or run: abandon ${open.id}`)
}

// The folder the target's live session works in, checked to hold the job's workspace. A Codex thread's sandbox can let it
// create a worktree its folder does not hold, so a create job to one is checked when the job is sent, with the sandbox read.
const liveSessionCwd = async (workspace: ResolvedWorkspace, target: string): Promise<string> => {
  const agent = agentOf(target)
  const cwd = await transportFor(agent).liveCwd(target)
  if (agent === 'codex' && workspace.kind === 'create') return cwd
  const refusal = threadRefusal(workspace, target, cwd, undefined)
  if (refusal !== null) throw new Error(refusal)
  return cwd
}

// The agent reads its brief from this copy, so it holds the exact bytes that were validated.
const copyBrief = (id: string, text: string): string => {
  mkdirSync(join(stateDir(), 'jobs'), { recursive: true })
  const briefCopy = join(stateDir(), 'jobs', `${id}.brief.md`)
  writeFileSync(briefCopy, text)
  return briefCopy
}

// A job's record as it is first written for a send, before the settings check.
const sendingJob = (fields: Pick<Job, 'id' | 'target' | 'briefPath' | 'briefCopy' | 'sessionId'>, brief: Brief, workspace: ResolvedWorkspace): WrittenJob => {
  const job: Omit<Job, 'message'> = {
    ...fields, transport: agentOf(fields.target), ...recordedWorkspace(workspace), allowedPaths: brief.allowedPaths,
    sentAt: new Date().toISOString(), delivery: 'sending', outcome: null,
  }
  return { ...job, message: messageFor(job), settings: { kind: 'unchanged', reason: 'The send has not reached the settings check.' } }
}

// Claims the worktree of a job whose sending record is saved, and hands the job to its target. A refusal settles the job;
// a failure that leaves its delivery unknown is recorded so and thrown.
const deliver = async (job: WrittenJob, workspace: ResolvedWorkspace, cwd: string, decide: JobAccess): Promise<void> => {
  const { id, target, worktree } = job
  // The record exists before the claim, so a lock whose job has no record is a crashed send, not a live one.
  let holder: string | undefined
  try {
    holder = claimWorktree(worktree, id)
  } catch (claimError) {
    const error = `could not claim worktree ${worktree}: ${claimError instanceof Error ? claimError.message : String(claimError)}`
    settleJob(id, abandonedWith(error), 'refused')
    throw new Error(error, { cause: claimError })
  }
  if (holder !== undefined) {
    settleJob(id, abandonedWith(`worktree held by ${holder}`), 'refused')
    throw new Error(`worktree ${worktree} is held by job ${holder}, which has no outcome yet; wait for it or run: abandon ${holder}`)
  }
  const transport = transportFor(job.transport)
  try {
    const change = await transport.send(target, id, job.message, {
      decide,
      messageForSandbox: sandbox => {
        if (workspace.kind === 'create') {
          const refusal = threadRefusal(workspace, target, cwd, sandbox)
          if (refusal !== null) throw new SendRefusedError(refusal)
        }
        // Stated in every message: Codex keeps a thread's earlier messages word for word when it compacts, and a no-commit
        // note from an earlier job outlives the brief that set this job's rule.
        const access = gitAccess(cwd, sandbox, workspace.kind === 'create' ? workspace.commonDir : commonGitDir(worktree))
        const rule = {
          blocked: `Your sandbox cannot write ${access.git}. Do not commit. Leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`,
          writable: `Your sandbox can write ${access.git}: commit as the brief says. A no-commit note from an earlier job in this thread does not apply.`,
          unknown: `If your sandbox can write ${access.git}, commit as the brief says; a no-commit note from an earlier job in this thread does not apply. If it cannot, leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`,
        }[access.kind]
        const message = `${rule}\n\n${job.message}`
        recordCommitRule(id, message, access.kind === 'blocked' ? access.git : undefined)
        return message
      },
      beforeWiden: (prior, applied) => recordSettings(id, { kind: 'widened', prior, applied, restoredAt: null }),
    })
    if (change.kind === 'unchanged') recordSettings(id, change)
  } catch (sendError) {
    if (sendError instanceof TargetClosedError || sendError instanceof SendRefusedError) {
      recordSettings(id, current => current?.kind === 'widened' ? undefined : { kind: 'unchanged', reason: sendError.message })
      settleJob(id, abandonedWith(sendError.message), 'refused')
      throw sendError
    }
    // A failed send does not prove the daemon rejected the job; ask it once whether the job is there.
    const state = await transport.poll(target, id).catch(() => ({ kind: 'lost' as const }))
    if (state.kind === 'lost' || state.kind === 'closed') {
      recordDelivery(id, 'unknown')
      throw new Error(`delivery of job ${id} is unknown and it was not sent again; check it with: wait ${id}`, { cause: sendError })
    }
  }
  // Only here: a target refused above must not become the next send's default.
  if (job.sessionId !== null) rememberTarget(job.sessionId, target)
  recordDelivery(id, 'sent')
}

export const send = async (briefPath: string, givenTarget: string | undefined, accessFor: () => DecideAccess | null): Promise<void> => {
  const original = resolve(briefPath)
  // Read once: the copy the agent reads is these exact validated bytes.
  const text = readFileSync(original, 'utf8')
  const brief = parseBrief(text)
  const workspace = resolveWorkspace(brief.workspace)
  const decide = accessFor() ?? NO_MODE
  refuseHeldWorktree(workspace.worktree)
  const target = await chooseTarget(givenTarget)
  const cwd = await liveSessionCwd(workspace, target)
  const id = `errand-${randomUUID()}`
  const job = sendingJob({ id, target, briefPath: original, briefCopy: copyBrief(id, text), sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null }, brief, workspace)
  saveJob(job)
  await deliver(job, workspace, cwd, decide)
  const settings = loadSentJob(id).settings
  if (settings) console.error(oneLine(describeSettings(settings)))
  console.log(id)
}

const listed = (heading: string, lines: string[]): string => `${heading}:\n${lines.length === 0 ? '  none' : lines.map(line => `  ${line}`).join('\n')}`

export const settingsReport = (settings: RecordedSettings): string => {
  if (settings.kind === 'unchanged') return oneLine(describeSettings(settings))
  if (settings.droppedAt !== undefined) return 'Settings widened. Restore dropped. Set the prior settings by hand.'
  return settings.restoredAt === null ? 'Settings widened and not yet restored.' : 'Settings widened and restored.'
}

const render = (job: StoredJob, outcome: StoredOutcome): string => [
  `Job: ${job.id}`,
  `Outcome: ${outcome.kind}`,
  ...(outcome.error === null ? [] : [`Error: ${outcome.error}`]),
  ...(outcome.userIntervened === true ? ['Person typed into the session during the run: yes'] : []),
  ...(outcome.resumedAfterRestart === true ? ['Resumed after a Codex server restart: yes'] : []),
  ...(job.delivery !== 'queued' && job.settings ? [settingsReport(job.settings)] : []),
  outcome.finalMessage === null ? 'Final answer: none (the turn had no final answer)' : `Final answer:\n${outcome.finalMessage}`,
  ...(outcome.changes === null ? [] : [
    listed('Commits', outcome.changes.commits),
    listed('Outside allow-list', outcome.changes.outsideAllowList),
    ...(outcome.changes.broughtIn === undefined ? [] : [listed(`Brought in from ${outcome.changes.broughtIn.from} at ${outcome.changes.broughtIn.commit}, not counted against the allow-list`, outcome.changes.broughtIn.paths)]),
    listed('Modified before this job', outcome.changes.modifiedBefore),
    `Uncommitted changes: ${outcome.changes.uncommitted ? 'yes' : 'no'}`,
    ...(job.delivery === 'queued' || job.blockedGitDir === undefined ? [] : [`The agent could not commit because its sandbox cannot write ${job.blockedGitDir}. Commit the changes as listed in the final answer.`]),
  ]),
].join('\n')

// Puts back the settings the job widened, then takes its outcome. A failed restore is returned with the outcome, not thrown.
const restoreThenCapture = async (job: SentJob, capture: () => StoredOutcome): Promise<{ outcome: StoredOutcome; restoreFailure: Error | null }> => {
  const restoreFailure = await restoreSettings(job).then(() => null, (error: unknown) =>
    error instanceof Error ? error : new Error(String(error)))
  try {
    return { outcome: capture(), restoreFailure }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${restoreFailure ? restoreFailure.message + '. ' : ''}thread ${job.target} job ${job.id} could not capture the outcome. ${reason}`)
  }
}

const reportOutcome = async (job: SentJob, capture: () => StoredOutcome): Promise<void> => {
  const { outcome, restoreFailure } = await restoreThenCapture(job, capture)
  console.log(render(loadJob(job.id), outcome))
  if (restoreFailure) throw restoreFailure
}

// Another waiter, a drain or abandon may have settled the job meanwhile; the stored outcome wins.
const storeOutcome = (id: string, captured: Outcome): StoredOutcome => {
  const stored = settleJob(id, captured, 'sent') ? captured : loadSentJob(id).outcome
  if (stored === null) throw new Error(`job ${id} has no outcome after settling`)
  return stored
}

// How to take the outcome of a job whose poll reads state, when that state ends the job at once; null for any other.
const finishedOutcome = (job: SentJob, state: TurnState): (() => Outcome) | null => {
  if (state.kind === 'ended') return () => captureOutcome(job, state)
  // The job never ran, so there are no changes to report and no worktree it was to create.
  if (state.kind === 'dropped') return () => ({ kind: 'failed', finalMessage: null, error: state.reason, changes: null, capturedAt: new Date().toISOString() })
  return null
}

const wait = async (id: string, intervalSeconds: number, timeoutMinutes: number): Promise<void> => {
  const deadline = Date.now() + timeoutMinutes * 60_000
  const pause = () => new Promise(resolvePause => setTimeout(resolvePause, intervalSeconds * 1000))
  let stored = loadJob(id)
  if (waitsInQueue(stored)) {
    console.log(`Job ${id} is queued behind job ${stored.after}.`)
    // Until a drain has handed it over: its agent reads a job still being handed over as lost.
    while (stored.outcome === null && (stored.delivery === 'queued' || stored.delivery === 'sending')) {
      if (Date.now() > deadline) return console.log(`Job: ${id}\n${stored.delivery === 'queued' ? 'still queued' : 'still running'}`)
      await pause()
      stored = loadJob(id)
    }
  }
  // Settled before it was sent, so nothing ran and no settings changed.
  if (stored.delivery === 'queued') {
    const { outcome } = stored
    if (outcome === null) throw new Error(`job ${id} is still queued after waiting for it to leave the queue`)
    return console.log(render(stored, outcome))
  }
  const job = stored
  const transport = transportFor(job.transport)
  let lostPolls = 0
  let interruptedSince: number | null = null
  let approvalPolls = 0
  let approvalAnnounced = false
  let notAdmittedPolls = 0
  let notAdmittedAnnounced = false
  let backgroundJobAnnounced = false
  const settle = (capture: () => Outcome): Promise<void> => reportOutcome(job, () => storeOutcome(id, capture()))
  for (;;) {
    // An outcome stored meanwhile wins over what the session shows: abandon's, or a drain's that could not hand the job over.
    const current = loadSentJob(id)
    const { outcome } = current
    if (outcome !== null) return reportOutcome(current, () => outcome)
    const state = await transport.poll(job.target, id)
    const finished = finishedOutcome(job, state)
    if (finished !== null) return settle(finished)
    if (state.kind === 'closed') throw new Error(`job ${id} has not started and ${state.reason}`)
    interruptedSince = state.kind === 'interrupted' ? interruptedSince ?? Date.now() : null
    if (state.kind === 'interrupted' && interruptedSince !== null && Date.now() - interruptedSince >= INTERRUPTED_MS_BEFORE_FAILING) return settle(() => captureOutcome(job, state.ended))
    lostPolls = state.kind === 'lost' ? lostPolls + 1 : 0
    if (lostPolls >= LOST_POLLS_BEFORE_FAILING) throw new Error(`job ${id} is in neither the queue nor the turns of ${job.target} on ${LOST_POLLS_BEFORE_FAILING} polls in a row`)
    approvalPolls = state.kind === 'waitingOnApproval' ? approvalPolls + 1 : 0
    if (state.kind === 'waitingOnApproval' && !approvalAnnounced) {
      approvalAnnounced = true
      console.log(`Job ${id} is waiting on an approval in the agent's pane.`)
    }
    if (approvalPolls >= APPROVAL_POLLS_BEFORE_STOPPING) {
      throw new StopError(`job ${id} has waited on an approval in ${SESSION_NOUN[job.transport]} ${job.target} for ${APPROVAL_POLLS_BEFORE_STOPPING} polls in a row; the person must answer it in that ${PANE[job.transport]} pane. The job is still open, so running wait ${id} again after that is safe`, WAITING_ON_APPROVAL_EXIT)
    }
    notAdmittedPolls = state.kind === 'notAdmitted' ? notAdmittedPolls + 1 : 0
    if (state.kind === 'notAdmitted' && !notAdmittedAnnounced) {
      notAdmittedAnnounced = true
      console.log(`Job ${id} was handed to the session at ${state.dispatchedAt} and has not appeared in it yet.`)
    }
    if (notAdmittedPolls >= NOT_ADMITTED_POLLS_BEFORE_STOPPING) {
      throw new StopError(`job ${id}: the brief has not appeared in ${SESSION_NOUN[job.transport]} ${job.target} for ${NOT_ADMITTED_POLLS_BEFORE_STOPPING} polls in a row, and that session reports nothing going; look at that ${PANE[job.transport]} pane. The job is still open: run wait ${id} again, or abandon ${id} if it will never run`, NOT_ADMITTED_EXIT)
    }
    if (state.kind === 'queuedBehindBackgroundJob' && !backgroundJobAnnounced) {
      backgroundJobAnnounced = true
      console.log(`Job ${id} is queued behind a background job in ${SESSION_NOUN[job.transport]} ${job.target}; it starts when that job's result ends the run, or, if the job is killed, after the next run in that pane.`)
    }
    if (Date.now() > deadline) return console.log(`Job: ${id}\nstill running`)
    await pause()
  }
}

const abandon = async (id: string): Promise<void> => {
  if (loadJob(id).delivery === 'queued') {
    if (settleQueued(id, abandonedWith(null))) return console.log(`Job ${id} abandoned before it was sent.`)
    const settled = loadJob(id)
    if (settled.delivery === 'queued') throw new Error(`job ${id} already has outcome ${settled.outcome?.kind ?? 'none'}`)
  }
  const job = loadSentJob(id)
  if (!settleJob(id, abandonedWith(null), 'unknown')) {
    const settled = loadSentJob(id)
    if (!needsRestore(settled.settings)) throw new Error(`job ${id} already has outcome ${settled.outcome?.kind ?? 'none'}`)
    await restoreSettings(settled, 'finalAttempt')
    const { target, settings } = loadSentJob(id)
    if (settings?.kind !== 'widened' || needsRestore(settings)) {
      throw new Error(`thread ${target} job ${id} has unexpected settings ${JSON.stringify(settings)}`)
    }
    if (settings.droppedAt !== undefined) {
      console.log(`Dropped the restore for thread ${target} job ${id} because ${settings.dropReason}.`)
      console.log(`Set these settings by hand in thread ${target}.`)
      console.log(JSON.stringify(settings.prior))
    } else {
      console.log(`Restored settings for thread ${target} job ${id}.`)
    }
    return
  }
  await transportFor(job.transport).abandon(job.target, id)
  try {
    await restoreSettings(loadSentJob(id))
  } finally {
    console.log(`Job ${id} abandoned; worktree ${job.worktree} is free. The agent was not stopped.`)
  }
}

// Settles a sent job whose poll shows its turn over for good, through the steps wait takes, and returns its record as it now
// stands. interrupted and lost are left to wait, whose rules for them take more than one poll.
const settleIfOver = async (job: SentJob): Promise<StoredJob> => {
  const capture = finishedOutcome(job, await transportFor(job.transport).poll(job.target, job.id))
  if (capture !== null) {
    const { restoreFailure } = await restoreThenCapture(job, () => storeOutcome(job.id, capture()))
    // The outcome is stored all the same, and the record keeps the restore pending for wait to report.
    if (restoreFailure !== null) console.error(`claude-errands: ${oneLine(restoreFailure)}`)
  }
  return loadJob(job.id)
}

// Sends a queued job through send's own steps. The slow checks come first; then the sending record replaces the queued one
// in one write, made only while the job still waits, so of two drains one sends it and the other stops there. Claude's mode
// is read after the slow checks, so a mode Claude switched to meanwhile is the one the job goes out under.
const promote = async (queued: QueuedJob): Promise<void> => {
  const brief = parseBrief(readFileSync(queued.briefCopy, 'utf8'))
  const workspace = resolveWorkspace(brief.workspace)
  refuseHeldWorktree(workspace.worktree)
  const cwd = await liveSessionCwd(workspace, queued.target)
  const { id, target, briefPath, briefCopy, sessionId } = queued
  const job = sendingJob({ id, target, briefPath, briefCopy, sessionId }, brief, workspace)
  const newest = newestModeRecord(sessionId)
  if (heldInPlanMode(newest)) return
  if (!promoteQueued(job)) return
  try {
    await deliver(job, workspace, cwd, queuedAccess(queued, newest))
  } catch (error) {
    throw new HandOverFailed(error instanceof Error ? error.message : String(error), { cause: error })
  }
  // A job deliver threw for keeps its entry until the next drain finds it no longer waits.
  removeQueueEntry(id)
}

// What promote throws when deliver fails after this run wrote the job's sending record. send's own steps record a refusal or an
// unknown delivery; a step that fails outside them leaves the record sending. cause: the error deliver threw.
class HandOverFailed extends Error {}

// Held until Claude leaves plan mode, as send hands no work over in it.
const heldInPlanMode = (newest: NewestModeRecord): boolean => newest.kind === 'found' && newest.record.mode === 'plan'

// A StoppedJob's reason is nextStep's error for a cancelled job, and the error the send threw for any other.
const stoppedJob = (job: QueuedJob, kind: StoppedJob['kind'], reason: string): StoppedJob =>
  ({ id: job.id, target: job.target, after: job.after, briefPath: job.briefPath, kind, reason })

const reportJobError = (id: string, error: unknown): void => console.error(`claude-errands: job ${id}: ${oneLine(error)}`)

// How a queued job whose hand-over this run began stands once deliver threw: refused when deliver settled it so, unknown when its
// target may hold it. null for any other record, such as one abandon settled meanwhile. A record deliver left sending is
// recorded unknown, so wait reads it as any hand-over whose result is unknown; when that write fails the error goes on stderr
// and the job still counts as unknown.
const stoppedInDelivery = (id: string): 'refused' | 'unknown' | null => {
  const leftSending = (record: StoredJob): boolean => record.delivery === 'sending' && record.outcome === null
  if (leftSending(loadJob(id))) {
    try {
      recordUnknownIfSending(id)
    } catch (error) {
      reportJobError(id, error)
    }
  }
  const record = loadJob(id)
  if (record.delivery === 'refused') return 'refused'
  if ((record.delivery === 'unknown' || leftSending(record)) && record.outcome === null) return 'unknown'
  return null
}

// Leaves, cancels or sends one queued job by how the job before it ended, and returns it when this run took it out of the
// queue without handing it over. A failure to settle the job before it leaves this one queued for the next drain; a failure
// to send it settles it with the error, so wait reports it, and goes on stderr.
const drainOne = async (job: QueuedJob): Promise<StoppedJob | null> => {
  const before = loadJob(job.after)
  const predecessor = before.delivery !== 'queued' && before.outcome === null ? await settleIfOver(before) : before
  const step = nextStep(predecessor)
  if (step.kind === 'wait') return null
  // A job abandon or another drain settled first is not this run's to report.
  if (step.kind === 'cancel') return settleQueued(job.id, abandonedWith(step.error)) ? stoppedJob(job, 'cancelled', step.error) : null
  // Checked here too, so a drain in plan mode skips the slow checks.
  if (heldInPlanMode(newestModeRecord(job.sessionId))) return null
  try {
    await promote(job)
    return null
  } catch (error) {
    const handedOver = error instanceof HandOverFailed
    const failure = handedOver ? error.cause : error
    const reason = failure instanceof Error ? failure.message : String(failure)
    // Before this run wrote its sending record, the job is this run's to report only while it still waits: a job another drain
    // took is that drain's, and one abandon settled is nobody's. After it, the record says how the hand-over failed.
    const settledHere = !handedOver && settleQueued(job.id, abandonedWith(reason))
    reportJobError(job.id, failure)
    const kind = handedOver ? stoppedInDelivery(job.id) : settledHere ? 'refused' : null
    return kind === null ? null : stoppedJob(job, kind, reason)
  }
}

// Whether the Claude process that started this command queued the job. The mod starts drain and nearby, so that process is
// their parent, and a job with any other Claude pid is not theirs, decided without running ps. A process with the parent's pid
// that started after the job was queued took the pid of the Claude process that queued it, which has exited. ps, run at most
// once per command, gives start times to the second, so only a later second counts.
const queuedByParentClaude = (): ((job: QueuedJob) => boolean) => {
  let ancestors: { pid: number; startedAt: Date }[] | undefined
  return job => job.claudePid === process.ppid && (ancestors ??= ancestorProcesses())
    .some(({ pid, startedAt }) => pid === job.claudePid && startedAt.getTime() <= Date.parse(job.queuedAt))
}

const printReport = (report: DrainReport): void => console.log(JSON.stringify(report))

// Drains the queued jobs of the Claude process that started this command from its mod, and prints how many of them are
// still queued and the ones this run took out of the queue unsent. A job that fails does not stop the others.
const drain = async (): Promise<void> => {
  const entries = queueEntries()
  if (entries.length === 0) return printReport({ queued: 0, stopped: [] })
  const queuedHere = queuedByParentClaude()
  // Each job is decided against the queue as this run found it, so a job settled now moves the one behind it on the next run.
  const queuedAtStart = new Set(entries)
  // Entries whose record could not be read, reported once and left out of the count: no process is known to hold them.
  const unreadable = new Set<string>()
  const stopped: StoppedJob[] = []
  for (const id of entries) {
    let job: StoredJob
    try {
      job = loadJob(id)
    } catch (error) {
      unreadable.add(id)
      reportJobError(id, error)
      continue
    }
    // Outside the job's own failures: when ps cannot run, drain itself fails, once.
    const ownWaiting = waitsInQueue(job) && queuedHere(job)
    try {
      // The job left the queue in a run that ended before it removed the entry.
      if (!waitsInQueue(job)) removeQueueEntry(id)
      else if (ownWaiting && !queuedAtStart.has(job.after)) {
        const ended = await drainOne(job)
        if (ended !== null) stopped.push(ended)
      }
    } catch (error) {
      reportJobError(id, error)
    }
  }
  const queued = queueEntries().filter(id => !unreadable.has(id)).map(id => loadJob(id))
    .filter(job => waitsInQueue(job) && queuedHere(job)).length
  printReport({ queued, stopped })
}

// The Claude process this command runs under, from the session's newest mode record at any age. Its drain alone sends the job.
const queuingClaude = (sessionId: string): number => {
  const newest = newestModeRecord(sessionId)
  if (newest.kind === 'missing') {
    throw new Error(`send --after needs the permission mode record Claude Code's hook writes, which names the Claude process that sends the job; ${newest.reason}`)
  }
  const { claudePid } = newest.record
  if (!ancestorPids().includes(claudePid)) {
    throw new Error(`the newest permission mode record of session ${sessionId} names process ${claudePid}, which this command does not run under; a queued job goes out only from the Claude Code process that queued it`)
  }
  return claudePid
}

// Claude's mode as send reads it, kept with the queued job for the settings it is sent with. Plan mode refuses, as send does.
const queueAccess = (sessionId: string): QueueAccess => {
  const access = readClaudeAccess(sessionId, new Date(), claudeSettingsSources())
  if (access.kind === 'unknown') return access
  if (access.mode === 'plan') throw new Error(PLAN_MODE_REFUSAL)
  return { kind: 'known', mode: access.mode, networkAllowed: access.networkAllowed }
}

// Records a job to go to the target of the job named by after, once that job ends completed with nothing outside its
// allow-list. A job whose recorded outcome is any other is refused, as drain would cancel the job behind it unsent. Beyond
// that only the brief is checked now: the workspace, the target, the worktree claim and the baseline wait for the send, as the
// job before may be the one that creates the worktree.
const queue = (briefPath: string, after: string): void => {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID
  if (sessionId === undefined) throw new Error('send --after needs CLAUDE_CODE_SESSION_ID, which Claude Code sets: a queued job goes out from the Claude Code process that queued it')
  const claudePid = queuingClaude(sessionId)
  const original = resolve(briefPath)
  // Read once: the copy the agent reads is these exact validated bytes.
  const text = readFileSync(original, 'utf8')
  parseBrief(text)
  const access = queueAccess(sessionId)
  const predecessor = loadJob(after)
  const step = nextStep(predecessor)
  if (step.kind === 'cancel') throw new Error(`a job queued behind ${after} would never go out, so nothing was queued: ${step.error}`)
  const { transport, target } = predecessor
  const id = `errand-${randomUUID()}`
  saveQueuedJob({
    id, transport, target, briefPath: original, briefCopy: copyBrief(id, text), sessionId,
    delivery: 'queued', after, queuedAt: new Date().toISOString(), claudePid, access, outcome: null,
  })
  console.log(id)
}

const positiveNumber = (name: string, text: string): number => {
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number, got ${JSON.stringify(text)}`)
  return value
}

// What nearby prints for an idle session: the calling Claude session's jobs to it. open counts the queued ones still waiting and
// the sent ones with no outcome (sending, sent, unknown); last is the id of the newest one in any state, null for none.
type JobsFromClaude = { open: number; last: string | null }

// One job of the calling Claude session: at is when it was sent or queued, in ms since the epoch.
type ClaudeJob = { id: string; target: string; at: number; open: boolean }

// The jobs to targets that are the Claude session's: a queued one still waiting that the Claude process that started this
// command queued, the rule drain sends by, and one sent from the session. ps runs only when a queued job to a target waits that
// a process with the parent's pid queued.
const jobsFromClaude = (sessionId: string, targets: Set<string>): ClaudeJob[] => {
  const queuedHere = queuedByParentClaude()
  const fromClaude = (job: StoredJob): boolean => job.delivery === 'queued'
    ? waitsInQueue(job) && queuedHere(job)
    : job.sessionId === sessionId
  return storedJobs().filter(job => targets.has(job.target) && fromClaude(job))
    .map(job => ({ id: job.id, target: job.target, at: Date.parse(job.delivery === 'queued' ? job.queuedAt : job.sentAt), open: job.outcome === null }))
}

const jobsTo = (jobs: ClaudeJob[], target: string): JobsFromClaude => {
  const own = jobs.filter(job => job.target === target).sort((a, b) => b.at - a.at)
  return { open: own.filter(job => job.open).length, last: own[0]?.id ?? null }
}

// How nearby reports: the exit code alone, or the JSON listing with the jobs the Claude session sessionId has sent or queued.
type NearbyOutput = { kind: 'quiet' } | { kind: 'json'; sessionId: string }

// Lists readable sessions working in dir or below it as JSON, with the checks that failed, or signals their presence with a quiet exit code.
const nearby = async (dir: string, output: NearbyOutput): Promise<void> => {
  const root = realpathSync(dir)
  const { targets, failed } = await listEverything()
  const sessions = targets.flatMap(target => target.readable && worktreeHolds(root, target.cwd)
    ? [{ agent: target.agent, id: target.id, name: target.name, cwd: target.cwd, relativeCwd: relative(root, realpathSync(target.cwd)) || '.', status: target.status, turnStartedAt: target.turnStartedAt }]
    : [])
  sessions.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  if (output.kind === 'quiet') {
    process.exitCode = sessions.length > 0 ? 0 : failed.length > 0 ? 1 : 2
    return
  }
  const idle = new Set(sessions.flatMap(session => session.status === 'idle' ? [session.id] : []))
  // The job records are read only beside an idle session: the mod's reminder looks at no other.
  const jobs = idle.size === 0 ? [] : jobsFromClaude(output.sessionId, idle)
  const listed = sessions.map(session => ({ ...session, jobs: session.status === 'idle' ? jobsTo(jobs, session.id) : null }))
  console.log(JSON.stringify({ sessions: listed, failed }))
}

const claudeSessionId = (text: string): string => {
  if (!SESSION_ID.test(text)) throw new Error(`--session ${JSON.stringify(text)} is not a Claude session id`)
  return text
}

const targets = async (): Promise<void> => {
  const listing = await listEverything()
  for (const target of listing.targets) console.log(label(target))
  for (const stray of listing.strays) console.log(`${stray.path}  (unreadable: ${stray.reason})`)
  for (const job of pendingSettings()) {
    try {
      await restoreSettings(job, 'targets')
    } catch (error) {
      console.error(`claude-errands: ${oneLine(error)}`)
      process.exitCode = 1
    }
  }
  if (listing.failed.length === 0) return
  for (const { check, reason } of listing.failed) console.error(`claude-errands: the ${check} check failed: ${reason}`)
  process.exitCode = 1
}

// What setup-pi did for one agent; a refusal leaves the path alone and fails the command.
type Installed = { kind: 'linked' | 'unchanged' | 'skipped' | 'refused'; message: string }

const EXTENSION_SUFFIX = '/pi/claude-errands.ts'

const installFor = (agent: 'pi' | 'omp', extension: string): Installed => {
  const agentDir = join(homedir(), `.${agent}`, 'agent')
  const agentStat = statSync(agentDir, { throwIfNoEntry: false })
  if (agentStat === undefined) return { kind: 'skipped', message: `${agent}: skipped, ${agentDir} does not exist` }
  if (!agentStat.isDirectory()) return { kind: 'refused', message: `${agent}: ${agentDir} is not a directory` }
  mkdirSync(join(agentDir, 'extensions'), { recursive: true })
  const link = join(agentDir, 'extensions', 'claude-errands.ts')
  const existing = lstatSync(link, { throwIfNoEntry: false })
  if (existing === undefined) {
    symlinkSync(extension, link)
    return { kind: 'linked', message: `${agent}: linked ${link} to ${extension}` }
  }
  if (!existing.isSymbolicLink()) {
    return { kind: 'refused', message: `${agent}: ${link} is a ${existing.isDirectory() ? 'directory' : 'file'} that setup-pi did not create; move it away and run setup-pi again` }
  }
  const current = readlinkSync(link)
  if (current === extension) return { kind: 'unchanged', message: `${agent}: ${link} already links to ${extension}` }
  // A link to another copy of this plugin's extension is setup-pi's own, from an install at another path.
  if (!current.endsWith(EXTENSION_SUFFIX)) {
    return { kind: 'refused', message: `${agent}: ${link} is a symlink to ${current} that setup-pi did not create; move it away and run setup-pi again` }
  }
  rmSync(link)
  symlinkSync(extension, link)
  return { kind: 'linked', message: `${agent}: replaced ${link}, which linked to ${current}, with a link to ${extension}` }
}

// Links this plugin's extension into each installed agent's extension folder.
const setupPi = (): void => {
  const extension = resolve(import.meta.dirname, '..', 'pi', 'claude-errands.ts')
  const results = (['pi', 'omp'] as const).map(agent => installFor(agent, extension))
  for (const result of results) {
    if (result.kind === 'refused') console.error(`claude-errands: ${result.message}`)
    else console.log(result.message)
  }
  if (results.some(result => result.kind === 'linked')) console.log('Run /reload in each open pi session and restart each open omp session to load the extension.')
  if (results.some(result => result.kind === 'refused')) process.exitCode = 1
}

const PLAN_MODE_REFUSAL = 'Claude is in plan mode, so send hands no work to an agent. Leave plan mode, then send again.'

// The settings a job may widen its thread to, from the permission mode Claude's hook recorded for the Bash call running this
// send; null when that mode is not known. Plan mode throws, before send records anything.
const claudeAccess = (): DecideAccess | null => {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID
  if (sessionId === undefined) return null
  const access = readClaudeAccess(sessionId, new Date(), claudeSettingsSources())
  if (access.kind === 'unknown') return null
  if (access.mode === 'plan') throw new Error(PLAN_MODE_REFUSAL)
  return decideAccess(access.mode, { networkAllowed: access.networkAllowed })
}

const USAGE = 'usage: cli.ts send <brief> [--target <id> | --after <jobId>] | wait <jobId> [--interval <seconds>] [--timeout <minutes>] | targets | nearby <dir> (--session <claudeSessionId> | --quiet) | abandon <jobId> | drain | loaded | setup-pi'

const jobIdPattern = /^(?:errand|relay)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

const requireJobId = (id: string): void => {
  if (!jobIdPattern.test(id)) throw new Error(`invalid job id ${JSON.stringify(id)}. Expected errand-<uuid> or relay-<uuid> with lowercase hexadecimal digits in 8-4-4-4-12 form.`)
}

const main = async (): Promise<void> => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: 'string' }, after: { type: 'string' }, interval: { type: 'string', default: '30' }, timeout: { type: 'string', default: '110' },
      quiet: { type: 'boolean' }, session: { type: 'string' },
    },
  })
  const [command, argument, ...extra] = positionals
  if (extra.length > 0 || ((values.quiet !== undefined || values.session !== undefined) && command !== 'nearby')) throw new Error(USAGE)
  // A queued job goes to the target of the job it follows.
  if (values.after !== undefined && (command !== 'send' || values.target !== undefined)) throw new Error(USAGE)
  if (command === 'targets' && argument === undefined) return targets()
  if (command === 'setup-pi' && argument === undefined) return setupPi()
  if (command === 'drain' && argument === undefined) return drain()
  if (command === 'loaded' && process.argv.length === 3) return recordLoaded(resolve(import.meta.dirname, '..'), process.ppid, new Date())
  if (argument === undefined) throw new Error(USAGE)
  if (command === 'send' && values.after !== undefined) {
    requireJobId(values.after)
    return queue(argument, values.after)
  }
  if (command === 'send') return send(argument, values.target, claudeAccess)
  if (command === 'wait' || command === 'abandon') requireJobId(argument)
  if (command === 'wait') return wait(argument, positiveNumber('interval', values.interval), positiveNumber('timeout', values.timeout))
  if (command === 'abandon') return abandon(argument)
  if (command === 'nearby' && values.quiet === true && values.session === undefined) return nearby(argument, { kind: 'quiet' })
  if (command === 'nearby' && values.quiet === undefined && values.session !== undefined) return nearby(argument, { kind: 'json', sessionId: claudeSessionId(values.session) })
  throw new Error(USAGE)
}

if (import.meta.main) main().catch((error: unknown) => {
  const cause = error instanceof Error && error.cause instanceof Error ? `\ncaused by: ${error.cause.message}` : ''
  console.error(`claude-errands: ${error instanceof Error ? error.message : String(error)}${cause}`)
  process.exit(error instanceof StopError ? error.exitCode : 1)
})
