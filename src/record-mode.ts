// ABOUTME: Claude Code's PreToolUse hook for Bash: records the session's live permission mode before the command runs, for
// ABOUTME: send to read. It never blocks the call: a failure exits 1, which Claude Code reports and runs the command anyway.
import { readFileSync } from 'node:fs'
import { recordMode } from './mode.ts'

// Claude Code starts the hook itself, so the hook's parent is the Claude process whose tool call it precedes.
try {
  recordMode(readFileSync(0, 'utf8'), process.ppid, new Date())
} catch (error) {
  console.error(`claude-errands: could not record Claude's permission mode: ${error instanceof Error ? error.message : String(error)}`)
  // Exit code 2 would block the tool call.
  process.exitCode = 1
}
