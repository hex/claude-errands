// ABOUTME: Checks against real git which hooks and settings commitPrograms names: those that git commit would run a program for,
// ABOUTME: or sign with, in a repository named by a folder or by the git directory of a linked worktree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { commitPrograms } from '../src/git-setup.ts'

test('commitPrograms names each hook and setting by which git commit runs a program or signs, and nothing in a plain repository', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-git-setup-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const personal = join(root, 'personal')
  writeFileSync(personal, '')
  const { GIT_CONFIG_GLOBAL } = process.env
  process.env.GIT_CONFIG_GLOBAL = personal
  t.after(() => { if (GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = GIT_CONFIG_GLOBAL })
  const [repo, worktree] = [join(root, 'repo'), join(root, 'linked')]
  const run = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args])
  mkdirSync(repo)
  run('init', '-q', '-b', 'main')
  run('commit', '-q', '--allow-empty', '-m', 'initial')
  run('config', 'extensions.worktreeConfig', 'true')
  run('worktree', 'add', '-q', '-b', 'job', worktree)
  const linked = { gitDir: join(repo, '.git', 'worktrees', 'linked') }
  const hook = (name: string, mode: number) => writeFileSync(join(repo, '.git', 'hooks', name), '#!/bin/sh\n', { mode })
  hook('pre-commit', 0o644)
  hook('pre-push', 0o755)
  run('config', 'hook.pushes.event', 'pre-push')
  run('config', 'commit.gpgsign', 'false')
  for (const repository of [repo, linked]) assert.deepEqual(commitPrograms(repository), [])

  // Git may run a hook that this process cannot read.
  hook('commit-msg', 0o111)
  hook('post-commit', 0o755)
  run('config', 'hook.a=b.c.event', 'pre-push')
  run('config', '--add', 'hook.a=b.c.event', 'reference-transaction')
  writeFileSync(personal, '[hook "own"]\n\tevent = post-index-change\n[commit]\n\tgpgsign = true\n')
  const inBoth = ['hook.a=b.c.event', 'hook.own.event', 'hooks/commit-msg', 'hooks/post-commit']
  for (const repository of [repo, linked]) assert.deepEqual(commitPrograms(repository), inBoth)
  execFileSync('git', ['-C', worktree, 'config', '--worktree', 'commit.gpgsign', 'yes'])
  execFileSync('git', ['-C', worktree, 'config', '--worktree', 'core.hooksPath', join(root, 'no-such-folder')])
  assert.deepEqual(commitPrograms(repo), inBoth)
  assert.deepEqual(commitPrograms(linked), ['commit.gpgsign', 'core.hooksPath', ...inBoth])
})
