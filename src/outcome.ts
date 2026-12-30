// ABOUTME: Reports how the turn ended and what changed in the job's worktree.
// ABOUTME: A completed turn without a valid worktree ends as no-worktree, and one that left Claude a question nobody answered
// ABOUTME: ends as blocked.
import { reportChanges } from './changes.ts'
import { gitSetupChange, setupOnlyIn } from './git-setup.ts'
import { createdWorktreeProblems, type SentJob, type Outcome, type TalkOutcome } from './job.ts'
import type { EndedTurn } from './transport.ts'

export type OutcomeKind = 'completed' | 'failed' | 'no-worktree' | 'blocked'

export const classify = (turn: EndedTurn): EndedTurn['status'] => turn.status

// What is wrong with the job's worktree, and the git settings and hooks that changed there since the send. Git takes a folder's
// commits and index from the git directory the folder leads to, so a report from another one would say nothing about the job.
// The new path is quoted: the job's agent may have chosen it.
const worktreeState = (job: SentJob): { problems: string[]; changed: string[] } => {
  if (job.gitSetup === undefined) return { problems: createdWorktreeProblems(job), changed: [] }
  const { folder, gitDir } = job.gitSetup
  const change = gitSetupChange(job.gitSetup)
  switch (change.kind) {
    case 'moved': return { problems: [`${folder} leads git to ${JSON.stringify(change.gitDir)}, and led to ${gitDir} when the job was sent. Run no git command there until the user has looked at it`], changed: [] }
    case 'same': {
      const created = job.workspace.kind === 'create' ? setupOnlyIn(job.worktree, job.gitSetup) : []
      return { problems: createdWorktreeProblems(job), changed: [...new Set([...change.names, ...created])].sort() }
    }
  }
}

// The worktree is checked first: without the job's own there is nothing to report changes from. A failed turn still ends
// failed, with its error ahead of the failed checks.
export const captureOutcome = (job: SentJob, turn: EndedTurn): Outcome => {
  const capturedAt = new Date().toISOString()
  const { problems, changed } = worktreeState(job)
  const runFacts = {
    ...(turn.userIntervened === true ? { userIntervened: true as const } : {}), ...(turn.resumedAfterRestart === true ? { resumedAfterRestart: true as const } : {}),
    ...(changed.length === 0 ? {} : { gitSetupChanges: changed }),
  }
  if (problems.length > 0) {
    const kind = turn.status === 'failed' ? 'failed' : 'no-worktree'
    const error = (turn.status === 'failed' && turn.error !== null ? [turn.error, ...problems] : problems).join('; ')
    return { kind, finalMessage: turn.finalMessage, error, changes: null, capturedAt, ...runFacts }
  }
  return { kind: classify(turn), finalMessage: turn.finalMessage, error: turn.error, changes: reportChanges(job.worktree, job.baseline, job.allowedPaths), capturedAt, ...runFacts }
}

export const captureTalkOutcome = (turn: EndedTurn): TalkOutcome => ({
  kind: turn.status, finalMessage: turn.finalMessage, error: turn.error, capturedAt: new Date().toISOString(), changes: null,
  ...(turn.resumedAfterRestart ? { resumedAfterRestart: true } : {}),
})

// The outcome of a job whose agent sent the messages unansweredBlocked names, which say that it cannot go on without an answer
// and which no tell answered.
export function withUnanswered(outcome: TalkOutcome, unansweredBlocked: string[]): TalkOutcome
export function withUnanswered(outcome: Outcome, unansweredBlocked: string[]): Outcome
export function withUnanswered(outcome: Outcome, unansweredBlocked: string[]): Outcome {
  return outcome.kind === 'completed' && unansweredBlocked.length > 0 ? { ...outcome, kind: 'blocked', blockedMessages: unansweredBlocked } : outcome
}
