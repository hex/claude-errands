// ABOUTME: The rules for a queued job: whether the job before it lets it go out, and the settings it goes out under.
// ABOUTME: Both are pure. drain in cli.ts reads the records and Claude's mode record and acts on what they return.
import { decideAccess, type AccessDecision } from './access.ts'
import { isTalk, type QueuedJob, type StoredJob } from './job.ts'
import type { NewestModeRecord } from './mode.ts'
import type { SendAccess } from './transport.ts'

export type NextStep = { kind: 'wait' } | { kind: 'send' } | { kind: 'cancel'; error: string }

// A queued job goes out once the job before it completed with nothing outside its allow-list. Any other end cancels it,
// and its own successors in turn.
export const nextStep = (predecessor: StoredJob): NextStep => {
  const { id, outcome } = predecessor
  if (isTalk(predecessor)) throw new Error(`cannot queue a build behind talk ${id}`)
  if (outcome === null) return { kind: 'wait' }
  if (outcome.blockedMessages !== undefined) return { kind: 'cancel', error: `predecessor ${id} ended blocked: its agent waits for an answer to ${outcome.blockedMessages.join(', ')}` }
  if (outcome.kind !== 'completed') return { kind: 'cancel', error: `predecessor ${id} ended ${outcome.kind}` }
  if (outcome.changes === null) throw new Error(`job ${id} completed with no change report`)
  const outside = outcome.changes.outsideAllowList
  if (outside.length > 0) return { kind: 'cancel', error: `predecessor ${id} ended completed with changes outside its allow-list: ${outside.join(', ')}` }
  return { kind: 'send' }
}

const unchanged = (reason: string): Extract<AccessDecision, { kind: 'unchanged' }> => ({ kind: 'unchanged', reason })

// The mode Claude had when the job was queued sets its settings only while Claude's newest mode record, at any age, names
// that mode for the Claude process that queued it. Otherwise the job runs under the thread's own settings.
export const queuedAccess = (job: QueuedJob, newest: NewestModeRecord): SendAccess['decide'] => {
  const { id, access } = job
  if (isTalk(job)) throw new Error(`cannot queue talk ${id}`)
  if (access.kind === 'unknown') return unchanged(`No Claude permission mode was known when job ${job.id} was queued.`)
  if (newest.kind === 'missing') return unchanged(`Claude's permission mode record for session ${job.sessionId} is gone.`)
  const { claudePid, mode } = newest.record
  if (claudePid !== job.claudePid) {
    return unchanged(`Claude's newest permission mode record for session ${job.sessionId} is for process ${claudePid}, not process ${job.claudePid}, which queued job ${job.id}.`)
  }
  if (mode !== access.mode) return unchanged(`Claude's permission mode changed from ${access.mode} to ${String(mode)} after job ${job.id} was queued.`)
  return decideAccess(access.mode, { networkAllowed: access.networkAllowed })
}
