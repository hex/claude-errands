// ABOUTME: Checks which plugin copy a process loaded in a checkout and in a standalone folder.
// ABOUTME: Reads the private record from a disposable state directory.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { checkout, recordLoaded } from '../src/loaded.ts'

const now = new Date('2026-12-18T10:00:00.000Z')
const pid = process.ppid

const plugin = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-loaded-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  process.env.XDG_STATE_HOME = join(root, 'state')
  const dir = join(root, 'state', 'claude-errands', 'loaded')
  const folder = join(root, 'plugin')
  mkdirSync(join(folder, '.claude-plugin'), { recursive: true })
  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), '{"version":"1.2.3"}')
  const path = join(dir, `${pid}.json`)
  const read = () => JSON.parse(readFileSync(path, 'utf8'))
  return { root, folder, dir, path, read }
}

// ps's etime, [[dd-]hh:]mm:ss, in ms.
const elapsedMs = (of: number): number => {
  const etime = execFileSync('/bin/ps', ['-o', 'etime=', '-p', String(of)], { encoding: 'utf8' }).trim()
  const [days, clock] = etime.includes('-') ? etime.split('-') : ['0', etime]
  const parts = (clock ?? '').split(':').map(Number).reverse()
  return (Number(days) * 86_400 + (parts[0] ?? 0) + (parts[1] ?? 0) * 60 + (parts[2] ?? 0) * 3600) * 1000
}

const git = (folder: string, ...args: string[]) =>
  execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' }).trim()

test('a checkout records its commit and paths each time the process loads it', t => {
  const { folder, dir, path, read } = plugin(t)
  git(folder, 'init', '-q')
  git(folder, 'add', '.')
  git(folder, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'initial')
  const commit = git(folder, 'rev-parse', 'HEAD')
  recordLoaded(folder, pid, now)
  const { startedAt } = read()
  // ps's elapsed time is a second field read another way, so a start time shifted by a time zone or misparsed misses this window.
  assert.ok(Math.abs(Date.parse(startedAt) - (Date.now() - elapsedMs(pid))) <= 2000, `startedAt ${startedAt} against ps etime of ${pid}`)
  assert.deepEqual(readdirSync(dir), [`${pid}.json`])
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(read(), { pid, startedAt, folder, version: '1.2.3', commit, changed: [], recordedAt: now.toISOString() })

  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), '{"version":"1.2.4"}')
  writeFileSync(join(folder, 'a file\nwith spaces'), '')
  recordLoaded(folder, pid, now)
  assert.deepEqual(read(), { pid, startedAt, folder, version: '1.2.4', commit, changed: ['.claude-plugin/plugin.json', 'a file\nwith spaces'], recordedAt: now.toISOString() })
})

for (const nested of [false, true]) {
  test(`a copy ${nested ? 'inside another checkout' : 'outside git'} has no commit or changed paths`, t => {
    const { root, folder, read } = plugin(t)
    if (nested) git(root, 'init', '-q')
    recordLoaded(folder, pid, now)
    assert.equal(read().commit, null)
    assert.equal(read().changed, null)
  })
}

test('a folder on another filesystem than its parents, in no checkout, has no commit or changed paths', () => {
  // /dev is a mount point on macOS and Linux, where git stops looking for a repository.
  assert.deepEqual(checkout('/dev'), { commit: null, changed: null })
})

test('a checkout without a commit reports the folder and git error', t => {
  const { folder } = plugin(t)
  git(folder, 'init', '-q')
  assert.throws(() => recordLoaded(folder, pid, now), { message: `git in ${folder} failed: fatal: Needed a single revision` })
})

test('untracked files count one by one, whatever the checkout shows by default', t => {
  const { folder, read } = plugin(t)
  git(folder, 'init', '-q')
  git(folder, 'add', '.')
  git(folder, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'initial')
  git(folder, 'config', 'status.showUntrackedFiles', 'no')
  mkdirSync(join(folder, 'src', 'added'), { recursive: true })
  writeFileSync(join(folder, 'src', 'added', 'one.ts'), '')
  writeFileSync(join(folder, 'src', 'added', 'two.ts'), '')
  recordLoaded(folder, pid, now)
  assert.deepEqual(read().changed, ['src/added/one.ts', 'src/added/two.ts'])
})

test('of two runs for one process, the record of the one that started later stays, whichever finishes last', t => {
  const { folder, dir, read } = plugin(t)
  const earlier = new Date(now.getTime() - 1000)
  recordLoaded(folder, pid, now)
  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), '{"version":"1.2.2"}')
  recordLoaded(folder, pid, earlier)
  assert.deepEqual([read().version, read().recordedAt], ['1.2.3', now.toISOString()])
  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), '{"version":""}')
  assert.throws(() => recordLoaded(folder, pid, earlier), { message: `Invalid version "" in ${join(folder, '.claude-plugin', 'plugin.json')}` })
  assert.deepEqual([readdirSync(dir), read().version, read().recordedAt], [[`${pid}.json`], '1.2.3', now.toISOString()])
})

test('a checkout records its own commit when GIT_DIR names another repository', t => {
  const { root, folder, read } = plugin(t)
  const commitIn = (repository: string): string => {
    git(repository, 'init', '-q')
    git(repository, 'add', '.')
    git(repository, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'initial')
    return git(repository, 'rev-parse', 'HEAD')
  }
  const other = join(root, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'file'), 'other')
  const [commit, otherCommit] = [commitIn(folder), commitIn(other)]
  assert.notEqual(commit, otherCommit)
  process.env.GIT_DIR = join(other, '.git')
  t.after(() => delete process.env.GIT_DIR)
  recordLoaded(folder, pid, now)
  delete process.env.GIT_DIR
  assert.deepEqual([read().commit, read().changed], [commit, []])
})

test('a run that fails leaves no record, so an earlier load does not pass for this one', t => {
  const { folder, dir } = plugin(t)
  recordLoaded(folder, pid, now)
  assert.deepEqual(readdirSync(dir), [`${pid}.json`])
  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), '{"version":""}')
  assert.throws(() => recordLoaded(folder, pid, now), { message: `Invalid version "" in ${join(folder, '.claude-plugin', 'plugin.json')}` })
  assert.deepEqual(readdirSync(dir), [])
})
