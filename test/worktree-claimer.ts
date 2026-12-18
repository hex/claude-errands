// ABOUTME: Records a sending job and claims its worktree at a given moment, so many of these race for one worktree.
// ABOUTME: Prints "claimed <job id>", or "held <holder>" when another job holds the worktree.
import { claimWorktree, saveJob } from '../src/job.ts'

const [worktree, id, at] = process.argv.slice(2)
if (!worktree || !id || !at) throw new Error('Expected a worktree, a job id and a start time in ms')
saveJob({
  id, transport: 'codex', target: 'thread-a', message: 'Reply.', briefPath: '/briefs/a.md', briefCopy: '/briefs/a.md', workspace: { kind: 'existing' },
  worktree, branch: 'main', baseline: { baseCommit: 'abc', dirty: {} }, allowedPaths: [], settings: { kind: 'unchanged', reason: 'No mode.' },
  sessionId: null, sentAt: new Date().toISOString(), delivery: 'sending', outcome: null,
})
// Spin rather than sleep, so every racer claims within the same millisecond or so.
while (Date.now() < Number(at)) continue
const holder = claimWorktree(worktree, id)
console.log(holder === undefined ? `claimed ${id}` : `held ${holder}`)
