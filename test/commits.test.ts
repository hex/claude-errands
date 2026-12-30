// ABOUTME: Exercises a job's commit grant against a real linked worktree, checking the result with plain git.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { saveJob } from '../src/job.ts'
import { commitChanges } from '../src/commits.ts'

const scratch = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'commits-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', XDG_STATE_HOME: root })
  const repo = join(root, 'repo'), worktree = join(root, 'job')
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd()
  const git = (...args: string[]) => run(worktree, ...args)
  run(root, 'init', '-q', '-b', 'main', repo)
  run(repo, 'config', 'user.name', 'Alice')
  run(repo, 'config', 'user.email', 'alice@example.com')
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, '.gitattributes'), '*.txt text eol=lf\n')
  for (const file of ['edit', 'remove', 'other']) writeFileSync(join(repo, 'src', file), 'initial\n')
  run(repo, 'add', '-A')
  run(repo, 'commit', '-qm', 'initial')
  run(repo, 'worktree', 'add', '-q', '-b', 'job', worktree)
  const parent = git('rev-parse', 'HEAD'), gitDir = git('rev-parse', '--absolute-git-dir')
  saveJob({
    id: 'relay-1', target: 'thread', transport: 'codex', message: '', briefPath: '', briefCopy: '', workspace: { kind: 'existing' },
    worktree, branch: 'job', baseline: { baseCommit: parent, dirty: {} }, allowedPaths: ['src/**', 'src/.git/**', '.gitattributes'],
    settings: { kind: 'unchanged', reason: 'test' }, sessionId: null, sentAt: '', delivery: 'sent', outcome: null,
    commitGrant: { gitDir, commonDir: dirname(dirname(gitDir)), branch: 'job' },
  })
  const commit = (...paths: string[]) => commitChanges('relay-1', 'thread', { message: 'Save files', paths })
  const write = (path: string, data: string | Buffer, mode = 0o644) => writeFileSync(join(worktree, path), data, { mode })
  write('src/edit', 'edited\n')
  return { root, repo, worktree, gitDir, parent, git, commit, write }
}

test('one commit records edits, a new file, a deletion and executable bytes', t => {
  const { worktree, git, parent, write } = scratch(t)
  write('src/new.txt', 'new\r\n')
  write('src/bin', Buffer.from([255, 0, 42]), 0o755)
  rmSync(join(worktree, 'src/remove'))
  const paths = ['src/edit', 'src/new.txt', 'src/remove', 'src/bin']
  const message = 'Save files\n\nCo-Authored-By: Pat <pat@example.com>'
  const result = commitChanges('relay-1', 'thread', { message, paths })
  assert.deepEqual(result, { kind: 'committed', commit: git('rev-parse', 'HEAD'), parent, paths })
  assert.equal(git('rev-parse', 'HEAD^'), parent)
  assert.equal(git('log', '-1', '--format=%B'), 'Save files\n\nCo-Authored-By: Pat <pat@example.com>\nClaude-Errands-Job: relay-1')
  assert.equal(git('show', 'HEAD:src/edit'), 'edited')
  assert.deepEqual(execFileSync('git', ['show', 'HEAD:src/bin'], { cwd: worktree }), Buffer.from([255, 0, 42]))
  assert.match(git('ls-tree', 'HEAD', 'src/bin'), /^100755 /)
  assert.equal(execFileSync('git', ['show', 'HEAD:src/new.txt'], { cwd: worktree, encoding: 'utf8' }), 'new\n')
  assert.equal(git('status', '--porcelain'), '')
})

const refused = (repo: ReturnType<typeof scratch>, path: string, reason: RegExp) => {
  const before = repo.git('rev-parse', 'HEAD')
  const result = repo.commit(path)
  assert.equal(result.kind, 'refused')
  assert.match(result.reason, reason)
  assert.deepEqual(result.paths, [path])
  assert.equal(repo.git('rev-parse', 'HEAD'), before)
}

test('outside the allow-list', t => {
  const repo = scratch(t)
  repo.write('notes', 'private')
  refused(repo, 'notes', /allow-list/)
})

test('a .git component', t => {
  const repo = scratch(t)
  refused(repo, 'src/.git/config', /\.git/)
})

test('a link as the file', t => {
  const repo = scratch(t)
  symlinkSync('edit', join(repo.worktree, 'src/link'))
  refused(repo, 'src/link', /link/)
})

test('a linked folder', t => {
  const repo = scratch(t)
  symlinkSync('.', join(repo.worktree, 'src/alias'))
  refused(repo, 'src/alias/edit', /linked folder/)
})

test('a parent folder in another Unicode form', t => {
  const repo = scratch(t)
  const name = 'café'
  mkdirSync(join(repo.worktree, 'src', name))
  repo.write('src/' + name + '/a', 'one')
  repo.git('add', 'src')
  repo.git('commit', '-qm', 'folder')
  repo.write('src/' + name + '/b', 'two')
  refused(repo, 'src/' + name.normalize('NFD') + '/b', /spelling/)

  // A rename includes the deletion of the exact old spelling.
  repo.git('config', 'core.precomposeUnicode', 'false')
  rmSync(join(repo.worktree, 'src', name), { recursive: true })
  const other = name.normalize('NFD')
  mkdirSync(join(repo.worktree, 'src', other))
  repo.write('src/' + other + '/a', 'one')
  const result = repo.commit('src/' + name + '/a', 'src/' + other + '/a')
  assert.equal(result.kind, 'committed', JSON.stringify(result))
})

test('an unchanged path', t => {
  refused(scratch(t), 'src/other', /unchanged/)
})

test('a filtered path', t => {
  const repo = scratch(t)
  repo.write('.gitattributes', 'src/* filter=lfs\n')
  repo.git('add', '.gitattributes')
  repo.git('commit', '-qm', 'attributes')
  repo.write('.gitattributes', '')
  refused(repo, 'src/edit', /filter/)
})

test('refuse hook file', t => {
  const repo = scratch(t)
  writeFileSync(join(repo.repo, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  refused(repo, 'src/edit', /pre-commit/)
})

test('refuse hook setting', t => {
  const repo = scratch(t)
  repo.git('config', 'hook.check.event', 'pre-commit')
  refused(repo, 'src/edit', /hook.check.event/)
})

test('refuse signing', t => {
  const repo = scratch(t)
  repo.git('config', 'commit.gpgsign', 'true')
  refused(repo, 'src/edit', /commit.gpgsign/)
})

test('another branch', t => {
  const repo = scratch(t)
  repo.git('switch', '-qc', 'other')
  refused(repo, 'src/edit', /branch/)
  assert.equal(repo.git('rev-parse', 'job'), repo.parent)
})

test('a different version staged by the person', t => {
  const repo = scratch(t)
  repo.git('add', 'src/edit')
  repo.write('src/edit', 'later')
  refused(repo, 'src/edit', /index/)
  assert.equal(repo.git('show', ':src/edit'), 'edited')
})

test('unrelated staged work stays staged', t => {
  const repo = scratch(t)
  repo.write('src/other', 'staged')
  repo.git('add', 'src/other')
  assert.equal(repo.commit('src/edit').kind, 'committed')
  assert.equal(repo.git('show', 'HEAD:src/other'), 'initial')
  assert.equal(repo.git('show', ':src/other'), 'staged')
  assert.equal(repo.git('diff', '--cached', '--name-only'), 'src/other')
})

test('retry after the index step and after publication', t => {
  const repo = scratch(t)
  const lock = join(repo.repo, '.git/refs/heads/job.lock')
  writeFileSync(lock, '')
  refused(repo, 'src/edit', /staged/)
  assert.equal(repo.git('show', ':src/edit'), 'edited')
  rmSync(lock)
  assert.equal(repo.commit('src/edit').kind, 'committed')
  const head = repo.git('rev-parse', 'HEAD')
  refused(repo, 'src/edit', new RegExp(head))
  assert.equal(repo.git('rev-parse', 'HEAD^'), repo.parent)
  assert.equal(repo.git('status', '--porcelain'), '')
})

test('worktree git redirection and local attributes cannot change the commit', t => {
  const repo = scratch(t)
  const other = scratch(t)
  process.env.XDG_STATE_HOME = repo.root
  const marker = join(repo.root, 'marker')
  other.git('config', 'core.hooksPath', other.worktree)
  other.write('post-index-change', '#!/bin/sh\ntouch "' + marker + '"\n', 0o755)
  repo.write('.git', 'gitdir: ' + other.gitDir + '\n')
  repo.write('.gitattributes', 'src/* -text\n')
  repo.write('src/added.txt', 'data\r\n')
  assert.equal(repo.commit('.gitattributes', 'src/added.txt').kind, 'committed')
  const show = (...args: string[]) => execFileSync('git', args, { cwd: repo.repo, encoding: 'utf8' })
  assert.equal(show('show', 'job:.gitattributes'), 'src/* -text\n')
  assert.equal(show('show', 'job:src/added.txt'), 'data\n')
  assert.equal(other.git('rev-parse', 'HEAD'), other.parent)
  assert.equal(existsSync(marker), false)
})

test('a branch that moved while preparing the tree stays where the person put it', async t => {
  const repo = scratch(t)
  const next = repo.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'concurrent commit')
  // Only the helper writes this object, after it has read the parent. Move the branch
  // as soon as the blob appears, while the helper still has the tree and commit to make.
  const blob = repo.git('hash-object', 'src/edit')
  const file = join(repo.repo, '.git/objects', blob.slice(0, 2), blob.slice(2))
  assert.equal(existsSync(file), false)
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { commitChanges } from './src/commits.ts'
    console.log(JSON.stringify(commitChanges('relay-1', 'thread', { message: 'Save files', paths: ['src/edit'] })))
  `], { timeout: 15000 })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  const closed = once(child, 'close')
  while (!existsSync(file) && child.exitCode === null && child.signalCode === null) await new Promise(resolve => setTimeout(resolve, 2))
  repo.git('update-ref', 'refs/heads/job', next, repo.parent)
  await closed
  assert.equal(JSON.parse(output).kind, 'refused')
  assert.equal(repo.git('rev-parse', 'HEAD'), next)
})

test('preserve existing CRLF as git add does under text=auto', t => {
  const repo = scratch(t)
  repo.write('src/edit', 'first\r\nsecond\r\n')
  repo.git('add', 'src/edit')
  repo.write('.gitattributes', '* text=auto\n')
  repo.git('add', '.gitattributes')
  repo.git('commit', '-qm', 'track CRLF')
  repo.write('src/edit', 'first\r\nlast\r\n')
  repo.git('add', 'src/edit')
  const expected = repo.git('rev-parse', ':src/edit')
  repo.git('restore', '--staged', 'src/edit')
  assert.equal(repo.commit('src/edit').kind, 'committed')
  assert.equal(repo.git('rev-parse', 'HEAD:src/edit'), expected)
})

test('a completed conflicted rebase permits commits despite stale REBASE_HEAD', t => {
  const repo = scratch(t)
  repo.git('add', 'src/edit')
  repo.git('commit', '-qm', 'job edit')
  writeFileSync(join(repo.repo, 'src/edit'), 'main edit\n')
  repo.git('-C', repo.repo, 'commit', '-qam', 'main edit')
  const conflict = spawnSync('git', ['rebase', '--merge', 'main'], { cwd: repo.worktree, encoding: 'utf8' })
  assert.equal(conflict.status, 1, conflict.stderr)
  assert.ok(existsSync(join(repo.gitDir, 'rebase-merge')))
  refused(repo, 'src/edit', /Git operation in progress/)
  repo.write('src/edit', 'resolved\n')
  repo.git('add', 'src/edit')
  repo.git('-c', 'core.editor=true', 'rebase', '--continue')
  assert.equal(existsSync(join(repo.gitDir, 'rebase-merge')), false)
  assert.equal(existsSync(join(repo.gitDir, 'rebase-apply')), false)
  repo.write('src/edit', 'after rebase\n')
  const result = repo.commit('src/edit')
  assert.equal(result.kind, 'committed', JSON.stringify(result))
  assert.equal(repo.git('show', 'HEAD:src/edit'), 'after rebase')
})

test('a sparse checkout omission is not a deletion', t => {
  const repo = scratch(t)
  repo.git('sparse-checkout', 'set', '--no-cone', '/src/edit')
  assert.equal(existsSync(join(repo.worktree, 'src/other')), false)
  assert.equal(repo.git('ls-files', '-t', 'src/other'), 'S src/other')
  refused(repo, 'src/other', /skip-worktree/)
  assert.equal(repo.git('show', ':src/other'), 'initial')
})

test('the branch reflog names the tool and the first message line', t => {
  const repo = scratch(t)
  const result = commitChanges('relay-1', 'thread', { message: 'Save the edit\n\nMore detail.', paths: ['src/edit'] })
  assert.equal(result.kind, 'committed')
  assert.equal(repo.git('reflog', 'show', '-1', '--format=%gs', 'refs/heads/job'), 'commit (claude-errands): Save the edit')
})
