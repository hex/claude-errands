// ABOUTME: Reports how the turn ended and what changed in the job's worktree.
// ABOUTME: A completed turn without a valid worktree it was to create ends as no-worktree.
import { reportChanges } from './changes.ts'
import { createdWorktreeProblems, type StoredJob, type Outcome } from './job.ts'
import type { EndedTurn } from './transport.ts'

export type OutcomeKind = 'completed' | 'failed' | 'no-worktree'

export const classify = (turn: EndedTurn): EndedTurn['status'] => turn.status

// A worktree the agent was to create is checked first: without it there is nothing to report changes from. A failed
// turn still ends failed, with its error ahead of the failed checks.
export const captureOutcome = (job: StoredJob, turn: EndedTurn): Outcome => {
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
