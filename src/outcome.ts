// ABOUTME: Reports how the turn ended and what changed in the job's worktree.
// ABOUTME: A completed turn without a valid worktree it was to create ends as no-worktree, and one that left Claude a question
// ABOUTME: nobody answered ends as blocked.
import { reportChanges } from './changes.ts'
import { createdWorktreeProblems, type SentJob, type Outcome, type TalkOutcome } from './job.ts'
import type { EndedTurn } from './transport.ts'

export type OutcomeKind = 'completed' | 'failed' | 'no-worktree' | 'blocked'

export const classify = (turn: EndedTurn): EndedTurn['status'] => turn.status

// A worktree the agent was to create is checked first: without it there is nothing to report changes from. A failed
// turn still ends failed, with its error ahead of the failed checks.
export const captureOutcome = (job: SentJob, turn: EndedTurn): Outcome => {
  const capturedAt = new Date().toISOString()
  const runFacts = { ...(turn.userIntervened === true ? { userIntervened: true as const } : {}), ...(turn.resumedAfterRestart === true ? { resumedAfterRestart: true as const } : {}) }
  const problems = createdWorktreeProblems(job)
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
