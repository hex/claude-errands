// ABOUTME: The types claude-errands' message commands and its Codex protocol code share: which job a Codex turn belongs to,
// ABOUTME: and what became of a message handed to a running turn.
import type { SentJob, TalkJob } from './job.ts'

// The job whose brief started a turn, or started the turn that this one resumes after a daemon restart.
export type TurnJob =
  | { kind: 'job'; jobId: string; turnId: string }
  // A turn the person started, or a turn the thread does not hold.
  | { kind: 'none' }
  | { kind: 'ambiguous'; reason: string }

export type SteerResult =
  | { kind: 'sent'; turnId: string }
  // The job's turn ended before the message reached it, so nothing was sent.
  | { kind: 'ended' }
  | { kind: 'notStarted' }
  // The turn waits for the person to answer an approval; nothing was sent.
  | { kind: 'waitingOnApproval' }
  | { kind: 'refused'; reason: string }
  // The daemon's answer was lost, so the message may have reached the turn. It must not be sent again by itself.
  | { kind: 'unknown'; reason: string }

export type JobOfTurn = (threadId: string, turnId: string) => Promise<TurnJob>
// message.id becomes the message's client id on the turn.
export type SteerJob = (job: SentJob | TalkJob, message: { id: string; text: string }) => Promise<SteerResult>
