// ABOUTME: Checks that src/git.ts keeps an inherited GIT_DIR and its like from picking the repository a git command reads,
// ABOUTME: that a git directory named in place of a folder is the one read, and that every git command in src/ is run by it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, gitReading, gitResult } from '../src/git.ts'

test('only src/git.ts starts git', () => {
  const src = join(import.meta.dirname, '..', 'src')
  const starts = readdirSync(src).filter(name => name !== 'git.ts').flatMap(name =>
    readFileSync(join(src, name), 'utf8').split('\n').flatMap((line, index) =>
      /\b(execFileSync|execFile|spawnSync|spawn|execSync|exec|run)\(\s*['"`]git\b/.test(line) ? [`src/${name}:${index + 1}`] : []))
  assert.deepEqual(starts, [])
})

test('git and gitReading read the folder they name when GIT_DIR names another repository', t => {
  const root = mkdtempSync(join(tmpdir(), 'git-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const commitIn = (folder: string): string => {
    mkdirSync(folder)
    writeFileSync(join(folder, 'file'), folder)
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'initial']]) execFileSync('git', ['-C', folder, ...args])
    return execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  }
  const own = join(root, 'own')
  const [commit, otherCommit] = [commitIn(own), commitIn(join(root, 'other'))]
  assert.notEqual(commit, otherCommit)
  process.env.GIT_DIR = join(root, 'other', '.git')
  t.after(() => delete process.env.GIT_DIR)
  assert.deepEqual([git(own, 'rev-parse', 'HEAD'), gitReading(own, `${commit}\n`, 'cat-file', '--batch-check=%(objecttype)')], [`${commit}\n`, 'commit\n'])
})

test('a repository named by its git directory is read there when the .git file of its worktree leads elsewhere, and a command with its own index leaves the real one alone', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'git-dir-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const personal = join(root, 'personal')
  writeFileSync(personal, '')
  const { GIT_CONFIG_GLOBAL } = process.env
  process.env.GIT_CONFIG_GLOBAL = personal
  t.after(() => { if (GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = GIT_CONFIG_GLOBAL })
  const repositoryIn = (name: string): string => {
    const folder = join(root, name)
    mkdirSync(folder)
    execFileSync('git', ['-C', folder, 'init', '-q'])
    writeFileSync(join(folder, `${name}.txt`), 'one\n')
    execFileSync('git', ['-C', folder, 'add', '.'])
    execFileSync('git', ['-C', folder, 'config', 'user.name', name])
    return folder
  }
  const [own, other] = [repositoryIn('own'), repositoryIn('other')]
  const gitDir = join(root, 'own.git')
  renameSync(join(own, '.git'), gitDir)
  writeFileSync(join(own, '.git'), `gitdir: ${join(other, '.git')}\n`)
  // Runs unless the listing of settings, which finds the drivers to turn off, is of the same repository as the command.
  const [program, ran] = [join(root, 'program'), join(root, 'ran')]
  writeFileSync(program, `#!/bin/sh\necho ran > '${ran}'\n`)
  chmodSync(program, 0o755)
  execFileSync('git', [`--git-dir=${gitDir}`, 'config', 'filter.own.clean', program])
  writeFileSync(join(gitDir, 'info', 'attributes'), '*.txt filter=own\n')
  const hashing = ['hash-object', '--stdin', '--path=own.txt']
  execFileSync('git', [`--git-dir=${gitDir}`, ...hashing], { input: 'one\n', cwd: gitDir })
  assert.equal(existsSync(ran), true, 'plain git runs the driver')
  rmSync(ran)
  assert.deepEqual([git(own, 'config', 'user.name'), git(own, 'ls-files')], ['other\n', 'other.txt\n'])
  assert.deepEqual([git({ gitDir }, 'config', 'user.name'), git({ gitDir }, 'ls-files')], ['own\n', 'own.txt\n'])
  assert.equal(gitReading({ gitDir }, 'one\n', ...hashing), '5626abf0f72e58d7a153368ba57db4c673c0e171\n')
  assert.equal(existsSync(ran), false)
  const index = join(root, 'index')
  const before = readFileSync(join(gitDir, 'index'))
  assert.equal(gitResult({ gitDir, index }, ['update-index', '--add', '--cacheinfo', '100644,5626abf0f72e58d7a153368ba57db4c673c0e171,added.txt']).status, 0)
  assert.equal(git({ gitDir, index }, 'ls-files'), 'added.txt\n')
  assert.deepEqual(readFileSync(join(gitDir, 'index')), before)
})

test('gitReading hands git bytes that are no valid UTF-8 as they are', t => {
  const folder = mkdtempSync(join(tmpdir(), 'git-bytes-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  execFileSync('git', ['-C', folder, 'init', '-q'])
  // shasum of "blob 4", a NUL and these four bytes.
  assert.equal(gitReading(folder, Buffer.from([0xff, 0xfe, 0x00, 0x0a]), 'hash-object', '--stdin'), 'd37608ccb298f0d2851f4dde283dafb568a4d8fe\n')
})

test('a repository named by its git directory has that directory as its work tree, or the one named with it, also when its settings name another', t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'git-work-tree-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  execFileSync('git', ['-C', folder, 'init', '-q'])
  execFileSync('git', ['-C', folder, 'config', 'core.worktree', folder])
  const gitDir = join(folder, '.git')
  assert.equal(git({ gitDir }, 'rev-parse', '--show-toplevel'), `${gitDir}\n`)
  const workTree = join(gitDir, 'copies')
  mkdirSync(workTree)
  writeFileSync(join(workTree, 'own.txt'), 'one\n')
  git({ gitDir, index: join(gitDir, 'copies.index'), workTree }, 'update-index', '--add', 'own.txt')
  assert.equal(git({ gitDir, index: join(gitDir, 'copies.index') }, 'ls-files', '--stage'), '100644 5626abf0f72e58d7a153368ba57db4c673c0e171 0\town.txt\n')
})
