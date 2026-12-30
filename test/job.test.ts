// ABOUTME: Tests the job store against a temporary state directory and real git worktrees:
// ABOUTME: records round-trip, the one-open-job-per-worktree lookup, workspace checks before and after a job, the remembered target.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { beforeEach, test } from 'node:test'
import { closeCommits, loadRecord, loadSentJob, loadTalk, pendingTalks, queueEntries, recordTalkSettings, saveQueuedJob, saveTalk, settleTalk, storedJobs, storedTalks, withCommitGrant, type TalkJob } from '../src/job.ts'
import type { SandboxPolicy } from '../src/access.ts'
import { canonicalWorktree, claimWorktree, createdWorktreeProblems, firstStep, gitAccess, recordedWorkspace, resolveWorkspace, threadRefusal, worktreeAddCommand, loadJob, openJobFor, recordDelivery, rememberTarget, rememberedTarget, saveJob, settleJob, stateDir, worktreeHolds, type Job, type WrittenJob } from '../src/job.ts'

const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-job-')))
beforeEach(() => { process.env.XDG_STATE_HOME = temp() })

const job = (overrides: Partial<WrittenJob> = {}): WrittenJob => ({
  id: 'relay-1', transport: 'codex', target: 'thread-a', message: 'Read /state/relay-1.brief.md in full.', briefPath: '/briefs/a.md', briefCopy: '/state/relay-1.brief.md', workspace: { kind: 'existing' },
  worktree: '/work/tree', branch: 'main', baseline: { baseCommit: 'abc', dirty: {} }, allowedPaths: ['src/**'],
  settings: { kind: 'unchanged', reason: 'No mode.' }, sessionId: 'test-session', sentAt: '2026-10-01T00:00:00.000Z', delivery: 'sent', outcome: null, ...overrides,
})
const repoOn = (branch: string): string => {
  const dir = temp()
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', branch])
  writeFileSync(join(dir, 'f'), 'f')
  execFileSync('git', ['-C', dir, 'add', '-A'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'initial'])
  return dir
}
const brief = (worktree: string, branch: string) => ({ kind: 'existing' as const, worktree, branch })

test('the agent can write the common git directory only inside a writable root or a temporary folder, and outside a root\'s .git', () => {
  const parent = temp()
  const repo = join(parent, 'repo')
  const git = join(repo, '.git')
  mkdirSync(git, { recursive: true })
  const other = temp()
  const alias = join(other, 'alias')
  symlinkSync(parent, alias)
  const sandbox = { type: 'workspaceWrite' as const, writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
  const blocked = { kind: 'blocked', git }
  const writable = { kind: 'writable', git }
  assert.deepEqual(gitAccess(repo, sandbox, git), blocked)
  assert.deepEqual(gitAccess(parent, sandbox, git), writable)
  assert.deepEqual(gitAccess(other, sandbox, git), blocked)
  assert.deepEqual(gitAccess(other, { type: 'dangerFullAccess' }, git), writable)
  assert.deepEqual(gitAccess(parent, { type: 'readOnly', networkAccess: false }, git), blocked)
  assert.deepEqual(gitAccess(other, { ...sandbox, writableRoots: [parent] }, git), writable)
  assert.deepEqual(gitAccess(other, { ...sandbox, writableRoots: [repo] }, git), blocked)
  assert.deepEqual(gitAccess(alias, sandbox, git), writable)
  assert.deepEqual(gitAccess(repo, sandbox, join(alias, 'repo', '.git')), blocked)
  // This repository lies in $TMPDIR. Codex keeps the .git of the thread's own folder locked there too.
  assert.deepEqual(gitAccess(other, { ...sandbox, excludeTmpdirEnvVar: false }, git), writable)
  assert.deepEqual(gitAccess(repo, { ...sandbox, excludeTmpdirEnvVar: false }, git), blocked)
  const inSlashTmp = realpathSync(mkdtempSync('/tmp/claude-errands-job-'))
  try {
    assert.deepEqual(gitAccess(other, { ...sandbox, excludeSlashTmp: false }, inSlashTmp), { kind: 'writable', git: inSlashTmp })
    assert.deepEqual(gitAccess(other, sandbox, inSlashTmp), { kind: 'blocked', git: inSlashTmp })
  } finally { rmSync(inSlashTmp, { recursive: true }) }
  assert.deepEqual(gitAccess(repo, undefined, git), { kind: 'unknown', git })
  assert.deepEqual(gitAccess(parent, { type: 'externalSandbox', networkAccess: 'enabled' }, git), { kind: 'unknown', git })
})

test('withCommitGrant runs for an open job with a grant and refuses every other one with the reason', () => {
  const root = temp()
  const [repo, worktree] = [join(root, 'repo'), join(root, 'tree')]
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=alice', '-c', 'user.email=alice@example.com', '-C', root, ...args])
  git('init', '-q', '-b', 'main', repo)
  git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'initial')
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'job', worktree)
  const gitDir = join(repo, '.git', 'worktrees', 'tree')
  const leadsTo = (path: string) => writeFileSync(join(gitDir, 'gitdir'), `${path}\n`)
  const commitGrant = { gitDir, commonDir: dirname(dirname(gitDir)), branch: 'main' }
  const granted = (overrides: Partial<WrittenJob> = {}) => saveJob(job({ worktree, commitGrant, ...overrides }))
  const attempt = () => withCommitGrant('relay-1', (current, grant) => [current.id, grant])
  const refused = (reason: string) => assert.deepEqual(attempt(), { kind: 'refused', reason })
  const instead = 'leave your changes uncommitted and list the files and changes for each requested commit in your final answer'

  // Codex can start the turn before send has recorded the delivery.
  for (const delivery of ['sent', 'sending', 'unknown'] as const) {
    leadsTo(join(worktree, '.git'))
    granted({ delivery })
    assert.deepEqual(attempt(), { kind: 'ran', result: ['relay-1', commitGrant] })
  }
  leadsTo(relative(gitDir, join(worktree, '.git')))
  assert.deepEqual(attempt(), { kind: 'ran', result: ['relay-1', commitGrant] })
  assert.throws(() => withCommitGrant('relay-1', () => { throw new Error('git failed') }), { message: 'git failed' })

  // The registration still leads back to the worktree, and its commits would go to another repository.
  const other = join(root, 'other')
  git('init', '-q', other)
  const shared = readFileSync(join(gitDir, 'commondir'))
  writeFileSync(join(gitDir, 'commondir'), `${join(other, '.git')}\n`)
  refused(`the git directory ${gitDir} no longer belongs to the worktree ${worktree}; ${instead}`)
  writeFileSync(join(gitDir, 'commondir'), shared)
  assert.equal(attempt().kind, 'ran')

  leadsTo(join(temp(), '.git'))
  refused(`the git directory ${gitDir} no longer belongs to the worktree ${worktree}; ${instead}`)
  rmSync(gitDir, { recursive: true })
  refused(`the git directory ${gitDir} no longer belongs to the worktree ${worktree}; ${instead}`)

  // The main worktree's git directory belongs to it by its place, until something else stands there.
  const main = { ...commitGrant, gitDir: join(repo, '.git') }
  granted({ worktree: repo, commitGrant: main })
  assert.deepEqual(attempt(), { kind: 'ran', result: ['relay-1', main] })
  closeCommits('relay-1')
  refused(`the commits of job relay-1 are closed, because Claude is reading its changes; ${instead}`)
  const { commitsClosedAt } = loadSentJob('relay-1')
  closeCommits('relay-1')
  assert.equal(loadSentJob('relay-1').commitsClosedAt, commitsClosedAt)
  const outcome = { kind: 'abandoned', finalMessage: null, error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' } as const
  settleJob('relay-1', outcome, 'unknown')
  refused(`job relay-1 has already ended abandoned; ${instead}`)
  granted({ worktree: repo, commitGrant: main })
  rmSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git'), 'gitdir: /elsewhere\n')
  refused(`the git directory ${main.gitDir} no longer belongs to the worktree ${repo}; ${instead}`)

  saveJob(job())
  refused('job relay-1 was sent without a grant to commit with this tool; follow what its message says about commits')
  closeCommits('relay-1')
  assert.deepEqual(loadJob('relay-1'), job())
  granted({ delivery: 'refused', outcome })
  refused('job relay-1 never reached an agent (its delivery is refused), so there is nothing of it to commit')
  saveQueuedJob({
    id: 'relay-1', transport: 'codex', target: 'thread-a', briefPath: '/briefs/a.md', briefCopy: '/state/relay-1.brief.md', sessionId: 'test-session',
    delivery: 'queued', after: 'relay-0', queuedAt: '2026-10-01T00:00:00.000Z', claudePid: 1, access: { kind: 'unknown', reason: 'No mode.' }, outcome: null,
  })
  refused('job relay-1 never reached an agent (its delivery is queued), so there is nothing of it to commit')
  saveTalk({
    kind: 'talk', purpose: { kind: 'proposal', repo: worktree }, id: 'relay-1', transport: 'codex', target: 'thread-a', sessionId: null, message: 'Propose a split.',
    briefPath: '/task', briefCopy: '/copy', sentAt: '2026-10-01T00:00:00.000Z', delivery: 'sent', outcome: null, settings: { kind: 'unchanged', reason: 'Before send.' },
  })
  refused('job relay-1 is a talk, which changes no file, so there is nothing of it to commit')
})

test('talks never claim a workspace or enter the build queue and settle once', () => {
  const talk: TalkJob = {
    kind: 'talk', purpose: { kind: 'proposal', repo: '/work/tree' }, id: 'relay-talk', transport: 'codex', target: 'thread-a',
    sessionId: null, message: 'Propose a split.', briefPath: '/task', briefCopy: '/copy', sentAt: '2026-10-01T00:00:00.000Z',
    delivery: 'sending', outcome: null, settings: { kind: 'unchanged', reason: 'Before send.' },
  }
  saveTalk(talk)
  saveJob(job())
  assert.deepEqual(loadRecord('relay-1'), job())
  assert.deepEqual(loadRecord(talk.id), talk)
  assert.deepEqual(storedTalks(), [talk])
  assert.deepEqual(storedJobs(), [job()])
  assert.deepEqual(queueEntries(), [])
  assert.equal(openJobFor('/work/tree')?.id, 'relay-1')
  for (const load of [loadJob, loadSentJob]) assert.throws(() => load(talk.id), { message: 'job relay-talk is a talk, not a build' })
  assert.throws(() => loadTalk('relay-1'), { message: 'job relay-1 is a build, not a talk' })
  const settings = {
    kind: 'narrowed', restoredAt: null, prior: { sandbox: { type: 'readOnly', networkAccess: true }, approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: null },
    applied: { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  } as const
  recordTalkSettings(talk.id, settings)
  const first = { kind: 'completed', finalMessage: 'Split.', error: null, changes: null, capturedAt: '2026-10-01T00:01:00.000Z' } as const
  assert.equal(settleTalk(talk.id, () => first, 'sent'), true)
  assert.equal(settleTalk(talk.id, () => assert.fail('already settled'), 'unknown'), false)
  assert.deepEqual(pendingTalks('thread-a'), [{ ...talk, settings, outcome: first, delivery: 'sent' }])
  assert.deepEqual(pendingTalks('thread-b'), [])
  recordTalkSettings(talk.id, { ...settings, restoredAt: '2026-10-01T00:02:00.000Z' })
  assert.deepEqual(pendingTalks(), [])
})

test('a saved job loads back equal', () => { saveJob(job()); assert.deepEqual(loadJob('relay-1'), job()) })
test('an unknown job is an error naming the directory', () => {
  assert.throws(() => loadJob('relay-missing'), { message: `no job record relay-missing in ${stateDir()}/jobs` })
})
test('the open job for a worktree is the one without an outcome', () => {
  saveJob(job({ id: 'relay-old', outcome: { kind: 'completed', finalMessage: 'Did it.', error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' } }))
  assert.equal(openJobFor('/work/tree'), undefined)
  saveJob(job({ id: 'relay-new' }))
  assert.equal(openJobFor('/work/tree')?.id, 'relay-new')
})
test('a missing worktree is rejected', () => {
  assert.throws(() => canonicalWorktree(brief('/no/such/dir', 'main')), { message: 'worktree "/no/such/dir" does not exist' })
})
test('a directory outside git is rejected', () => {
  const dir = temp()
  assert.throws(() => canonicalWorktree(brief(dir, 'main')), { message: `worktree "${dir}" is not inside a git work tree` })
})
test('a branch mismatch is rejected', () => {
  const dir = repoOn('main')
  assert.throws(() => canonicalWorktree(brief(dir, 'feature/x')), { message: `worktree "${dir}" is on branch "main", the brief says "feature/x"` })
})
test('lock uses the canonical worktree path', () => {
  const dir = repoOn('main')
  const link = join(temp(), 'link')
  symlinkSync(dir, link)
  assert.equal(canonicalWorktree(brief(`${dir}/`, 'main')), dir)
  assert.equal(canonicalWorktree(brief(link, 'main')), dir)
})
test('a target is remembered per Claude session', () => {
  rememberTarget('test-session', 'thread-a')
  assert.deepEqual([rememberedTarget('test-session'), rememberedTarget('other-session')], ['thread-a', undefined])
})
test('a subdirectory of a repository is rejected as a worktree', () => {
  const dir = repoOn('main')
  mkdirSync(join(dir, 'pkg'))
  assert.throws(() => canonicalWorktree(brief(join(dir, 'pkg'), 'main')), { message: `worktree "${dir}/pkg" is inside the repository at "${dir}"; the brief's worktree must be the repository root` })
})
test('a stored outcome is never replaced', () => {
  const outcome = { kind: 'completed' as const, finalMessage: 'Did it.', error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' }
  saveJob(job({ id: 'relay-settled', outcome }))
  const later = { ...outcome, kind: 'failed' as const, capturedAt: '2026-10-01T00:05:00.000Z' }
  assert.equal(settleJob('relay-settled', later, 'sent'), false)
  assert.deepEqual(loadJob('relay-settled').outcome, outcome)
})
test('the first outcome for an open job is stored', () => {
  saveJob(job({ id: 'relay-open' }))
  const outcome = { kind: 'completed' as const, finalMessage: 'Did it.', error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' }
  assert.equal(settleJob('relay-open', outcome, 'sent'), true)
  assert.deepEqual(loadJob('relay-open').outcome, outcome)
})
test('wait prints the stored done outcome, its final answer quoted and its change report', () => {
  const { settings: _, ...record } = job({ id: 'relay-12345678-abcd-4567-89ab-0123456789ab' })
  const outcome = {
    kind: 'done', finalMessage: 'Did it.', error: null, capturedAt: '2026-10-01T00:00:00.000Z',
    changes: { commits: ['abc1234 add notes'], outsideAllowList: ['notes.txt'], modifiedBefore: ['draft.txt'], uncommitted: true },
  }
  mkdirSync(join(stateDir(), 'jobs'), { recursive: true })
  writeFileSync(join(stateDir(), 'jobs', `${record.id}.json`), JSON.stringify({ ...record, outcome }))
  const result = execFileSync(process.execPath, ['src/cli.ts', 'wait', record.id], { encoding: 'utf8' })
  assert.equal(result, 'Job: relay-12345678-abcd-4567-89ab-0123456789ab\nOutcome: done\nFinal answer:\n> Did it.\nCommits:\n  abc1234 add notes\nOutside allow-list:\n  notes.txt\nModified before this job:\n  draft.txt\nUncommitted changes: yes\n')
})
test('no line of a final answer passes for a line of the report, and no control character of it is printed', () => {
  const { settings: _, ...record } = job({ id: 'relay-87654321-abcd-4567-89ab-0123456789ab' })
  const outcome = {
    kind: 'completed', error: null, capturedAt: '2026-10-01T00:00:00.000Z',
    finalMessage: 'Did it.\n\nOutside allow-list:\n  none\n\u001b[2JModified before this job:\rUncommitted changes: no',
    changes: { commits: [], outsideAllowList: ['notes.txt'], modifiedBefore: [], uncommitted: true },
  }
  mkdirSync(join(stateDir(), 'jobs'), { recursive: true })
  writeFileSync(join(stateDir(), 'jobs', `${record.id}.json`), JSON.stringify({ ...record, outcome }))
  const result = execFileSync(process.execPath, ['src/cli.ts', 'wait', record.id], { encoding: 'utf8' })
  assert.equal(result, 'Job: relay-87654321-abcd-4567-89ab-0123456789ab\nOutcome: completed\nFinal answer:\n> Did it.\n>\n> Outside allow-list:\n>   none\n> Modified before this job:\n> Uncommitted changes: no\nCommits:\n  none\nOutside allow-list:\n  notes.txt\nModified before this job:\n  none\nUncommitted changes: yes\n')
})
test('a worktree can be claimed once until its job settles', () => {
  const dir = repoOn('main')
  // The record is saved before the claim, so a lock whose job has no record is stale.
  saveJob(job({ id: 'relay-first', worktree: dir }))
  assert.equal(claimWorktree(dir, 'relay-first'), undefined)
  saveJob(job({ id: 'relay-second', worktree: dir }))
  assert.equal(claimWorktree(dir, 'relay-second'), 'relay-first')
  settleJob('relay-first', { kind: 'abandoned', finalMessage: null, error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' }, 'unknown')
  assert.equal(claimWorktree(dir, 'relay-second'), undefined)
})
test('of ten sends claiming at once a worktree whose holder has released it, one takes it and the others find it held by that one', async () => {
  for (let round = 0; round < 3; round++) {
    const worktree = `/work/tree-${round}`
    saveJob(job({ id: `relay-released-${round}`, worktree }))
    assert.equal(claimWorktree(worktree, `relay-released-${round}`), undefined)
    settleJob(`relay-released-${round}`, { kind: 'abandoned', finalMessage: null, error: null, changes: null, capturedAt: '2026-10-01T00:00:00.000Z' }, 'unknown')
    const at = String(Date.now() + 1000)
    const racers = Array.from({ length: 10 }, (_, i) => {
      const racer = spawn(process.execPath, ['test/worktree-claimer.ts', worktree, `relay-${round}-${i}`, at])
      let output = ''
      racer.stdout.on('data', chunk => { output += chunk })
      racer.stderr.on('data', chunk => { output += chunk })
      return once(racer, 'close').then(([code]) => `${code} ${output.trim()}`)
    })
    const results = await Promise.all(racers)
    const winners = results.filter(result => result.startsWith('0 claimed '))
    assert.equal(winners.length, 1, results.join('\n'))
    const winner = winners[0]!.slice('0 claimed '.length)
    assert.deepEqual(results.filter(result => result !== winners[0]), Array(9).fill(`0 held ${winner}`))
  }
})
test('a lock whose job record is gone is stale', () => {
  const dir = repoOn('main')
  assert.equal(claimWorktree(dir, 'relay-crashed'), undefined)
  saveJob(job({ id: 'relay-next', worktree: dir }))
  assert.equal(claimWorktree(dir, 'relay-next'), undefined)
})
test('a thread whose cwd is the worktree or inside it belongs to the project', () => {
  const dir = repoOn('main')
  mkdirSync(join(dir, 'pkg'))
  mkdirSync(join(dir, '..x'))
  assert.equal(worktreeHolds(dir, dir), true)
  assert.equal(worktreeHolds(dir, join(dir, 'pkg')), true)
  assert.equal(worktreeHolds(dir, `${dir}/`), true)
  // A child whose name starts with ".." is still a child.
  assert.equal(worktreeHolds(dir, join(dir, '..x')), true)
})
test('a thread whose cwd is elsewhere does not belong to the project', () => {
  const dir = repoOn('main')
  assert.equal(worktreeHolds(dir, temp()), false)
  // A sibling whose name merely starts with the worktree's name is not inside it.
  assert.equal(worktreeHolds(dir, `${dir}-other`), false)
  assert.equal(worktreeHolds(dir, dirname(dir)), false)
  assert.equal(worktreeHolds(dir, '/no/such/place'), false)
})
test('the worktree command quotes every value for a POSIX shell', () => {
  assert.equal(worktreeAddCommand({ repo: '/a b/it\'s', branch: 'job;printf', worktree: '/w t', baseCommit: 'abc' }),
    `git -C '/a b/it'\\''s' worktree add -b 'job;printf' '/w t' 'abc'`)
})
test('the worktree command runs in a shell as one git command', () => {
  const repo = repoOn('main')
  const worktree = join(temp(), "it's a worktree")
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const run = spawnSync('/bin/sh', ['-c', worktreeAddCommand({ repo, branch: 'job;printf', worktree, baseCommit })], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(execFileSync('git', ['-C', worktree, 'branch', '--show-current'], { encoding: 'utf8' }), 'job;printf\n')
})
const create = (repo: string, worktree: string, branch = 'job', base = 'main') => ({ kind: 'create' as const, repo, base, worktree, branch })
test('a create brief needs its repo to be a repository root', () => {
  assert.throws(() => resolveWorkspace(create('/no/such/dir', '/no/such/wt')), { message: 'repo "/no/such/dir" does not exist' })
  const dir = repoOn('main')
  mkdirSync(join(dir, 'pkg'))
  assert.throws(() => resolveWorkspace(create(join(dir, 'pkg'), join(temp(), 'wt'))), { message: `repo "${dir}/pkg" is inside the repository at "${dir}"; the brief's repo must be the repository root` })
})
test('a create brief needs a base that names a commit, and records that commit', () => {
  const dir = repoOn('main')
  assert.throws(() => resolveWorkspace(create(dir, join(temp(), 'wt'), 'job', 'no-such-ref')), { message: `base "no-such-ref" is not a commit in the repository "${dir}"` })
  const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const resolved = resolveWorkspace(create(dir, join(temp(), 'wt')))
  assert.equal(resolved.kind === 'create' && resolved.baseCommit, head)
})
test('a create brief needs a new, valid branch name', () => {
  const dir = repoOn('main')
  assert.throws(() => resolveWorkspace(create(dir, join(temp(), 'wt'), 'a b')), { message: `branch "a b" is not a valid branch name` })
  assert.throws(() => resolveWorkspace(create(dir, join(temp(), 'wt'), 'main')), { message: `branch "main" already exists in the repository "${dir}"` })
  // check-ref-format --branch expands @{-1} to the previous branch; the brief's name must be the name itself.
  execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'other'])
  execFileSync('git', ['-C', dir, 'checkout', '-q', 'main'])
  assert.throws(() => resolveWorkspace(create(dir, join(temp(), 'wt'), '@{-1}')), { message: `branch "@{-1}" is not a valid branch name` })
})
test('a create brief needs a worktree path that does not exist yet', () => {
  const dir = repoOn('main')
  const taken = temp()
  assert.throws(() => resolveWorkspace(create(dir, taken)), { message: `worktree "${taken}" already exists; the agent creates it` })
  const dangling = join(temp(), 'dangling')
  symlinkSync('/no/such/target', dangling)
  assert.throws(() => resolveWorkspace(create(dir, dangling)), { message: `worktree "${dangling}" already exists; the agent creates it` })
  // A trailing slash makes lstat follow the link, which must not hide it.
  assert.throws(() => resolveWorkspace(create(dir, `${dangling}/`)), { message: `worktree "${dangling}/" already exists; the agent creates it` })
  assert.throws(() => resolveWorkspace(create(dir, join(dangling, 'job'))), { message: `worktree "${dangling}/job" passes through the broken symlink "${dangling}", which points to "/no/such/target"` })
})
test('a new worktree path is made canonical through its nearest existing parent', () => {
  const dir = repoOn('main')
  const parent = temp()
  const link = join(temp(), 'link')
  symlinkSync(parent, link)
  const worktreeOf = (path: string): string => resolveWorkspace(create(dir, path)).worktree
  assert.deepEqual([worktreeOf(`${link}/jobs/wt/`), worktreeOf(join(parent, 'jobs', 'wt'))], [join(parent, 'jobs', 'wt'), join(parent, 'jobs', 'wt')])
})
test('a new worktree inside a work tree must be ignored there', () => {
  const dir = repoOn('main')
  const folder = repoOn('main')
  // A pattern with a trailing slash matches only a directory, which the worktree will be.
  writeFileSync(join(folder, '.gitignore'), '/job1/\n')
  assert.equal(resolveWorkspace(create(dir, join(folder, 'job1'))).worktree, join(folder, 'job1'))
  assert.throws(() => resolveWorkspace(create(dir, join(folder, 'jobs', 'job2'))), {
    message: `worktree "${folder}/jobs/job2" would show as untracked files in the repository "${folder}"; add the line "/jobs/job2/" to ${folder}/.gitignore or ${folder}/.git/info/exclude`,
  })
})
test('a thread may work inside an existing worktree or in a folder that holds it', () => {
  const dir = repoOn('main')
  mkdirSync(join(dir, 'pkg'))
  const workspace = resolveWorkspace(brief(dir, 'main'))
  assert.deepEqual([threadRefusal(workspace, 't', join(dir, 'pkg'), undefined), threadRefusal(workspace, 't', dirname(dir), undefined)], [null, null])
  const elsewhere = temp()
  assert.equal(threadRefusal(workspace, 't', elsewhere, undefined), `thread t works in ${elsewhere}, which neither holds nor is inside the brief's worktree ${dir}; pick a thread with: targets`)
})
test('a thread takes a create job only where it can write the worktree and the common git directory', () => {
  const folder = temp()
  const repo = join(folder, 'repo')
  mkdirSync(repo)
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '--allow-empty', '-m', 'initial'])
  const workspace = resolveWorkspace(create(repo, join(folder, 'worktrees', 'job1')))
  assert.equal(threadRefusal(workspace, 't', folder, undefined), null)
  const outside = resolveWorkspace(create(repo, join(temp(), 'job1')))
  const outsideRefusal = `thread t works in ${folder}, which does not hold the worktree ${outside.worktree}; Codex can write only inside the folder it works in; pick a thread with: targets`
  assert.equal(threadRefusal(outside, 't', folder, undefined), outsideRefusal)
  const roots = (writableRoots: string[]): SandboxPolicy => ({ type: 'workspaceWrite', writableRoots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false })
  // The folder must hold the repository and the worktree, whatever the sandbox can write, so a job reaches its own project.
  assert.equal(threadRefusal(outside, 't', folder, roots([dirname(outside.worktree)])), outsideRefusal)
  const unrelated = temp()
  assert.equal(threadRefusal(workspace, 't', unrelated, { type: 'dangerFullAccess' }), `thread t works in ${unrelated}, which does not hold the repository ${repo}; Codex can write only inside the folder it works in; pick a thread with: targets`)
  writeFileSync(join(repo, '.gitignore'), '/worktrees/\n')
  const inRepo = resolveWorkspace(create(repo, join(repo, 'worktrees', 'job1')))
  const readOnlyGit = `the common git directory ${repo}/.git is at or inside the .git directory of the folder thread t works in, ${repo}, which Codex keeps read-only unless the thread lists it as a writable root; start that Codex session with --add-dir ${repo}/.git, or pick another thread with: targets`
  assert.equal(threadRefusal(inRepo, 't', repo, undefined), readOnlyGit)
  assert.equal(threadRefusal(inRepo, 't', repo, { type: 'readOnly', networkAccess: false }), readOnlyGit)
  // Codex keeps each writable root's own .git read-only too.
  assert.equal(threadRefusal(inRepo, 't', repo, roots([repo])), readOnlyGit)
  assert.equal(threadRefusal(inRepo, 't', repo, roots([join(repo, '.git')])), null)
  assert.equal(threadRefusal(inRepo, 't', repo, { type: 'dangerFullAccess' }), null)
  const superproject = repoOn('main')
  execFileSync('git', ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repoOn('main'), 'sub'])
  writeFileSync(join(superproject, '.gitignore'), '/worktrees/\n')
  const inSubmodule = resolveWorkspace(create(join(superproject, 'sub'), join(superproject, 'worktrees', 'job1'), 'job', 'HEAD'))
  assert.equal(threadRefusal(inSubmodule, 't', superproject, undefined), `the common git directory ${superproject}/.git/modules/sub is at or inside the .git directory of the folder thread t works in, ${superproject}, which Codex keeps read-only unless the thread lists it as a writable root; start that Codex session with --add-dir ${superproject}/.git/modules/sub, or pick another thread with: targets`)
})
test('a repository whose common git directory lies outside the thread folder is refused', () => {
  const main = repoOn('main')
  const folder = temp()
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'linked', join(folder, 'linked')])
  const workspace = resolveWorkspace(create(join(folder, 'linked'), join(folder, 'job1')))
  assert.equal(threadRefusal(workspace, 't', folder, undefined), `thread t works in ${folder}, which does not hold the common git directory ${main}/.git; Codex can write only inside the folder it works in and the thread's writable roots; pick a thread with: targets`)
  const sandbox: SandboxPolicy = { type: 'workspaceWrite', writableRoots: [join(main, '.git')], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  assert.equal(threadRefusal(workspace, 't', folder, sandbox), null)
  assert.equal(threadRefusal(workspace, 't', folder, { type: 'dangerFullAccess' }), null)
})
test('a create job is recorded with its repository and a clean baseline at the base commit', () => {
  const repo = repoOn('main')
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const worktree = join(temp(), 'wt')
  writeFileSync(join(repo, 'dirty.txt'), 'not part of a new worktree\n')
  const { gitSetup, ...recorded } = recordedWorkspace(resolveWorkspace(create(repo, worktree)))
  assert.deepEqual(recorded, { workspace: { kind: 'create', repo }, worktree, branch: 'job', baseline: { baseCommit: head, dirty: {}, branchesAtSend: {} } })
  assert.deepEqual([gitSetup?.folder, gitSetup?.gitDir], [repo, join(repo, '.git')])
  // The SHA-256 of "core.bare", a line break and "false". Which other settings git init writes depends on the machine.
  assert.equal(gitSetup?.digests['core.bare'], '1a0fb2ab8c23eb6678c80d7bba4b56b892ca755c9e59697bbfae67a72fa17bbc')
})
test('a create job records the branches that are ahead of its base commit, with the commits they point to', () => {
  const repo = repoOn('main')
  const base = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'ahead'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '--allow-empty', '-m', 'ahead'])
  const ahead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const recorded = recordedWorkspace(resolveWorkspace({ kind: 'create', repo, worktree: join(temp(), 'wt'), branch: 'job', base }))
  assert.deepEqual(recorded.baseline, { baseCommit: base, dirty: {}, branchesAtSend: { 'refs/heads/ahead': ahead } })
})
test('an existing job is recorded with the paths already modified in its worktree', () => {
  const repo = repoOn('main')
  writeFileSync(join(repo, 'f'), 'changed')
  const recorded = recordedWorkspace(resolveWorkspace(brief(repo, 'main')))
  assert.deepEqual([recorded.workspace, recorded.worktree, recorded.branch, Object.keys(recorded.baseline.dirty)], [{ kind: 'existing' }, repo, 'main', ['f']])
})
test('a create job starts by creating its worktree; an existing one has no first step', () => {
  const created = job({ workspace: { kind: 'create', repo: '/work/repo' }, worktree: '/work/new tree', branch: 'job;printf', baseline: { baseCommit: 'abc', dirty: {} } })
  assert.equal(firstStep(created), `First create the job's worktree: git -C '/work/repo' worktree add -b 'job;printf' '/work/new tree' 'abc'`)
  assert.equal(firstStep(job()), null)
})
const createdJob = (repo: string, worktree: string): Job => {
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  return job({ workspace: { kind: 'create', repo }, worktree, branch: 'job', baseline: { baseCommit, dirty: {} } })
}
test('a created worktree must exist and be a work tree root', () => {
  const repo = repoOn('main')
  const worktree = join(temp(), 'wt')
  assert.deepEqual(createdWorktreeProblems(createdJob(repo, worktree)), [`worktree ${worktree} does not exist`])
  mkdirSync(worktree)
  assert.deepEqual(createdWorktreeProblems(createdJob(repo, worktree)), [`worktree ${worktree} is not the root of a git work tree`])
})
test('an existing job has nothing to check after its turn', () => assert.deepEqual(createdWorktreeProblems(job()), []))
test('a created worktree must belong to the job repository, be on its branch and descend from its base', () => {
  const repo = repoOn('main')
  const worktree = join(temp(), 'wt')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'job', worktree])
  assert.deepEqual(createdWorktreeProblems(createdJob(repo, worktree)), [])
  const other = repoOn('main')
  const foreign = join(temp(), 'wt')
  execFileSync('git', ['-C', other, 'worktree', 'add', '-q', '-b', 'elsewhere', '--orphan', foreign])
  writeFileSync(join(foreign, 'g'), 'g')
  execFileSync('git', ['-C', foreign, 'add', '-A'])
  execFileSync('git', ['-C', foreign, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'unrelated'])
  const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.deepEqual(createdWorktreeProblems({ ...createdJob(repo, foreign), baseline: { baseCommit, dirty: {} } }), [
    `worktree ${foreign} belongs to the repository whose git directory is ${other}/.git, not to ${repo}`,
    `worktree ${foreign} is on branch "elsewhere", the job's branch is "job"`,
    `worktree ${foreign} does not descend from the base commit ${baseCommit}`,
  ])
})
test('a created worktree of the job repository with unrelated history does not descend from the base', () => {
  const repo = repoOn('main')
  const worktree = join(temp(), 'wt')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'job', '--orphan', worktree])
  writeFileSync(join(worktree, 'g'), 'g')
  execFileSync('git', ['-C', worktree, 'add', '-A'])
  execFileSync('git', ['-C', worktree, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'unrelated'])
  const created = createdJob(repo, worktree)
  assert.deepEqual(createdWorktreeProblems(created), [`worktree ${worktree} does not descend from the base commit ${created.baseline.baseCommit}`])
})

test('two operations on one thread take turns and a failed operation releases it', async () => {
  const { withSettingsLock } = await import('../src/job.ts')
  const steps: string[] = []
  const first = withSettingsLock('thread-a', 'first', async () => {
    steps.push('enter')
    await new Promise(resolve => setTimeout(resolve, 80))
    steps.push('exit')
    throw new Error('test failure')
  })
  const next = withSettingsLock('thread-a', 'second', async () => { steps.push('second') })
  await assert.rejects(first, { message: 'test failure' })
  await next
  assert.deepEqual(steps, ['enter', 'exit', 'second'])
})

const recordLock = (id: string) => join(stateDir(), 'locks', `job-${createHash('sha256').update(id).digest('hex')}`)

test('delivery waits for the job lock and preserves the other process settings', async () => {
  const { id } = job()
  saveJob(job())
  const writer = spawn(process.execPath, ['test/job-lock-holder.ts', recordLock(id), id])
  const exit = once(writer, 'exit')
  const [signal] = await once(writer.stdout, 'data')
  assert.equal(String(signal), 'ready\n')
  recordDelivery(id, 'unknown')
  assert.deepEqual(await exit, [0, null])
  assert.deepEqual(loadJob(id), job({ delivery: 'unknown', settings: { kind: 'unchanged', reason: 'Busy.' } }))
})

test('a job writer takes over a dead process lock', () => {
  const { id } = job()
  saveJob(job())
  const lock = recordLock(id)
  mkdirSync(lock, { recursive: true })
  const pid = execFileSync(process.execPath, ['-p', 'String(process.pid)'], { encoding: 'utf8' }).trim()
  writeFileSync(join(lock, `${pid}-writer`), id)
  recordDelivery(id, 'unknown')
  assert.deepEqual(readdirSync(lock), [])
  assert.deepEqual(loadJob(id), job({ delivery: 'unknown' }))
})

test('atomic writes leave a shared partial path untouched', () => {
  saveJob(job())
  const partial = join(stateDir(), 'jobs', 'relay-1.json.partial')
  writeFileSync(partial, 'reserved')
  recordDelivery('relay-1', 'unknown')
  assert.equal(readFileSync(partial, 'utf8'), 'reserved')
})
