// ABOUTME: Runs the message_claude server the way Codex starts it, as a process of its own on stdin and stdout, with the job of each
// ABOUTME: turn taken from a JSON argument that maps turn ids to answers, or fails for a turn it maps to a string.
import { inboxFor } from '../src/inbox.ts'
import { serve } from '../codex/server.ts'
import type { TurnJob } from '../src/talk.ts'

const turns = JSON.parse(process.argv[2] ?? '{}') as Record<string, TurnJob | string>
const jobOfTurn = async (_threadId: string, turnId: string): Promise<TurnJob> => {
  const answer = turns[turnId] ?? { kind: 'none' }
  if (typeof answer === 'string') throw new Error(answer)
  return answer
}
const inbox = inboxFor(() => [10, 11, 20].map(pid => pid + ' S Wed Dec 16 09:20:22 2026').join('\n'))
serve({ jobOfTurn, inbox, threadCwd: async thread => {
  if (thread !== 'thread-a') throw new Error('thread unavailable')
  return process.env.XDG_STATE_HOME ?? ''
} })
