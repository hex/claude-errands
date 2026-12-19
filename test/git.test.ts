// ABOUTME: Checks that src/git.ts keeps an inherited GIT_DIR and its like from picking the repository a git command reads,
// ABOUTME: and that every git command in src/ is run by it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, gitReading } from '../src/git.ts'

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
