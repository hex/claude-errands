// ABOUTME: The types claude-errands' message commands and its Codex protocol code share: which job a Codex turn belongs to,
// ABOUTME: and what became of a message handed to a running turn.
import type { SentJob, TalkJob } from './job.ts'

// The job whose brief started a turn, or started the turn that this one resumes after a daemon restart.
export type TurnJob =
  | { kind: 'job'; jobId: string; turnId: string }
  // A turn the person started.
  | { kind: 'none' }
  // The turn's job cannot be told, a turn the thread does not hold included.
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

// One Claude Code process: its pid and the second it started, so a later process with the same pid is another listener.
export type ListenerId = `${number}-${number}`
// A Claude Code process that takes messages from Codex turns no job started. root: its project folder, symlinks resolved.
// readerPid: the process that hands it the messages; when the plugin reloads, the next reader takes the place of this one.
export type Listener = { id: ListenerId; claudePid: number; startedAt: string; root: string; readerPid: number }
// One reader of one listener's messages.
export type ListenerReader = Pick<Listener, 'id' | 'readerPid'>

// Numbered from d1 for each listener, in the order they were stored.
export type DirectMessageId = `d${number}`
// A message from a turn the person started in Codex. cwd: the thread's folder. blocked: Codex cannot go on without an answer.
// heardAt: when the message entered Claude's conversation; until then a reader is given it again.
export type DirectMessage = {
  id: DirectMessageId; listener: ListenerId; threadId: string; turnId: string; callId: string; cwd: string; text: string; blocked: boolean
  storedAt: string; heardAt: string | null
}
export type DirectCall = Pick<DirectMessage, 'threadId' | 'turnId' | 'callId' | 'cwd' | 'text' | 'blocked'>

export type DirectResult =
  | { kind: 'stored'; message: DirectMessage }
  // No Claude is open in cwd or a folder above it, so nothing was stored.
  | { kind: 'nobody' }
  // Several are open in the nearest such folder and the call named none, so nothing was stored.
  | { kind: 'choose'; listeners: Listener[] }
  // to names no Claude that is open and holds cwd.
  | { kind: 'refused'; reason: string }

export type Inbox = {
  // Makes readerPid the one reader of this Claude's messages.
  listen: (claude: { pid: number; startedAt: Date }, root: string, readerPid: number) => Listener
  // Ends the listening of this reader; a reader that another has replaced changes nothing.
  close: (reader: ListenerReader) => void
  // The messages Claude has not heard, oldest first, or replaced when another reader has taken over.
  unheard: (reader: ListenerReader) => { kind: 'messages'; messages: DirectMessage[] } | { kind: 'replaced' }
  markHeard: (reader: ListenerReader, id: DirectMessageId) => void
  store: (call: DirectCall, to: ListenerId | undefined) => DirectResult
}
