// ABOUTME: Tests how turn status determines the outcome and how a job that creates
// ABOUTME: its own worktree reports changes against real git.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readGitSetup } from '../src/git-setup.ts'
import type { Job } from '../src/job.ts'
import { captureOutcome, captureTalkOutcome, classify, withUnanswered } from '../src/outcome.ts'

test('a completed talk with an unanswered question stays blocked without a worktree report', () => {
  const { capturedAt, ...outcome } = withUnanswered(captureTalkOutcome({
    kind: 'ended', status: 'completed', finalMessage: 'Which branch?', error: null, resumedAfterRestart: true,
  }), ['m2'])
  assert.deepEqual(outcome, { kind: 'blocked', finalMessage: 'Which branch?', error: null, changes: null, resumedAfterRestart: true, blockedMessages: ['m2'] })
})

test('a completed turn stays completed when the agent asks a question', () => {
  assert.equal(classify({ kind: 'ended', status: 'completed', finalMessage: 'Which file?', error: null }), 'completed')
})
test('a completed turn without a final answer stays completed', () => {
  assert.equal(classify({ kind: 'ended', status: 'completed', finalMessage: null, error: null }), 'completed')
})
test('a failed turn stays failed even if the answer says the work is done', () => {
  assert.equal(classify({ kind: 'ended', status: 'failed', finalMessage: 'Did it.', error: '{"message":"boom"}' }), 'failed')
})

const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-outcome-')))
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args], { encoding: 'utf8' })
const createJob = (): Job => {
  const repo = temp()
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'initial')
  return {
    id: 'errand-1', transport: 'codex', target: 'thread-a', message: 'Read /state/errand-1.brief.md in full.', briefPath: '/briefs/a.md', briefCopy: '/state/errand-1.brief.md',
    workspace: { kind: 'create', repo }, worktree: join(temp(), 'wt'), branch: 'job', baseline: { baseCommit: git(repo, 'rev-parse', 'HEAD').trim(), dirty: {} },
    allowedPaths: ['src/**'], sessionId: null, sentAt: '2026-10-19T00:00:00.000Z', delivery: 'sent', outcome: null,
  }
}
const completedTurn = { kind: 'ended', status: 'completed', finalMessage: 'Made it.', error: null } as const
test('a create job whose worktree was never made ends no-worktree, with no change report, also when its agent waits for an answer', () => {
  const job = createJob()
  const { capturedAt: _, ...outcome } = withUnanswered(captureOutcome(job, completedTurn), ['m1'])
  assert.deepEqual(outcome, { kind: 'no-worktree', finalMessage: 'Made it.', error: `worktree ${job.worktree} does not exist`, changes: null })
})
test('a create job whose turn failed without making the worktree ends failed, with the turn error and the missing worktree', () => {
  const job = createJob()
  const { capturedAt: _, ...outcome } = captureOutcome(job, { kind: 'ended', status: 'failed', finalMessage: null, error: 'OAuth refresh failed: invalid_grant' })
  assert.deepEqual(outcome, { kind: 'failed', finalMessage: null, error: `OAuth refresh failed: invalid_grant; worktree ${job.worktree} does not exist`, changes: null })
})
test('a create job whose turn failed with no error and no worktree ends failed, with only the worktree check as the error', () => {
  const job = createJob()
  const { capturedAt: _, ...outcome } = captureOutcome(job, { kind: 'ended', status: 'failed', finalMessage: 'Stopped.', error: null })
  assert.deepEqual(outcome, { kind: 'failed', finalMessage: 'Stopped.', error: `worktree ${job.worktree} does not exist`, changes: null })
})
test('settings and hooks that only the worktree of a create job has are named, and those the repository had at the send are not', () => {
  const job = createJob()
  if (job.workspace.kind !== 'create') throw new Error('createJob makes a create job')
  const { repo } = job.workspace
  git(repo, 'config', 'extensions.worktreeConfig', 'true')
  git(repo, 'config', 'core.hooksPath', '.hooks')
  mkdirSync(join(repo, '.hooks'))
  writeFileSync(join(repo, '.hooks', 'pre-commit'), '#!/bin/sh\n')
  git(repo, 'add', '-A')
  git(repo, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'add hooks')
  const sent: Job = { ...job, baseline: { baseCommit: git(repo, 'rev-parse', 'HEAD').trim(), dirty: {} }, gitSetup: readGitSetup(repo) }
  git(repo, 'worktree', 'add', '-q', '-b', 'job', job.worktree)
  assert.equal(captureOutcome(sent, completedTurn).gitSetupChanges, undefined)
  git(job.worktree, 'config', '--worktree', 'core.editor', 'planted')
  writeFileSync(join(job.worktree, '.hooks', 'commit-msg'), '#!/bin/sh\n')
  assert.deepEqual(captureOutcome(sent, completedTurn).gitSetupChanges, ['core.editor', 'core.hooksPath/commit-msg'])
  // Also when the worktree fails a check: Claude may still run git there.
  git(job.worktree, 'checkout', '-q', '-b', 'other')
  const moved = captureOutcome(sent, completedTurn)
  assert.deepEqual([moved.kind, moved.gitSetupChanges], ['no-worktree', ['core.editor', 'core.hooksPath/commit-msg']])
})
test('a create job whose worktree is in place is classified and its changes reported against the base', () => {
  const job = createJob()
  if (job.workspace.kind !== 'create') throw new Error('createJob makes a create job')
  git(job.workspace.repo, 'worktree', 'add', '-q', '-b', 'job', job.worktree, job.baseline.baseCommit)
  writeFileSync(join(job.worktree, 'notes.txt'), 'outside\n')
  git(job.worktree, 'add', '-A')
  git(job.worktree, 'commit', '-q', '-m', 'add notes')
  const { capturedAt: _, changes, ...outcome } = captureOutcome(job, completedTurn)
  assert.deepEqual(outcome, { kind: 'completed', finalMessage: 'Made it.', error: null })
  assert.deepEqual([changes?.commits.map(commit => commit.split(' ').slice(1).join(' ')), changes?.outsideAllowList], [['add notes'], ['notes.txt']])
})
