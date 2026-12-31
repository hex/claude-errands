// ABOUTME: Job records and the per-session remembered target, kept as JSON files under the state directory.
// ABOUTME: Also checks a brief's workspace before sending and a created worktree after the turn, and finds a worktree's open job.
import { setTimeout as pause } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { JobMode, JobSettings, SandboxPolicy, ThreadSettings } from './access.ts'
import type { Workspace } from './brief.ts'
import { branchesAhead, captureBaseline, type Baseline, type ChangeReport } from './changes.ts'
import { commonGitDir, git, gitResult } from './git.ts'
import { readGitSetup, type GitSetup } from './git-setup.ts'
import type { SettingsChange } from './transport.ts'
import type { OutcomeKind } from './outcome.ts'

// queued: send --after recorded the job to go out once the job before it ends; nothing has been sent, and a queued job
// settled before it was sent keeps it. refused: no turn can run this job, including a talk removed from the queue before it started.
export type Delivery = 'queued' | 'sending' | 'sent' | 'unknown' | 'refused'
export type SentDelivery = Exclude<Delivery, 'queued'>
// userIntervened: present when the person typed into a pi or omp session during the job's run.
// resumedAfterRestart: present when a Codex daemon restart interrupted the job's turn and Codex continued it in another.
// blockedMessages: present when kind is blocked, the ids of the messages the agent still waits for an answer to.
// gitSetupChanges: present when it has names, the git settings and hooks of the job's repository that changed after the send.
export type Outcome = { kind: OutcomeKind | 'abandoned'; finalMessage: string | null; error: string | null; changes: ChangeReport | null; capturedAt: string; userIntervened?: true; resumedAfterRestart?: true; blockedMessages?: string[]; gitSetupChanges?: string[] }
// Records through 2026.12.1 can also hold the agent's answer classification.
export type StoredOutcome = Omit<Outcome, 'kind'> & { kind: Outcome['kind'] | 'done' | 'question' | 'declined' | 'unclassified' }
// message: the exact text the agent is sent. A pi or omp session reads it from this record, never from its socket.
export type Job = {
  id: string; transport: 'codex' | 'pi' | 'omp'; target: string; message: string; briefPath: string; briefCopy: string; blockedGitDir?: string
  workspace: { kind: 'existing' } | { kind: 'create'; repo: string }; worktree: string; branch: string; baseline: Baseline; allowedPaths: string[]
  sessionId: string | null; sentAt: string; delivery: SentDelivery; outcome: Outcome | null
  // Absent from records written before it was noted.
  gitSetup?: GitSetup
  // Absent when no commit is made on the agent's behalf.
  commitGrant?: CommitGrant
  // When the changes began to be read for the outcome. No commit is made on the agent's behalf from then on.
  commitsClosedAt?: string
}

// Where claude-errands commits for a job's agent, which cannot write there itself: the git directory of the job's worktree, the one
// it shares with the repository's other worktrees, both by their real paths, and the job's branch.
export type CommitGrant = { gitDir: string; commonDir: string; branch: string }

// Claude's permission mode when send --after queued the job, read as send reads it, or why it was not known.
export type QueueAccess = { kind: 'known'; mode: JobMode; networkAllowed: boolean } | { kind: 'unknown'; reason: string }

// A job send --after recorded to go out once the job named by after ends. It holds no worktree, branch or baseline:
// those are taken when the job is sent. target is the earlier job's. claudePid is the Claude process that queued it,
// whose own drain alone sends it.
export type QueuedJob = {
  id: string; transport: Job['transport']; target: string; briefPath: string; briefCopy: string; sessionId: string
  delivery: 'queued'; after: string; queuedAt: string; claudePid: number; access: QueueAccess; outcome: Outcome | null
}

type Widened = Extract<SettingsChange, { kind: 'widened' }>
type PendingSettings = Widened & { restoredAt: null; pending?: string; droppedAt?: never }
export type RecordedSettings = Extract<SettingsChange, { kind: 'unchanged' }>
  | PendingSettings
  | (Widened & { restoredAt: string; pending?: never; droppedAt?: never })
  | (Widened & { restoredAt: null; pending?: never; droppedAt: string; dropReason: string })

export const needsRestore = (settings: RecordedSettings | undefined): settings is PendingSettings =>
  settings?.kind === 'widened' && settings.restoredAt === null && settings.droppedAt === undefined

export type PendingTalkSettings = Extract<NarrowedSettings, { restoredAt: null; droppedAt?: never }>
export const needsTalkRestore = (settings: TalkJob['settings']): settings is PendingTalkSettings =>
  settings.kind === 'narrowed' && settings.restoredAt === null && settings.droppedAt === undefined

export type WrittenJob = Job & { settings: RecordedSettings }
// A job send ran for, as stored. Records written before queued jobs existed are all of this kind.
export type SentJob = Omit<Job, 'outcome'> & { outcome: StoredOutcome | null; settings?: RecordedSettings }
export type StoredJob = SentJob | QueuedJob

// A review names full commit ids in repo. An answer is to a message Codex sent from its own pane, in a turn no job started. A
// follow-up keeps the same purpose, even if a branch has moved.
export type TalkPurpose =
  | { kind: 'proposal'; repo: string }
  | { kind: 'review'; repo: string; base: string; head: string }
  | { kind: 'answer'; repo: string }

export type TalkOutcome = Omit<Outcome, 'kind' | 'changes' | 'userIntervened' | 'gitSetupChanges'> & {
  kind: Exclude<Outcome['kind'], 'no-worktree'>
  changes: null
}

// Journaled before changing the thread. Only abandon can drop a restore after its last attempt fails.
export type NarrowedSettings = {
  kind: 'narrowed'
  prior: ThreadSettings
  applied: { sandbox: { type: 'readOnly'; networkAccess: false }; approvalPolicy: 'never'; approvalsReviewer: JobSettings['approvalsReviewer'] }
} & (
  | { restoredAt: null; pending?: string; droppedAt?: never; beforeQueue?: true; deleted?: true; mismatch?: { expected: ThreadSettings; received: ThreadSettings } }
  | { restoredAt: string; pending?: never; droppedAt?: never }
  | { restoredAt: null; pending?: never; droppedAt: string; dropReason: string }
)

export type TalkJob = Pick<Job, 'id' | 'target' | 'sessionId' | 'message' | 'briefPath' | 'briefCopy' | 'sentAt' | 'delivery'> & {
  kind: 'talk'
  purpose: TalkPurpose
  transport: 'codex'
  // Unchanged before the settings check, after a refusal without a change, or when the thread already runs
  // read-only with network off, approval policy never and no active profile.
  settings: Extract<SettingsChange, { kind: 'unchanged' }> | NarrowedSettings
  outcome: TalkOutcome | null
}

export const stateDir = (): string => join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'claude-errands')
const jobsDir = (): string => join(stateDir(), 'jobs')
// One empty file per job waiting in the queue, so a drain lists these instead of every job record.
const queueDir = (): string => join(stateDir(), 'queue')
const targetsDir = (): string => join(stateDir(), 'targets')

const jobIdPattern = /^(?:errand|relay)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// Refuses an id from outside, such as a path, before it names a file.
export const requireJobId = (id: string): void => {
  if (!jobIdPattern.test(id)) throw new Error(`invalid job id ${JSON.stringify(id)}. Expected errand-<uuid> or relay-<uuid> with lowercase hexadecimal digits in 8-4-4-4-12 form.`)
}

// Mode 600: a job record holds the message a pi or omp session runs, so only this user may read or replace it.
export const writeAtomically = (path: string, text: string): void => {
  const temp = `${path}.${process.pid}-${randomUUID()}.partial`
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' })
  try {
    chmodSync(temp, 0o600)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

const writeRecord = (job: StoredJob | TalkJob): void => {
  mkdirSync(jobsDir(), { recursive: true })
  writeAtomically(join(jobsDir(), `${job.id}.json`), `${JSON.stringify(job, null, 2)}\n`)
}

export const saveJob: (job: WrittenJob) => void = writeRecord
export const saveTalk: (job: TalkJob) => void = writeRecord

// The record comes first: a queue entry always has one.
export const saveQueuedJob = (job: QueuedJob): void => {
  writeRecord(job)
  mkdirSync(queueDir(), { recursive: true })
  writeFileSync(join(queueDir(), job.id), '', { mode: 0o600, flag: 'wx' })
}

export const queueEntries = (): string[] => existsSync(queueDir()) ? readdirSync(queueDir()) : []

// Forced, as two drains may both find an entry whose job has left the queue.
export const removeQueueEntry = (id: string): void => rmSync(join(queueDir(), id), { force: true })

// A queued job that has not been sent or settled.
export const waitsInQueue = (job: StoredJob): job is QueuedJob => job.delivery === 'queued' && job.outcome === null

const lockWait = new Int32Array(new SharedArrayBuffer(4))

// Runs under a lock it waits for synchronously, and releases it however run ends.
const holding = <T>(lock: { acquire: () => Iterable<number>; release: () => void }, run: () => T): T => {
  try {
    for (const delay of lock.acquire()) Atomics.wait(lockWait, 0, 0, delay)
    return run()
  } finally {
    lock.release()
  }
}

// Everything written for one job, its record and its agent's messages, is read and written under this lock. run must not take
// the lock again, as updateJob does.
export const withJobLock = <T>(id: string, run: () => T): T => holding(directoryLock('job', id, id, 5), run)

const updateRecord = <T extends StoredJob | TalkJob>(id: string, load: (id: string) => T, change: (current: T) => T | undefined): boolean =>
  withJobLock(id, () => {
    const changed = change(load(id))
    if (!changed) return false
    writeRecord(changed)
    return true
  })

const updateJob = (id: string, change: (current: StoredJob) => StoredJob | undefined): boolean => updateRecord(id, loadJob, change)

// The loaded record of one Claude process is read and then removed or replaced under this lock, so of two runs for that
// process neither acts on a record the other is replacing.
export const withLoadedRecordLock = <T>(pid: number, run: () => T): T => holding(directoryLock('loaded', String(pid), String(pid), 5), run)

const notSent = (job: QueuedJob): Error => new Error(`job ${job.id} is queued behind job ${job.after} and has not been sent`)

// Edits a job send ran for; a queued record holds none of what these edits change.
const updateSentJob = (id: string, change: (current: SentJob) => SentJob | undefined): boolean =>
  updateJob(id, current => {
    if (current.delivery === 'queued') throw notSent(current)
    return change(current)
  })

// The message the agent is sent, which opens with the job's commit rule, the Git directory its sandbox cannot write, if any, and the
// grant to commit there on its behalf, if any.
export const recordCommitRule = (id: string, message: string, blockedGitDir: string | undefined, commitGrant: CommitGrant | undefined): void => {
  updateSentJob(id, current => ({ ...current, message, ...(blockedGitDir === undefined ? {} : { blockedGitDir }), ...(commitGrant === undefined ? {} : { commitGrant }) }))
}

export const recordDelivery = (id: string, delivery: 'sent' | 'unknown'): void => {
  updateSentJob(id, current => ({ ...current, delivery }))
}

// Marks a job unknown only while it is still sending with no outcome, read and written under its record lock, so an outcome
// abandon or a waiter stored meanwhile stays as it is. False when the record had moved on.
export const recordUnknownIfSending = (id: string): boolean =>
  updateSentJob(id, current => current.delivery === 'sending' && current.outcome === null ? { ...current, delivery: 'unknown' } : undefined)

export const loadRecord = (id: string): StoredJob | TalkJob => {
  const path = join(jobsDir(), `${id}.json`)
  if (!existsSync(path)) throw new Error(`no job record ${id} in ${jobsDir()}`)
  // The job store owns these files. Builds written before talks have no kind.
  const job = JSON.parse(readFileSync(path, 'utf8')) as StoredJob | TalkJob
  if (job.id !== id) throw new Error(`thread ${job.target} job ${id} has stored id ${JSON.stringify(job.id)}`)
  return job
}

export const isTalk = (job: StoredJob | TalkJob): job is TalkJob => 'kind' in job && job.kind === 'talk'

export const loadJob = (id: string): StoredJob => {
  const job = loadRecord(id)
  if (isTalk(job)) throw new Error(`job ${id} is a talk, not a build`)
  return job
}

export const loadTalk = (id: string): TalkJob => {
  const job = loadRecord(id)
  if (!isTalk(job)) throw new Error(`job ${id} is a build, not a talk`)
  return job
}

export const recordTalkSettings = (id: string, settings: TalkJob['settings']): void => {
  updateRecord(id, loadTalk, current => ({ ...current, settings }))
}

// Clearing beforeQueue and testing for abandonment share the outcome writer's lock.
export const beginTalkDelivery = (id: string): boolean =>
  updateRecord(id, loadTalk, current => {
    if (current.outcome !== null || current.delivery !== 'sending') return undefined
    const { settings } = current
    if (settings.kind === 'unchanged') return current
    if (!needsTalkRestore(settings) || !settings.beforeQueue) {
      throw new Error(`talk ${id} is not awaiting delivery`)
    }
    const { beforeQueue, ...pending } = settings
    return { ...current, settings: pending }
  })

export const recordTalkDelivery = (id: string, delivery: 'sent' | 'unknown'): void => {
  updateRecord(id, loadTalk, current => current.outcome === null ? { ...current, delivery } : undefined)
}

export const settleTalk = (id: string, outcome: TalkOutcome | (() => TalkOutcome), deliveryIfSending: SentDelivery): boolean =>
  updateRecord(id, loadTalk, current => {
    if (current.outcome !== null) return undefined
    return { ...current, delivery: current.delivery === 'sending' || deliveryIfSending === 'refused' ? deliveryIfSending : current.delivery, outcome: typeof outcome === 'function' ? outcome() : outcome }
  })

export const loadSentJob = (id: string): SentJob => {
  const job = loadJob(id)
  if (job.delivery === 'queued') throw notSent(job)
  return job
}

type SettingsEdit = (current: RecordedSettings | undefined) => RecordedSettings | undefined

export const recordSettings = (id: string, edit: RecordedSettings | SettingsEdit): void => {
  updateSentJob(id, current => {
    const settings = typeof edit === 'function' ? edit(current.settings) : edit
    return settings && { ...current, settings }
  })
}

export const storedRecords = (): (StoredJob | TalkJob)[] => {
  if (!existsSync(jobsDir())) return []
  return readdirSync(jobsDir()).filter(name => name.endsWith('.json'))
    .map(name => loadRecord(name.slice(0, -'.json'.length)))
}

export const storedJobs = (): StoredJob[] => storedRecords().filter((job): job is StoredJob => !isTalk(job))
export const storedTalks = (): TalkJob[] => storedRecords().filter(isTalk)
export const pendingTalks = (target?: string): TalkJob[] =>
  storedTalks().filter(({ target: thread, settings }) => (target === undefined || thread === target)
    && needsTalkRestore(settings))

export const pendingSettings = (target?: string): SentJob[] =>
  storedJobs().filter((job): job is SentJob => job.delivery !== 'queued' && job.transport === 'codex'
    && (target === undefined || job.target === target) && needsRestore(job.settings))

export const droppedSettings = (target: string) =>
  storedJobs().flatMap(job => {
    if (job.delivery === 'queued') return []
    const { transport, target: thread, id, settings } = job
    return transport === 'codex' && thread === target && settings?.kind === 'widened' && settings.droppedAt !== undefined
      ? [{ id, prior: settings.prior, applied: settings.applied }] : []
  })

// A queued job holds no worktree until it is sent.
export const openJobFor = (worktree: string): SentJob | undefined =>
  storedJobs().find((job): job is SentJob => job.delivery !== 'queued' && job.worktree === worktree && job.outcome === null)

// The repository root at path, resolved through the filesystem; noun names the brief field in errors.
const repositoryRoot = (noun: string, path: string): string => {
  if (!existsSync(path)) throw new Error(`${noun} "${path}" does not exist`)
  const root = realpathSync(path)
  // Exits non-zero outside a repository, and prints "false" inside a .git directory.
  const inside = gitResult(root, ['rev-parse', '--is-inside-work-tree'])
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') throw new Error(`${noun} "${path}" is not inside a git work tree`)
  // Git reports paths relative to the repository root, and the brief's globs are relative to its worktree; the two must agree.
  const toplevel = realpathSync(git(root, 'rev-parse', '--show-toplevel').trim())
  if (toplevel !== root) throw new Error(`${noun} "${path}" is inside the repository at "${toplevel}"; the brief's ${noun} must be the repository root`)
  return root
}

export const canonicalWorktree = (workspace: { worktree: string; branch: string }): string => {
  const worktree = repositoryRoot('worktree', workspace.worktree)
  const branch = git(worktree, 'branch', '--show-current').trim()
  if (branch !== workspace.branch) throw new Error(`worktree "${workspace.worktree}" is on branch "${branch}", the brief says "${workspace.branch}"`)
  return worktree
}

// A brief's workspace with its paths made canonical and checked, ready to be recorded and locked.
export type ResolvedWorkspace =
  | { kind: 'existing'; worktree: string; branch: string }
  | { kind: 'create'; repo: string; worktree: string; branch: string; baseCommit: string; commonDir: string }

// Unlike existsSync, true for a symlink whose target is missing. A trailing slash would make lstat follow the link,
// so it is dropped first.
const entryExists = (path: string): boolean => lstatSync(path.replace(/(.)\/+$/, '$1'), { throwIfNoEntry: false }) !== undefined

// A new worktree path that does not exist yet is resolved through its nearest existing parent, so a symlink or a
// trailing slash still leads to one lock. The brief parser refuses a ".." part, so nothing below that parent exists
// and none of it can be a symlink. A broken symlink on the way would send git somewhere else.
const canonicalPath = (given: string, path = given): string => {
  if (!entryExists(path)) return join(canonicalPath(given, dirname(path)), basename(path))
  if (!existsSync(path)) throw new Error(`worktree "${given}" passes through the broken symlink "${path}", which points to "${readlinkSync(path)}"`)
  return realpathSync(path)
}

// A new worktree inside another work tree that does not ignore it would show there as untracked files.
const refuseUnignored = (given: string, worktree: string): void => {
  let parent = dirname(worktree)
  while (!existsSync(parent)) parent = dirname(parent)
  const inside = gitResult(parent, ['rev-parse', '--is-inside-work-tree'])
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return
  const toplevel = realpathSync(git(parent, 'rev-parse', '--show-toplevel').trim())
  const line = `/${relative(toplevel, worktree)}/`
  // The trailing slash says the path is a directory, which a pattern such as "!dir/*/" treats differently from a file.
  const ignored = gitResult(toplevel, ['check-ignore', '--quiet', '--', line.slice(1)])
  if (ignored.status === 0) return
  if (ignored.status !== 1) throw new Error(`git check-ignore failed for "${worktree}" in "${toplevel}": ${ignored.stderr.trim()}`)
  const exclude = git(toplevel, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude').trim()
  throw new Error(`worktree "${given}" would show as untracked files in the repository "${toplevel}"; add the line "${line}" to ${toplevel}/.gitignore or ${exclude}`)
}

const resolveCreate = (workspace: Extract<Workspace, { kind: 'create' }>): ResolvedWorkspace => {
  const repo = repositoryRoot('repo', workspace.repo)
  // The commit id is recorded, so a branch named as the base that moves after the send changes nothing.
  const base = gitResult(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${workspace.base}^{commit}`])
  if (base.status !== 0) throw new Error(`base "${workspace.base}" is not a commit in the repository "${repo}"`)
  // --branch expands @{-N} to an older branch's name, so the output must be the name the brief gave.
  const format = gitResult(repo, ['check-ref-format', '--branch', workspace.branch])
  if (format.status !== 0 || format.stdout.trim() !== workspace.branch) throw new Error(`branch "${workspace.branch}" is not a valid branch name`)
  if (gitResult(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${workspace.branch}`]).status === 0) throw new Error(`branch "${workspace.branch}" already exists in the repository "${repo}"`)
  if (entryExists(workspace.worktree)) throw new Error(`worktree "${workspace.worktree}" already exists; the agent creates it`)
  const worktree = canonicalPath(workspace.worktree)
  refuseUnignored(workspace.worktree, worktree)
  return { kind: 'create', repo, worktree, branch: workspace.branch, baseCommit: base.stdout.trim(), commonDir: commonGitDir(repo) }
}

export const resolveWorkspace = (workspace: Workspace): ResolvedWorkspace => {
  switch (workspace.kind) {
    case 'existing': return { kind: 'existing', worktree: canonicalWorktree(workspace), branch: workspace.branch }
    case 'create': return resolveCreate(workspace)
  }
}

export const rememberTarget = (sessionId: string, target: string): void => {
  mkdirSync(targetsDir(), { recursive: true })
  writeAtomically(join(targetsDir(), `${sessionId}.json`), `${JSON.stringify({ target })}\n`)
}

export const rememberedTarget = (sessionId: string): string | undefined => {
  const path = join(targetsDir(), `${sessionId}.json`)
  if (!existsSync(path)) return undefined
  // Target files are written only by rememberTarget.
  return (JSON.parse(readFileSync(path, 'utf8')) as { target: string }).target
}

// A job's outcome is written once. Returns false, and leaves the record alone, when one is already stored.
// A job still marked sending takes deliveryIfSending: a turn that ended proves it arrived, a refusal proves it did not, and an abandon proves neither.
// outcome: a function gives it under the job's lock, for one that depends on what else is stored for the job.
export const settleJob = (id: string, outcome: Outcome | (() => Outcome), deliveryIfSending: SentDelivery): boolean =>
  updateSentJob(id, current => {
    if (current.outcome !== null) return undefined
    return { ...current, delivery: current.delivery === 'sending' ? deliveryIfSending : current.delivery, outcome: typeof outcome === 'function' ? outcome() : outcome }
  })

// Settles a job only while it waits in the queue, then removes its entry. False when it was sent or settled first.
export const settleQueued = (id: string, outcome: Outcome): boolean => {
  const settled = updateJob(id, current => waitsInQueue(current) ? { ...current, outcome } : undefined)
  if (settled) removeQueueEntry(id)
  return settled
}

// Replaces a queued job's record with its sending record in one write, made only while the job still waits in the queue,
// so of two drains one sends it. False when the job was sent or settled first. Its queue entry stays for the caller to remove.
export const promoteQueued = (job: WrittenJob): boolean => updateJob(job.id, current => waitsInQueue(current) ? job : undefined)

const locksDir = (): string => join(stateDir(), 'locks')
const lockPath = (worktree: string): string => join(locksDir(), `${createHash('sha256').update(worktree).digest('hex')}.json`)

// A nonempty directory cannot replace another nonempty directory. Each owner has a unique
// marker so concurrent recovery can only remove the marker of the process that died.
const directoryLock = (kind: 'thread' | 'job' | 'worktree' | 'loaded', key: string, id: string, seconds: number) => {
  mkdirSync(locksDir(), { recursive: true })
  const lock = join(locksDir(), `${kind}-${createHash('sha256').update(key).digest('hex')}`)
  const marker = `${process.pid}-${randomUUID()}`
  const claim = join(locksDir(), marker)
  const { context, name } = {
    thread: { context: `thread ${key} job ${id}`, name: 'settings lock' },
    job: { context: `job ${id}`, name: 'record lock' },
    worktree: { context: `worktree ${key} job ${id}`, name: 'claim lock' },
    loaded: { context: `process ${key}`, name: 'loaded record lock' },
  }[kind]
  mkdirSync(claim)
  let acquired = false

  // Yield the delay so a settings request can wait asynchronously and a record edit synchronously.
  function* acquire() {
    const deadline = performance.now() + seconds * 1000
    writeFileSync(join(claim, marker), id)
    for (;;) {
      try {
        renameSync(claim, lock)
        acquired = true
        return
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST'))) throw error
      }
      const [owner] = readdirSync(lock)
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new Error(`${context} waited ${seconds} seconds for ${name} ${owner}`)
      if (!owner) continue
      const pid = Number(owner.split('-')[0])
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`${context} found invalid ${name} ${owner}`)
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
          throw new Error(`${context} could not check ${name} owner ${owner}. ${error instanceof Error ? error.message : String(error)}`)
        }
        rmSync(join(lock, owner), { force: true })
        continue
      }
      yield Math.min(50, remaining)
    }
  }

  const release = () => {
    if (acquired) rmSync(join(lock, marker))
    else rmSync(claim, { recursive: true, force: true })
  }
  return { acquire, release }
}

export const withSettingsLock = async <T>(target: string, id: string, run: () => Promise<T>): Promise<T> => {
  const lock = directoryLock('thread', target, id, 30)
  try {
    for (const delay of lock.acquire()) await pause(delay)
    return await run()
  } finally {
    lock.release()
  }
}

// The job a worktree lock names. Lock files are written only by claimWorktree, so any other content is a fault to report.
const lockHolder = (path: string): string => {
  const text = readFileSync(path, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const jobId = typeof parsed === 'object' && parsed !== null && 'jobId' in parsed ? parsed.jobId : undefined
  if (typeof jobId !== 'string') throw new Error(`lock ${path} does not name a job: ${JSON.stringify(text)}`)
  return jobId
}

// Reserves a worktree for a job. Claims of one worktree take turns under its claim lock, so of two sends that find its holder
// released only one takes it, and none reads a lock file another is writing or removing. Returns the id of the job that holds
// it, or undefined when the claim succeeded. A holder whose job has an outcome, or no record, has released it.
export const claimWorktree = (worktree: string, jobId: string): string | undefined =>
  holding(directoryLock('worktree', worktree, jobId, 5), () => claimHeldWorktree(worktree, jobId))

const claimHeldWorktree = (worktree: string, jobId: string): string | undefined => {
  const path = lockPath(worktree)
  for (;;) {
    try {
      writeFileSync(path, `${JSON.stringify({ worktree, jobId })}\n`, { flag: 'wx' })
      return undefined
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    const holder = lockHolder(path)
    // A claim is made only for a job already recorded as sent, and a sent record never goes back to queued.
    const holderOpen = existsSync(join(jobsDir(), `${holder}.json`)) && loadSentJob(holder).outcome === null
    if (holderOpen) return holder
    // Released: remove it and take it.
    rmSync(path, { force: true })
  }
}

// The part of a job record that comes from its workspace. A worktree the agent creates has nothing modified yet.
export const recordedWorkspace = (workspace: ResolvedWorkspace): Pick<Job, 'workspace' | 'worktree' | 'branch' | 'baseline'> & { gitSetup: GitSetup } => {
  switch (workspace.kind) {
    case 'existing': return { workspace: { kind: 'existing' }, worktree: workspace.worktree, branch: workspace.branch, baseline: captureBaseline(workspace.worktree), gitSetup: readGitSetup(workspace.worktree) }
    case 'create': return { workspace: { kind: 'create', repo: workspace.repo }, worktree: workspace.worktree, branch: workspace.branch, baseline: { baseCommit: workspace.baseCommit, dirty: {}, branchesAtSend: branchesAhead(workspace.repo, workspace.baseCommit) }, gitSetup: readGitSetup(workspace.repo) }
  }
}

const within = (outer: string, inner: string): boolean => {
  const path = relative(outer, inner)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

// Whether a thread's sandbox lets its agent write a Git directory, git, by its real path.
// unknown when claude-errands cannot tell: an external sandbox, or a thread that reports none.
export type GitAccess = { kind: 'writable' | 'blocked' | 'unknown'; git: string }

// Codex lets a workspaceWrite sandbox write inside each of its roots, the thread's folder among them, except that root's own
// .git tree. Compare canonical paths.
const rootsWrite = (roots: string[], path: string): boolean => roots.some(root => within(root, path) && !within(join(root, '.git'), path))

// A sandbox's extra writable roots that exist, canonical.
const canonicalRoots = (roots: string[]): string[] => roots.filter(root => existsSync(root)).map(root => realpathSync(root))

// The temporary folders a workspaceWrite sandbox lets its agent write beside its roots. Its $TMPDIR is the Codex daemon's, which
// claude-errands cannot read: this process's stands in for it, with the folder that holds the ones macOS gives each user.
const temporaryRoots = (sandbox: { excludeSlashTmp: boolean; excludeTmpdirEnvVar: boolean }): string[] =>
  canonicalRoots([...(sandbox.excludeSlashTmp ? [] : ['/tmp']), ...(sandbox.excludeTmpdirEnvVar ? [] : [tmpdir(), '/var/folders'])])

const commitAccess = (cwd: string, sandbox: SandboxPolicy | undefined, git: string): GitAccess => {
  switch (sandbox?.type) {
    case 'readOnly': return { kind: 'blocked', git }
    case 'dangerFullAccess': return { kind: 'writable', git }
    case 'workspaceWrite': {
      const roots = [cwd, ...sandbox.writableRoots]
      // Codex keeps a root's own .git locked in a temporary folder too.
      const temporary = temporaryRoots(sandbox).some(root => within(root, git)) && !roots.some(root => within(join(root, '.git'), git))
      return { kind: temporary || rootsWrite(roots, git) ? 'writable' : 'blocked', git }
    }
    // External sandboxes do not describe their filesystem rules.
    case 'externalSandbox':
    case undefined:
      return { kind: 'unknown', git }
  }
}

export const gitAccess = (cwd: string, sandbox: SandboxPolicy | undefined, gitDir: string): GitAccess => {
  const policy = sandbox?.type === 'workspaceWrite'
    ? { ...sandbox, writableRoots: canonicalRoots(sandbox.writableRoots) }
    : sandbox
  return commitAccess(realpathSync(cwd), policy, realpathSync(gitDir))
}

// Whether a git directory, named by its real path, is this worktree's and git takes commonDir for the one it shares: its .git
// directory, or the registration of a linked worktree in the common git directory, whose gitdir file leads back to the worktree's
// .git file, also by a path relative to the registration. Only who can write the common git directory can make one there. The
// worktree's own .git file does not count: the job's agent may be able to write it.
const belongsTo = (worktree: string, { gitDir, commonDir }: Pick<CommitGrant, 'gitDir' | 'commonDir'>): boolean => {
  if (!existsSync(gitDir) || realpathSync(gitDir) !== gitDir || !statSync(gitDir).isDirectory()) return false
  const inWorktree = join(worktree, '.git')
  const back = join(gitDir, 'gitdir')
  const inPlace = gitDir === inWorktree
    ? gitDir === commonDir
    : dirname(gitDir) === join(commonDir, 'worktrees') && existsSync(back) && resolve(gitDir, readFileSync(back, 'utf8').trim()) === inWorktree
  return inPlace && commonGitDir({ gitDir }) === commonDir
}

// The grant to commit for the agent of a job sent to a thread that works in cwd, or undefined. access: what sandbox, from the same
// read, lets the agent write of the common git directory. The worktree's .git file, which the agent can have written, may lead to a
// git directory it made, or to another repository of the person.
export const commitGrantFor = (job: Pick<Job, 'workspace' | 'worktree' | 'branch'>, cwd: string, sandbox: SandboxPolicy | undefined, access: GitAccess): CommitGrant | undefined => {
  if (job.workspace.kind !== 'existing' || sandbox?.type !== 'workspaceWrite' || access.kind !== 'blocked') return undefined
  const gitDir = realpathSync(git(job.worktree, 'rev-parse', '--absolute-git-dir').trim())
  const grant = { gitDir, commonDir: access.git, branch: job.branch }
  return gitAccess(cwd, sandbox, gitDir).kind === 'blocked' && belongsTo(job.worktree, grant) ? grant : undefined
}

const INSTEAD_OF_COMMITTING = 'leave your changes uncommitted and list the files and changes for each requested commit in your final answer'

// Runs what commits for a job's agent while the job is open for it, under the job's lock, so that a commit is either in the change
// report or refused. run is synchronous, as the lock is released when it returns, and must not take the lock again. What it throws
// goes through. reason is for the agent to read.
export const withCommitGrant = <T>(jobId: string, run: (job: SentJob, grant: CommitGrant) => T): { kind: 'ran'; result: T } | { kind: 'refused'; reason: string } => withJobLock(jobId, () => {
  const refused = (reason: string) => ({ kind: 'refused', reason }) as const
  const job = loadRecord(jobId)
  if (isTalk(job)) return refused(`job ${jobId} is a talk, which changes no file, so there is nothing of it to commit`)
  if (job.delivery === 'queued' || job.delivery === 'refused') return refused(`job ${jobId} never reached an agent (its delivery is ${job.delivery}), so there is nothing of it to commit`)
  const { commitGrant, commitsClosedAt, outcome, worktree } = job
  if (commitGrant === undefined) return refused(`job ${jobId} was sent without a grant to commit with this tool; follow what its message says about commits`)
  if (outcome !== null) return refused(`job ${jobId} has already ended ${outcome.kind}; ${INSTEAD_OF_COMMITTING}`)
  if (commitsClosedAt !== undefined) return refused(`the commits of job ${jobId} are closed, because Claude is reading its changes; ${INSTEAD_OF_COMMITTING}`)
  if (!belongsTo(worktree, commitGrant)) return refused(`the git directory ${commitGrant.gitDir} no longer belongs to the worktree ${worktree}; ${INSTEAD_OF_COMMITTING}`)
  return { kind: 'ran', result: run(job, commitGrant) }
})

// Ends the commits on the agent's behalf before the changes are read, and leaves a job without a grant as it is.
export const closeCommits = (id: string): void => {
  updateSentJob(id, current => current.commitGrant === undefined || current.commitsClosedAt !== undefined ? undefined : { ...current, commitsClosedAt: new Date().toISOString() })
}

// Whether a thread working in cwd is working on this worktree: the same directory, or one inside it.
// Both sides are resolved through the filesystem, so a trailing slash or a symlink does not matter.
// A cwd that no longer exists belongs to nothing.
export const worktreeHolds = (worktree: string, cwd: string): boolean => existsSync(cwd) && within(worktree, realpathSync(cwd))

// Why a thread working in cwd must not take a job for this workspace, or null when it may. sandbox is the thread's, from the
// same read as the job's commit paragraph; undefined when it is not known (pi, omp, or a Codex thread whose settings could
// not be read), and then only the thread's folder counts.
export const threadRefusal = (workspace: ResolvedWorkspace, target: string, cwd: string, sandbox: SandboxPolicy | undefined): string | null => {
  const folder = existsSync(cwd) ? realpathSync(cwd) : undefined
  const folderHolds = (path: string): boolean => folder !== undefined && within(folder, path)
  switch (workspace.kind) {
    case 'existing':
      return worktreeHolds(workspace.worktree, cwd) || folderHolds(workspace.worktree)
        ? null
        : `thread ${target} works in ${cwd}, which neither holds nor is inside the brief's worktree ${workspace.worktree}; pick a thread with: targets`
    case 'create': {
      // The folder holds the repository and the worktree, so a brief for one project does not reach a session on another.
      const project = [['repository', workspace.repo], ['worktree', workspace.worktree]] as const
      const missing = project.find(([, path]) => !folderHolds(path))
      if (missing !== undefined) return `thread ${target} works in ${cwd}, which does not hold the ${missing[0]} ${missing[1]}; Codex can write only inside the folder it works in; pick a thread with: targets`
      // git worktree add writes the branch and the worktree's registration into the common git directory. A known sandbox
      // can let the agent write it outside the folder, or in the folder's .git when that is a writable root.
      const sandboxWrites = (path: string): boolean => sandbox?.type === 'dangerFullAccess'
        || (sandbox?.type === 'workspaceWrite' && rootsWrite([...(folder === undefined ? [] : [folder]), ...canonicalRoots(sandbox.writableRoots)], path))
      if (!folderHolds(workspace.commonDir) && !sandboxWrites(workspace.commonDir)) {
        return `thread ${target} works in ${cwd}, which does not hold the common git directory ${workspace.commonDir}; Codex can write only inside the folder it works in and the thread's writable roots; pick a thread with: targets`
      }
      // A submodule's lies inside the superproject's, at .git/modules/<name>.
      if (folder !== undefined && within(join(folder, '.git'), workspace.commonDir) && !sandboxWrites(workspace.commonDir)) {
        return `the common git directory ${workspace.commonDir} is at or inside the .git directory of the folder thread ${target} works in, ${cwd}, which Codex keeps read-only unless the thread lists it as a writable root; start that Codex session with --add-dir ${workspace.commonDir}, or pick another thread with: targets`
      }
      return null
    }
  }
}

// Wrapped in ' with each ' written as '\'', so a POSIX shell reads the value as one word and runs nothing in it.
const shellQuoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

// The command a create job's agent runs first, with every value from the validated brief quoted.
export const worktreeAddCommand = (fields: { repo: string; branch: string; worktree: string; baseCommit: string }): string =>
  `git -C ${shellQuoted(fields.repo)} worktree add -b ${shellQuoted(fields.branch)} ${shellQuoted(fields.worktree)} ${shellQuoted(fields.baseCommit)}`

// The line a job's message starts with, before the agent reads its brief.
export const firstStep = (job: Pick<Job, 'workspace' | 'branch' | 'worktree' | 'baseline'>): string | null => {
  switch (job.workspace.kind) {
    case 'existing': return null
    case 'create': return `First create the job's worktree: ${worktreeAddCommand({ repo: job.workspace.repo, branch: job.branch, worktree: job.worktree, baseCommit: job.baseline.baseCommit })}`
  }
}

// What is wrong with the worktree a create job's agent was to make, checked when the turn ends; empty when nothing is.
export const createdWorktreeProblems = (job: SentJob): string[] => {
  switch (job.workspace.kind) {
    case 'existing': return []
    case 'create': {
      if (!existsSync(job.worktree)) return [`worktree ${job.worktree} does not exist`]
      const toplevel = gitResult(job.worktree, ['rev-parse', '--show-toplevel'])
      if (toplevel.status !== 0 || realpathSync(toplevel.stdout.trim()) !== realpathSync(job.worktree)) return [`worktree ${job.worktree} is not the root of a git work tree`]
      const problems: string[] = []
      const commonDir = commonGitDir(job.worktree)
      if (commonDir !== commonGitDir(job.workspace.repo)) problems.push(`worktree ${job.worktree} belongs to the repository whose git directory is ${commonDir}, not to ${job.workspace.repo}`)
      const branch = git(job.worktree, 'branch', '--show-current').trim()
      if (branch !== job.branch) problems.push(`worktree ${job.worktree} is on branch "${branch}", the job's branch is "${job.branch}"`)
      // Exit 1 is "not an ancestor"; any other failure, such as a base commit this repository lacks, says the same.
      const ancestor = gitResult(job.worktree, ['merge-base', '--is-ancestor', job.baseline.baseCommit, 'HEAD'])
      if (ancestor.status !== 0) problems.push(`worktree ${job.worktree} does not descend from the base commit ${job.baseline.baseCommit}`)
      return problems
    }
  }
}
