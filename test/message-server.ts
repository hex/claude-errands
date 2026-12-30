// ABOUTME: Runs the message_claude server the way Codex starts it, as a process of its own on stdin and stdout, with the job of each
// ABOUTME: turn taken from a JSON argument that maps turn ids to answers, or fails for a turn it maps to a string.
import { serve } from '../codex/server.ts'
import type { TurnJob } from '../src/talk.ts'

const turns = JSON.parse(process.argv[2] ?? '{}') as Record<string, TurnJob | string>
serve(async (_threadId, turnId) => {
  const answer = turns[turnId] ?? { kind: 'none' }
  if (typeof answer === 'string') throw new Error(answer)
  return answer
})
