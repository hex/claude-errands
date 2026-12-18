// ABOUTME: The $.state contract of the claude-errands mod: what it last learned about live Codex, pi and
// ABOUTME: omp sessions working in or below this Claude session's directory, and what Claude was told of them.

export type Agent = 'codex' | 'pi' | 'omp'

// The checks cli.ts nearby runs: one asks the Codex daemon, the other every pi and omp session's socket.
export type Check = 'codex' | 'pi/omp'

// This Claude session's jobs to one agent session, as cli.ts nearby counts them for an idle one: open counts the queued ones
// still waiting and the sent ones with no outcome (sending, sent, unknown); last is the id of the newest one in any state, null
// for none.
export type JobsFromClaude = { open: number; last: string | null }

// What cli.ts nearby lists of a session whatever its status. id is the send target: a bare Codex thread id, or pi:<session id>
// or omp:<session id>. relativeCwd is the cwd relative to the session's directory, symlinks resolved, '.' when equal.
export type SessionFields<A extends Agent> = {
  agent: A
  id: string
  name: string | null
  cwd: string
  relativeCwd: string
}

// One session as cli.ts nearby lists it. status is the session's, whoever started its turn; turnStartedAt is null when idle,
// and may be when busy. An idle one has this Claude session's jobs to it; nearby prints null jobs for a busy one.
export type AgentSession<A extends Agent = Agent> = SessionFields<A> &
  ({ status: 'idle'; turnStartedAt: null; jobs: JobsFromClaude } | { status: 'working' | 'needsApproval'; turnStartedAt: string | null })

// A session as the mod keeps it: a busy one with when its turn began, in ms since the epoch.
export type NearbySession<A extends Agent = Agent> = SessionFields<A> &
  ({ status: 'idle'; jobs: JobsFromClaude } | { status: 'working' | 'needsApproval'; busySince: number })

// What one check found: the sessions it listed, or why it failed, which leaves its sessions unknown.
export type CheckResult<A extends Agent> = { kind: 'listed'; sessions: NearbySession<A>[] } | { kind: 'failed'; reason: string }

export type AgentsNearby =
  | { kind: 'unpolled' }
  // cli.ts nearby itself failed, so no check's sessions are known.
  | { kind: 'failed'; reason: string }
  | { kind: 'checked'; codex: CheckResult<'codex'>; piOmp: CheckResult<'pi' | 'omp'> }

// The footer's agents line as plain data, drawn by the footer's own Text or, while a session works, by
// hooks/sessions.tsx, which animates the spinner and the elapsed time between the footer's redraws.
export type LineSegment =
  | { kind: 'agent'; key: string; agent: Agent }
  | { kind: 'text'; key: string; text: string; style: 'plain' | 'dim' | 'warning' }
  | { kind: 'spinner'; key: string }
  | { kind: 'elapsed'; key: string; busySince: number }

// now is the footer's clock when it drew, in ms since the epoch.
export type SessionsLineProps = { segments: LineSegment[]; now: number }

declare module 'claude-code' {
  interface PluginState {
    // agentsNearby is kept under a shape tag, so a value an earlier version of the mod stored, in another shape, reads as unpolled.
    // agentsTold: the target ids of the sessions last named to Claude in this conversation, sorted and comma-joined; null for none.
    // reminded: per target id, the newest job from this Claude session (JobsFromClaude's last) when Claude was last reminded to
    // send that session its next part; a session never reminded has no key.
    'claude-errands': { agentsNearby: Shaped<AgentsNearby>; agentsTold: string | null; reminded: Record<string, string | null> }
  }
}
