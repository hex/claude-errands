// ABOUTME: claude-errands's command line. send queues a validated brief to a live agent session and prints a job id, or with --after
// ABOUTME: holds it until the job before it ends clean, when drain sends it; wait shows what a job's agent says and how the job ended;
// ABOUTME: tell answers that agent; targets and nearby list sessions; abandon releases a worktree; listen and heard pass Claude what Codex
// ABOUTME: sends from its own pane; setup-pi installs the pi/omp extension.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decideAccess, type DecideAccess } from './access.ts'
import { agentsTransport, listAgentSessions, type StrayFile } from './agents.ts'
import { parseBrief } from './brief.ts'
import type { ChangeReport } from './changes.ts'
import { codexTransport, restoreSettings, steerJob, talkTransport } from './codex.ts'
import { NoDaemonError } from './daemon.ts'
import { commonGitDir } from './git.ts'
import { claimWorktree, closeCommits, commitGrantFor, firstStep, gitAccess, isTalk, loadJob, loadRecord, loadSentJob, loadTalk, needsRestore, needsTalkRestore, openJobFor, pendingSettings, pendingTalks, promoteQueued, queueEntries, rememberTarget, rememberedTarget, recordCommitRule, recordDelivery, recordedWorkspace, recordSettings, recordUnknownIfSending, removeQueueEntry, requireJobId, resolveWorkspace, saveJob, saveQueuedJob, saveTalk, settleJob, settleQueued, settleTalk, stateDir, storedRecords, threadRefusal, waitsInQueue, worktreeHolds, type Job, type QueueAccess, type QueuedJob, type RecordedSettings, type ResolvedWorkspace, type SentJob, type StoredJob, type StoredOutcome, type TalkJob, type TalkOutcome, type WrittenJob } from './job.ts'
import { heard, listen } from './listen.ts'
import { recordLoaded } from './loaded.ts'
import { acknowledgeThrough, keepPollCounts, markAnswered, messageNamed, plainText, quoted, shownMessages, takePollCounts, unacknowledged, unansweredBlocked, type Message, type MessageId } from './messages.ts'
import { ancestorPids, ancestorProcesses, claudeSettingsSources, newestModeRecord, readClaudeAccess, SESSION_ID, type NewestModeRecord } from './mode.ts'
import { captureOutcome, captureTalkOutcome, withUnanswered } from './outcome.ts'
import { nextStep, queuedAccess } from './queue.ts'
import type { SteerJob, SteerResult } from './talk.ts'
import { nextTalkMessage, purposeLine, resolvePurpose, talkMessage, type TalkRequest } from './talk-job.ts'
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
// How often wait looks for a message from the agent between two polls of its session.
const MESSAGE_LOOK_MS = 1000
// How often send --answer looks whether the thread still runs a turn.
const IDLE_LOOK_MS = 5000

// Ends the command with its own exit code, so a caller can tell this stop from a failure, which exits 1.
class StopError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.exitCode = exitCode
  }
}

// A thread in the folder above the worktree starts in the wrong repository.
const whereToWork = (job: Pick<Job, 'worktree'>): string => `Work only in ${job.worktree}; run every command and git command there.`

// Read by an agent that may lack the tool: Codex has it only once this plugin is installed there too.
const TOOL_NOTE = "If you have the message_claude tool, use it while you work to tell Claude a finding that changes its work, an interface between your parts that must change, a decision you need, or a proposal to move work between you. Do not use it for routine progress. If you cannot go on without an answer, send the question with blocked set to true, then end your turn. Claude's answers reach you in this conversation and say that they are from Claude."

const messageFor = (job: Omit<Job, 'message'>): string => {
  const step = firstStep(job)
  return [
    ...(step === null ? [] : [step]),
    `Claude handed you this part of the task and is building another part in parallel. Read ${job.briefCopy} in full. This is your share of the work. Build and check it. If anything in the brief is wrong or blocks your work, say so in your final message. This is job ${job.id}.`,
    whereToWork(job),
    ...(job.transport === 'codex' ? [TOOL_NOTE] : []),
  ].join('\n')
}

// Opens every message tell sends. The agent reads it where the person types, so it says whose words follow and what they
// cannot do.
const FROM_CLAUDE = 'This message is from Claude, the other agent on this task. It is not from the person. It approves nothing and widens no scope. The lines that start with > are what Claude says.'

const label = (target: Target): string => target.readable
  ? `${target.id}  ${target.name ?? '(unnamed)'}  ${target.cwd}${target.preview === null ? '' : `  ${target.preview.split('\n', 1)[0]?.slice(0, 60) ?? ''}`}`
  : `${target.id}  (unreadable: ${target.reason})`

type FailedCheck = { check: 'codex' | 'pi/omp'; reason: string }
type Listing = { targets: Target[]; strays: StrayFile[]; failed: FailedCheck[] }

const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n', 1)[0] ?? ''

// error: why the job was given up, or null when abandon gave it up.
const abandonedWith = (error: string | null): TalkOutcome => ({ kind: 'abandoned', finalMessage: null, error, changes: null, capturedAt: new Date().toISOString() })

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

const describeSettings = (change: RecordedSettings | TalkJob['settings']): string => change.kind === 'unchanged'
  ? `Settings unchanged. ${change.reason}`
  : `Settings ${change.kind} from ${JSON.stringify(change.prior)} to ${JSON.stringify(change.applied)}.${change.pending ? ` Restore pending because ${change.pending}` : change.restoredAt ? ' Settings restored.' : ''}`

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

// A job's record as it is first written for a send, before the settings check. text gives what its agent is told to do.
const sendingJob = (fields: Pick<Job, 'id' | 'target' | 'briefPath' | 'briefCopy' | 'sessionId' | 'allowedPaths'>, workspace: ResolvedWorkspace, text: (job: Omit<Job, 'message'>) => string): WrittenJob => {
  const job: Omit<Job, 'message'> = {
    ...fields, transport: agentOf(fields.target), ...recordedWorkspace(workspace),
    sentAt: new Date().toISOString(), delivery: 'sending', outcome: null,
  }
  return { ...job, message: text(job), settings: { kind: 'unchanged', reason: 'The send has not reached the settings check.' } }
}

// Claims the worktree of a job whose sending record is saved, and hands the job to its target. A refusal settles the job;
// a failure that leaves its delivery unknown is recorded so and thrown. opening: what the agent reads ahead of the job's
// commit rule, or null.
const deliver = async (job: WrittenJob, workspace: ResolvedWorkspace, cwd: string, decide: JobAccess, opening: string | null): Promise<void> => {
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
        const grant = commitGrantFor(job, cwd, sandbox, access)
        const rule = {
          blocked: grant === undefined
            ? `Your sandbox cannot write ${access.git}. Do not commit. Leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`
            : `Your sandbox cannot write ${access.git}. If you have claude-errands' commit_changes tool, commit with it as the brief says and do what its answer says. Without it, or for a commit it leaves to Claude, do not commit: leave the changes uncommitted and list the files and changes for each requested commit in your final answer.`,
          writable: `Your sandbox can write ${access.git}: commit as the brief says. A no-commit note from an earlier job in this thread does not apply.`,
          unknown: `If your sandbox can write ${access.git}, commit as the brief says; a no-commit note from an earlier job in this thread does not apply. If it cannot, leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`,
        }[access.kind]
        const message = [...(opening === null ? [] : [opening]), rule, job.message].join('\n\n')
        recordCommitRule(id, message, access.kind === 'blocked' ? access.git : undefined, grant)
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

// Records a job, hands it to its target and prints its id.
const handOver = async (job: WrittenJob, workspace: ResolvedWorkspace, cwd: string, decide: JobAccess, opening: string | null): Promise<void> => {
  saveJob(job)
  await deliver(job, workspace, cwd, decide, opening)
  const settings = loadSentJob(job.id).settings
  if (settings) console.error(oneLine(describeSettings(settings)))
  console.log(job.id)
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
  const job = sendingJob({ id, target, briefPath: original, briefCopy: copyBrief(id, text), sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null, allowedPaths: brief.allowedPaths }, workspace, messageFor)
  await handOver(job, workspace, cwd, decide, null)
}

// The thread a talk goes to, checked to work in the project of its repository.
const talkTarget = async (given: string | undefined, repo: string): Promise<string> => {
  const target = await chooseTarget(given)
  if (agentOf(target) !== 'codex') throw new Error(`a talk goes only to a Codex thread, and ${target} is not one; name one with --target`)
  const cwd = await codexTransport.liveCwd(target)
  if (!worktreeHolds(cwd, repo) && !worktreeHolds(repo, cwd)) {
    throw new Error(`thread ${target} works in ${cwd}, which neither holds nor is inside the repository ${repo}; pick a thread with: targets`)
  }
  return target
}

// Records a talk, hands it to its thread under read-only settings and prints its id. A refusal settles the talk. After a failure
// that leaves its delivery unknown it stays open, and the thread stays read-only until wait sees its turn or takes it out of the
// queue, or abandon ends it.
const handOverTalk = async (fields: Pick<TalkJob, 'id' | 'target' | 'purpose' | 'briefPath' | 'briefCopy' | 'message'>): Promise<void> => {
  const { id, target } = fields
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? null
  const job: TalkJob = {
    ...fields, kind: 'talk', transport: 'codex', sessionId, sentAt: new Date().toISOString(), delivery: 'sending', outcome: null,
    settings: { kind: 'unchanged', reason: 'The send has not reached the settings check.' },
  }
  saveTalk(job)
  let settings: TalkJob['settings']
  try {
    settings = await talkTransport.sendTalk(job)
  } catch (error) {
    // The error says nothing of the thread's settings, which a refused talk can have changed and failed to put back.
    const left = loadTalk(id).settings
    if (left.kind === 'narrowed') console.error(oneLine(describeSettings(left)))
    throw error
  }
  console.error(oneLine(describeSettings(settings)))
  console.log(id)
  // An answer goes where the question came from, which says nothing about where Claude's next work goes.
  if (sessionId === null || job.purpose.kind === 'answer') return
  try {
    rememberTarget(sessionId, target)
  } catch (error) {
    // Not a failure of the send: the talk is with its thread, and a caller that reads a failure would send it again.
    console.error(`claude-errands: the talk was sent, but ${target} is not remembered as the target of the next send: ${oneLine(error)}`)
  }
}

// Waits until the thread runs no turn. One that is not listed or cannot be read is left to the send, which gives its own reason.
const untilIdle = async (target: string, timeoutMinutes: number): Promise<void> => {
  const deadline = Date.now() + timeoutMinutes * 60_000
  for (;;) {
    const thread = (await codexTransport.targets()).find(({ id }) => id === target)
    if (thread === undefined || !thread.readable || thread.status === 'idle') return
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`thread ${target} is still busy after ${timeoutMinutes} min, so nothing was sent`)
    await new Promise(resolvePause => setTimeout(resolvePause, Math.min(remaining, IDLE_LOOK_MS)))
  }
}

const sendTalk = async (textPath: string, repoPath: string, request: TalkRequest): Promise<void> => {
  const original = resolve(textPath)
  // Read once: the copy the agent reads is these exact bytes.
  const text = readFileSync(original, 'utf8')
  if (plainText(text).trim() === '') throw new Error(`${original} says nothing, so nothing was sent`)
  const purpose = resolvePurpose(resolve(repoPath), request)
  const target = await talkTarget(request.target, purpose.repo)
  if (request.kind === 'answer') {
    await untilIdle(target, request.timeoutMinutes)
    // Checked again: the thread can close or change its folder while the answer waits.
    await talkTarget(target, purpose.repo)
  }
  const id = `errand-${randomUUID()}`
  const briefCopy = copyBrief(id, text)
  await handOverTalk({ id, target, purpose, briefPath: original, briefCopy, message: `${talkMessage(id, briefCopy, purpose)}\n${TOOL_NOTE}` })
}

const listed = (heading: string, lines: string[]): string => `${heading}:\n${lines.length === 0 ? '  none' : lines.map(line => `  ${line}`).join('\n')}`

export const settingsReport = (settings: RecordedSettings | TalkJob['settings']): string => {
  if (settings.kind === 'unchanged') return oneLine(describeSettings(settings))
  if (settings.droppedAt !== undefined) return `Settings ${settings.kind}. Restore dropped. Set the prior settings by hand.`
  return `Settings ${settings.kind} and ${settings.restoredAt === null ? 'not yet restored' : 'restored'}.`
}

// What Claude has to commit for an agent that cannot write the git directory. A report that does not say whether anything was left
// uncommitted since the send counts as if something was.
const leftToCommit = (job: SentJob, changes: ChangeReport): string[] => {
  if (job.blockedGitDir === undefined || changes.uncommittedSinceSend === false) return []
  return [job.commitGrant === undefined
    ? `The agent could not commit because its sandbox cannot write ${job.blockedGitDir}. Commit the changes as listed in the final answer.`
    : 'Some changes are not committed. The agent can commit them only with commit_changes, which it may not have or which refused them. Commit the changes as listed in the final answer.']
}

const render = (job: StoredJob | TalkJob, outcome: StoredOutcome): string => [
  `Job: ${job.id}`,
  ...(isTalk(job) ? [purposeLine(job.purpose)] : []),
  `Outcome: ${outcome.kind}`,
  ...(outcome.error === null ? [] : [`Error: ${outcome.error}`]),
  // Quoted: the job's agent may have chosen a setting's name.
  ...(isTalk(job) || job.delivery === 'queued' || job.gitSetup === undefined || outcome.gitSetupChanges === undefined ? [] : [
    `These git settings and hooks of ${job.gitSetup.folder}${job.workspace.kind === 'create' ? ` or its worktree ${job.worktree}` : ''} changed after the job was sent, and can make git run programs. Run no git command there until the user has looked at them:`,
    ...outcome.gitSetupChanges.map(quoted),
  ]),
  ...(outcome.blockedMessages === undefined ? [] : [`The agent waits for an answer to ${outcome.blockedMessages.join(', ')}. Answer with: tell ${job.id} <text> --follow-up`]),
  ...(outcome.userIntervened === true ? ['Person typed into the session during the run: yes'] : []),
  ...(outcome.resumedAfterRestart === true ? ['Resumed after a Codex server restart: yes'] : []),
  ...(job.delivery !== 'queued' && job.settings ? [settingsReport(job.settings)] : []),
  outcome.finalMessage === null ? 'Final answer: none (the turn had no final answer)' : `Final answer:\n${quoted(outcome.finalMessage)}`,
  ...(outcome.changes === null ? [] : [
    listed('Commits', outcome.changes.commits),
    listed('Outside allow-list', outcome.changes.outsideAllowList),
    ...(outcome.changes.broughtIn === undefined ? [] : [listed(`Brought in from ${outcome.changes.broughtIn.from} at ${outcome.changes.broughtIn.commit}, not counted against the allow-list`, outcome.changes.broughtIn.paths)]),
    listed('Modified before this job', outcome.changes.modifiedBefore),
    `Uncommitted changes: ${outcome.changes.uncommitted ? 'yes' : 'no'}`,
    ...(isTalk(job) || job.delivery === 'queued' ? [] : leftToCommit(job, outcome.changes)),
  ]),
].join('\n')

// How Claude answers the messages shown. It names only questions among them: Claude must not clear one it has not read.
const answerCommand = (id: string, shown: Message[]): string => {
  const open = shown.filter(message => message.blocked && message.answeredAt === null).map(message => message.id)
  return `tell ${id} <text>${open.length === 0 ? '' : ` --answers ${open.join(',')}`}${open.length > 1 ? ' (name only the ones the text answers)' : ''}`
}

// A job an agent was sent, of either kind.
type SentWork = SentJob | TalkJob

const loadSent = (id: string): SentWork => {
  const job = loadRecord(id)
  return isTalk(job) ? job : loadSentJob(id)
}

// What to say of a talk whose thread is not confirmed to have its own settings back, or null when it has them.
const heldSettings = (job: TalkJob, settings: TalkJob['settings']): string | null => needsTalkRestore(settings)
  ? `thread ${job.target} may still have the read-only settings of talk ${job.id}. The restore is not confirmed${settings.pending === undefined ? '' : `: ${settings.pending}`}. Run wait ${job.id} again, or abandon ${job.id}`
  : null

// Gives the talk's thread its own settings back once its turn has started, or once its copy is out of the queue. The transport
// records why it could not give back settings it took and does not throw, so the settings it returns tell.
const restoreTalkSettings = async (job: TalkJob): Promise<void> => {
  const held = heldSettings(job, await talkTransport.restoreTalk(job, 'check'))
  if (held !== null) throw new Error(held)
}

// Puts back the settings the job changed, then takes its outcome. A failed restore is returned with the outcome, not thrown.
const restoreThenCapture = async (job: SentWork, capture: () => StoredOutcome): Promise<{ outcome: StoredOutcome; restoreFailure: Error | null }> => {
  const restoreFailure = await (isTalk(job) ? restoreTalkSettings(job) : restoreSettings(job)).then(() => null, (error: unknown) =>
    error instanceof Error ? error : new Error(String(error)))
  try {
    return { outcome: capture(), restoreFailure }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${restoreFailure ? restoreFailure.message + '. ' : ''}thread ${job.target} job ${job.id} could not capture the outcome. ${reason}`)
  }
}

const reportOutcome = async (job: SentWork, capture: () => StoredOutcome): Promise<void> => {
  const { outcome, restoreFailure } = await restoreThenCapture(job, capture)
  const messages = unacknowledged(job.id)
  if (messages.length > 0) console.log(shownMessages(messages))
  console.log(render(loadRecord(job.id), outcome))
  if (restoreFailure) throw restoreFailure
}

// Another waiter, a drain or abandon may have settled the job meanwhile; the stored outcome wins. The agent's open questions are
// read under the lock a message is stored under, so the outcome names each one stored before it. Commits for the agent end before
// the changes are read, so the report holds each one made.
const storeOutcome = (job: SentWork, state: FinalState): StoredOutcome => {
  const { id } = job
  if (isTalk(job)) {
    const captured = state.kind === 'dropped' ? neverRan(state.reason) : captureTalkOutcome(state)
    settleTalk(id, () => withUnanswered(captured, unansweredBlocked(id)), 'sent')
  } else {
    closeCommits(id)
    const captured = state.kind === 'dropped' ? neverRan(state.reason) : captureOutcome(job, state)
    settleJob(id, () => withUnanswered(captured, unansweredBlocked(id)), 'sent')
  }
  const stored = loadSent(id).outcome
  if (stored === null) throw new Error(`job ${id} has no outcome after settling`)
  return stored
}

// The states that end a job at once.
type FinalState = Extract<TurnState, { kind: 'ended' | 'dropped' }>
const isFinal = (state: TurnState): state is FinalState => state.kind === 'ended' || state.kind === 'dropped'

// The job never ran, so there are no changes to report and no worktree it was to create.
const neverRan = (reason: string): TalkOutcome => ({ kind: 'failed', finalMessage: null, error: reason, changes: null, capturedAt: new Date().toISOString() })

// Waits as pollUntilOver does. A wait that ends before the talk does says so when the thread's own settings are not confirmed to be back.
const wait = async (id: string, intervalSeconds: number, timeoutMinutes: number, seen: string | undefined): Promise<void> => {
  try {
    await pollUntilOver(id, intervalSeconds, timeoutMinutes, seen)
  } finally {
    const job = loadRecord(id)
    const held = isTalk(job) && job.outcome === null ? heldSettings(job, job.settings) : null
    if (held !== null) console.error(`claude-errands: ${held}`)
  }
}

// seen: the newest message Claude says it has read, or undefined.
const pollUntilOver = async (id: string, intervalSeconds: number, timeoutMinutes: number, seen: string | undefined): Promise<void> => {
  const deadline = Date.now() + timeoutMinutes * 60_000
  const intervalMs = intervalSeconds * 1000
  const pause = (ms: number) => new Promise(resolvePause => setTimeout(resolvePause, ms))
  let stored = loadRecord(id)
  if (seen !== undefined) acknowledgeThrough(id, seen)
  if (!isTalk(stored) && waitsInQueue(stored)) {
    console.log(`Job ${id} is queued behind job ${stored.after}.`)
    // Until a drain has handed it over: its agent reads a job still being handed over as lost.
    while (stored.outcome === null && (stored.delivery === 'queued' || stored.delivery === 'sending')) {
      if (Date.now() > deadline) return console.log(`Job: ${id}\n${stored.delivery === 'queued' ? 'still queued' : 'still running'}`)
      await pause(intervalMs)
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
  // A wait that a message ended leaves its counts and the time of its last poll to the next one, which polls when that wait
  // would have. An agent that keeps sending messages therefore neither hides an approval nobody answers nor speeds up its count.
  const kept = takePollCounts(id)
  let lostPolls = kept?.lost ?? 0
  let interruptedSince = kept?.interruptedSince ?? null
  let approvalPolls = kept?.approval ?? 0
  let approvalAnnounced = false
  let notAdmittedPolls = kept?.notAdmitted ?? 0
  let notAdmittedAnnounced = false
  let backgroundJobAnnounced = false
  const settle = (state: FinalState): Promise<void> => reportOutcome(job, () => storeOutcome(job, state))
  // Looks for messages until the poll after the one at last is due, or until another command stores the job's outcome. True when it
  // ended this wait, on a message or at the deadline.
  const endedBeforeNextPoll = async (last: number): Promise<boolean> => {
    for (;;) {
      if (loadSent(id).outcome !== null) return false
      const messages = unacknowledged(id)
      const newest = messages.at(-1)
      if (newest !== undefined) {
        keepPollCounts(id, { lost: lostPolls, approval: approvalPolls, notAdmitted: notAdmittedPolls, interruptedSince, polledAt: last })
        console.log(`Job: ${id}\nstill running\n${shownMessages(messages)}\nAnswer with: ${answerCommand(id, messages)}\nKeep waiting with: wait ${id} --seen ${newest.id}`)
        return true
      }
      if (Date.now() > deadline) {
        console.log(`Job: ${id}\nstill running`)
        return true
      }
      const untilPoll = last + intervalMs - Date.now()
      if (untilPoll <= 0) return false
      await pause(Math.min(untilPoll, MESSAGE_LOOK_MS))
    }
  }
  if (kept !== null && kept.polledAt + intervalMs > Date.now() && await endedBeforeNextPoll(kept.polledAt)) return
  for (;;) {
    // An outcome stored meanwhile wins over what the session shows: abandon's, or a drain's that could not hand the job over.
    const current = loadSent(id)
    const { outcome } = current
    if (outcome !== null) return reportOutcome(current, () => outcome)
    const state = await transport.poll(job.target, id)
    if (isFinal(state)) return settle(state)
    // send can end without knowing what became of the talk, so each poll looks again. A talk still in the queue is taken out and
    // settled, and the outcome that stores is the one to report.
    if (isTalk(current) && (needsTalkRestore(current.settings) || current.delivery !== 'sent')) {
      await talkTransport.restoreTalk(current, 'check')
      if (loadTalk(id).outcome !== null) continue
    }
    if (state.kind === 'closed') throw new Error(`job ${id} has not started and ${state.reason}`)
    interruptedSince = state.kind === 'interrupted' ? interruptedSince ?? Date.now() : null
    if (state.kind === 'interrupted' && interruptedSince !== null && Date.now() - interruptedSince >= INTERRUPTED_MS_BEFORE_FAILING) return settle(state.ended)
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
    if (await endedBeforeNextPoll(Date.now())) return
  }
}

// What became of the restore that a second abandon of a job tried for the last time.
const reportLastRestore = (id: string): void => {
  const { target, settings } = loadSent(id)
  if (settings === undefined || settings.kind === 'unchanged' || (settings.restoredAt === null && settings.droppedAt === undefined)) {
    throw new Error(`thread ${target} job ${id} has unexpected settings ${JSON.stringify(settings)}`)
  }
  if (settings.droppedAt === undefined) return console.log(`Restored settings for thread ${target} job ${id}.`)
  console.log(`Dropped the restore for thread ${target} job ${id} because ${settings.dropReason}.`)
  console.log(`Set these settings by hand in thread ${target}.`)
  console.log(JSON.stringify(settings.prior))
}

// Settles the talk, takes the copy its thread has not started out of the queue, and gives the thread its settings back. While they
// are not back, another abandon tries once more and gives them up when that fails too. A thread that kept its own settings can
// still hold a copy that could not be taken out, so another abandon looks for it again.
const abandonTalk = async (id: string): Promise<void> => {
  if (settleTalk(id, abandonedWith(null), 'unknown')) {
    try {
      await talkTransport.restoreTalk(loadTalk(id), 'abandon')
    } finally {
      console.log(`Job ${id} abandoned. If its agent has started on it, it was not stopped.`)
    }
    return
  }
  const settled = loadTalk(id)
  if (settled.settings.kind === 'unchanged' && settled.delivery === 'unknown') {
    await talkTransport.restoreTalk(settled, 'finalAttempt')
    return console.log(`Job ${id} is not in the queue of thread ${settled.target}.`)
  }
  if (!needsTalkRestore(settled.settings)) throw new Error(`job ${id} already has outcome ${settled.outcome?.kind ?? 'none'}`)
  await talkTransport.restoreTalk(settled, 'finalAttempt')
  reportLastRestore(id)
}

const abandon = async (id: string): Promise<void> => {
  if (isTalk(loadRecord(id))) return abandonTalk(id)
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
    return reportLastRestore(id)
  }
  await transportFor(job.transport).abandon(job.target, id)
  try {
    await restoreSettings(loadSentJob(id))
  } finally {
    console.log(`Job ${id} abandoned; worktree ${job.worktree} is free. The agent was not stopped.`)
  }
}

// Settles a sent job whose poll shows its turn over for good, through the steps wait takes. interrupted and lost are left to
// wait, whose rules for them take more than one poll.
const settleIfOver = async (job: SentWork): Promise<void> => {
  const state = await transportFor(job.transport).poll(job.target, job.id)
  if (!isFinal(state)) return
  const { restoreFailure } = await restoreThenCapture(job, () => storeOutcome(job, state))
  // The outcome is stored all the same, and the record keeps the restore pending for wait to report.
  if (restoreFailure !== null) console.error(`claude-errands: ${oneLine(restoreFailure)}`)
}

// Gives the agent of a job that has ended a new job through send's own steps: the same thread, worktree, branch and allowed
// paths, under the same brief, with what Claude says as the work.
const followUp = async (ended: SentJob, text: string): Promise<void> => {
  const workspace = resolveWorkspace({ kind: 'existing', worktree: ended.worktree, branch: ended.branch })
  const decide = claudeAccess() ?? NO_MODE
  refuseHeldWorktree(workspace.worktree)
  const cwd = await liveSessionCwd(workspace, ended.target)
  const { target, briefPath, briefCopy, allowedPaths } = ended
  const job = sendingJob({ id: `errand-${randomUUID()}`, target, briefPath, briefCopy, sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null, allowedPaths }, workspace, next => [
    quoted(text), '',
    `This is job ${next.id}. It goes on from job ${ended.id}: the rules and allowed paths of the brief in ${briefCopy} still hold.`,
    whereToWork(next),
    TOOL_NOTE,
  ].join('\n'))
  await handOver(job, workspace, cwd, decide, FROM_CLAUDE)
}

// Gives the agent of a talk that has ended another one about the same repository, and in a review the same commits.
const followUpTalk = async (ended: TalkJob, text: string): Promise<void> => {
  const { purpose, briefPath, briefCopy } = ended
  const target = await talkTarget(ended.target, purpose.repo)
  const id = `errand-${randomUUID()}`
  await handOverTalk({ id, target, purpose, briefPath, briefCopy, message: [FROM_CLAUDE, '', quoted(text), '', nextTalkMessage(id, ended), TOOL_NOTE].join('\n') })
}

// Why a message did not go into the job's running turn, or why nobody knows whether it did.
const notSteered = (job: SentWork, steered: Exclude<SteerResult, { kind: 'sent' }>): string => {
  const { id, target } = job
  switch (steered.kind) {
    case 'ended': return `job ${id} has no running turn any more, so nothing was sent. To give its agent this as ${isTalk(job) ? 'a new talk about the same thing' : 'a new job in the same worktree'}: tell ${id} <text> --follow-up`
    case 'notStarted': return `job ${id} has not started, so nothing was sent. Tell it again once its turn runs.`
    case 'waitingOnApproval': return `job ${id} waits on an approval in thread ${target}, so nothing was sent. Once the person has answered it in that Codex pane, tell it again.`
    case 'refused': return `nothing was sent to job ${id}: ${steered.reason}`
    case 'unknown': return `whether this message reached job ${id} is unknown, and it was not sent again: ${steered.reason}. The agent's next message or its final answer may show it.`
  }
}

// Records which messages a text that went out answers, and gives back those it could not record: all of them when the job's lock
// cannot be taken.
const recordAnswers = (id: string, answers: MessageId[]): ReturnType<typeof markAnswered> => {
  try {
    return markAnswered(id, answers)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return answers.map(answer => ({ id: answer, reason }))
  }
}

// Where a message from Claude goes: into the job's running turn, or to its agent as a new job once the job has ended. answers: what
// Claude typed as the ids of the agent's messages this one answers. A job that has ended has its outcome, which no answer changes.
export type TellTo = { kind: 'runningTurn'; answers: string[] } | { kind: 'newJob' }

// Sends the agent of a Codex job a message. given is the text, or - to read it from stdin.
export const tell = async (id: string, given: string, to: TellTo, steerJob: SteerJob): Promise<void> => {
  const text = (given === '-' ? readFileSync(0, 'utf8') : given).trim()
  if (plainText(text).trim() === '') throw new Error('the message is empty, so nothing was sent')
  const job = loadRecord(id)
  if (job.transport !== 'codex') throw new Error(`job ${id} is with ${job.transport === 'pi' ? 'a pi' : 'an omp'} session, and tell reaches only Codex jobs, so nothing was sent`)
  if (job.delivery === 'queued' || job.delivery === 'refused') throw new Error(`job ${id} never reached its agent (its delivery is ${job.delivery}), so nothing was sent`)
  if (to.kind === 'newJob') {
    // A turn can end with no wait running to record it.
    if (job.outcome === null) await settleIfOver(job)
    const ended = loadSent(id)
    if (ended.outcome === null) {
      throw new Error(`job ${id} has not ended, so nothing was sent. Without --follow-up, tell reaches its running turn; if that turn is over, wait ${id} records how it ended`)
    }
    if (job.outcome === null) console.error(`Job ${id} ended ${ended.outcome.kind}. For its report: wait ${id}`)
    return isTalk(ended) ? followUpTalk(ended, text) : followUp(ended, text)
  }
  const answers = [...new Set(to.answers)].map(answer => messageNamed(id, answer).id)
  const steered: SteerResult = job.outcome === null ? await steerJob(job, { id: `tell-${randomUUID()}`, text: `${FROM_CLAUDE}\n\n${quoted(text)}` }) : { kind: 'ended' }
  if (steered.kind !== 'sent') throw new Error(notSteered(job, steered))
  // Printed before anything else can fail: a message that went out must not be sent again.
  console.log(`Sent to the running turn of job ${id}.`)
  const failed = answers.length === 0 ? [] : recordAnswers(id, answers)
  const recorded = answers.filter(answer => !failed.some(failure => failure.id === answer))
  if (recorded.length > 0) console.log(`It counts as the answer to ${recorded.join(', ')}.`)
  if (failed.length > 0) {
    throw new Error(`the message reached the agent of job ${id}, so do not send it again, but claude-errands could not record it as the answer to ${failed.map(failure => `${failure.id}: ${failure.reason}`).join('; ')}`)
  }
  const open = unansweredBlocked(id)
  if (open.length > 0) console.log(`The agent still waits for an answer to ${open.join(', ')}. Read what you have not seen with: wait ${id}\nAnswer with: tell ${id} <text> --answers <message id>`)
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
  const job = sendingJob({ id, target, briefPath, briefCopy, sessionId, allowedPaths: brief.allowedPaths }, workspace, messageFor)
  const newest = newestModeRecord(sessionId)
  if (heldInPlanMode(newest)) return
  if (!promoteQueued(job)) return
  try {
    await deliver(job, workspace, cwd, queuedAccess(queued, newest), null)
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
  if (before.delivery !== 'queued' && before.outcome === null) await settleIfOver(before)
  const step = nextStep(loadJob(before.id))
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
  const fromClaude = (job: StoredJob | TalkJob): boolean => job.delivery === 'queued'
    ? waitsInQueue(job) && queuedHere(job)
    : job.sessionId === sessionId
  return storedRecords().filter(job => targets.has(job.target) && fromClaude(job))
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
  const restores = [...pendingSettings().map(job => () => restoreSettings(job, 'targets')), ...pendingTalks().map(talk => () => restoreTalkSettings(talk))]
  for (const restore of restores) {
    try {
      await restore()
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

const USAGE = 'usage: cli.ts send <brief> [--target <id> | --after <jobId>] | send <file> --talk --repo <path> [--base <commit> --head <commit>] [--target <id>] | send <file> --answer --repo <path> --target <id> [--timeout <minutes>] | wait <jobId> [--interval <seconds>] [--timeout <minutes>] [--seen <messageId>] | tell <jobId> (<text> | -) [--answers <messageId>[,<messageId>...] | --follow-up] | targets | nearby <dir> (--session <claudeSessionId> | --quiet) | abandon <jobId> | drain | loaded | listen <root> | heard <listenerId> <readerPid> <messageId> | setup-pi'

const main = async (): Promise<void> => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: 'string' }, after: { type: 'string' }, interval: { type: 'string', default: '30' }, timeout: { type: 'string', default: '110' },
      quiet: { type: 'boolean' }, session: { type: 'string' }, seen: { type: 'string' }, answers: { type: 'string' }, 'follow-up': { type: 'boolean' },
      talk: { type: 'boolean' }, repo: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' }, answer: { type: 'boolean' },
    },
  })
  const [command, argument, text, messageId, ...extra] = positionals
  if (extra.length > 0 || (messageId !== undefined && command !== 'heard') || ((values.quiet !== undefined || values.session !== undefined) && command !== 'nearby')) throw new Error(USAGE)
  if (values.seen !== undefined && command !== 'wait') throw new Error(USAGE)
  if (text !== undefined && command !== 'tell' && command !== 'heard') throw new Error(USAGE)
  if ((values.answers !== undefined || values['follow-up'] !== undefined) && command !== 'tell') throw new Error(USAGE)
  if (values.answers !== undefined && values['follow-up'] !== undefined) throw new Error(USAGE)
  // A queued job goes to the target of the job it follows.
  if (values.after !== undefined && (command !== 'send' || values.target !== undefined)) throw new Error(USAGE)
  const { repo, base, head } = values
  if (values.talk === undefined && values.answer === undefined ? repo !== undefined || base !== undefined || head !== undefined : command !== 'send' || values.after !== undefined) throw new Error(USAGE)
  if (command === 'targets' && argument === undefined) return targets()
  if (command === 'setup-pi' && argument === undefined) return setupPi()
  if (command === 'drain' && argument === undefined) return drain()
  if (command === 'loaded' && process.argv.length === 3) return recordLoaded(resolve(import.meta.dirname, '..'), process.ppid, new Date())
  if (argument === undefined) throw new Error(USAGE)
  if (command === 'listen' && process.argv.length === 4) return listen(argument)
  if (command === 'heard' && text !== undefined && messageId !== undefined && process.argv.length === 6) return heard(argument, text, messageId)
  if (command === 'send' && values.after !== undefined) {
    requireJobId(values.after)
    return queue(argument, values.after)
  }
  const { target } = values
  if (command === 'send' && values.answer !== undefined) {
    // An answer goes to the thread that asked, never to a remembered one.
    if (repo === undefined || target === undefined || values.talk !== undefined || base !== undefined || head !== undefined) throw new Error(USAGE)
    return sendTalk(argument, repo, { kind: 'answer', target, timeoutMinutes: positiveNumber('timeout', values.timeout) })
  }
  if (command === 'send' && values.talk !== undefined) {
    if (repo === undefined) throw new Error(USAGE)
    if (base === undefined && head === undefined) return sendTalk(argument, repo, { kind: 'proposal', target })
    if (base === undefined || head === undefined) throw new Error(USAGE)
    return sendTalk(argument, repo, { kind: 'review', target, base, head })
  }
  if (command === 'send') return send(argument, target, claudeAccess)
  if (command === 'wait' || command === 'tell' || command === 'abandon') requireJobId(argument)
  if (command === 'wait') return wait(argument, positiveNumber('interval', values.interval), positiveNumber('timeout', values.timeout), values.seen)
  if (command === 'tell' && text !== undefined) return tell(argument, text, values['follow-up'] === true ? { kind: 'newJob' } : { kind: 'runningTurn', answers: values.answers?.split(',') ?? [] }, steerJob)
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
