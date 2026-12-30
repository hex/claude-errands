// ABOUTME: Tests the change report against real git repositories: what an agent committed or left
// ABOUTME: uncommitted since a job's baseline, split by the brief's allow-list.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { captureBaseline, reportChanges } from '../src/changes.ts'

const scratch = (): { dir: string; write(path: string, text: string): void; run(...args: string[]): void } => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-changes-')))
  const run = (...args: string[]): void => { execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args]) }
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  run('init', '-q', '-b', 'main')
  write('README.md', 'scratch\n')
  write('other.txt', 'one\n')
  run('add', '-A')
  run('commit', '-q', '-m', 'initial')
  return { dir, write, run }
}

test('a commit inside the allow-list is clean', () => {
  const repo = scratch()
  const baseline = captureBaseline(repo.dir)
  repo.write('src/a.ts', 'export const a = 1\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'add a')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.equal(report.commits.length, 1)
  assert.match(report.commits[0] ?? '', / add a$/)
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore, report.uncommitted], [[], [], false])
})
test('a commit outside the allow-list is reported', () => {
  const repo = scratch()
  const baseline = captureBaseline(repo.dir)
  repo.write('docs/x.md', 'x\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'add doc')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['docs/x.md'])
})
test('an uncommitted file outside the allow-list is reported', () => {
  const repo = scratch()
  const baseline = captureBaseline(repo.dir)
  repo.write('notes.txt', 'n\n')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.uncommitted], [['notes.txt'], true])
})
test('a file modified before the job and untouched since is listed separately', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore], [[], ['other.txt']])
})
test('a file modified before the job and changed again is outside the allow-list', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  repo.write('other.txt', 'three\n')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore], [['other.txt'], []])
})
test('a file modified before the job and restored since is outside the allow-list', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  repo.run('checkout', '--', 'other.txt')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['other.txt'])
})
test('files modified before the job are matched by name, whatever characters the name holds', () => {
  const repo = scratch()
  for (const name of ['line\nbreak.txt', '"quoted.txt', 'glob[1].txt', 'plain.txt']) repo.write(name, 'before\n')
  repo.write('other.txt', 'two\n')
  repo.write('staged.txt', 'staged\n')
  repo.run('add', 'staged.txt')
  const baseline = captureBaseline(repo.dir)
  repo.write('plain.txt', 'changed\n')
  repo.run('add', 'other.txt')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore], [['other.txt', 'plain.txt'], ['"quoted.txt', 'glob[1].txt', 'line\nbreak.txt', 'staged.txt']])
})
// The pointer is what git-lfs 3.8.1 writes for a file that holds the one character x.
test('a Git LFS file counts as changed only when its content or its mode is not what git recorded', () => {
  const repo = scratch()
  repo.write('.gitattributes', '*.bin filter=lfs\n')
  repo.write('asset.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881\nsize 1\n')
  repo.run('-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'add', '-A')
  repo.run('-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'commit', '-q', '-m', 'add asset')
  repo.write('asset.bin', 'x')
  const baseline = captureBaseline(repo.dir)
  assert.deepEqual(baseline.dirty, {})
  const unchanged = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([unchanged.outsideAllowList, unchanged.uncommitted], [[], false])
  chmodSync(join(repo.dir, 'asset.bin'), 0o755)
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['asset.bin'])
  chmodSync(join(repo.dir, 'asset.bin'), 0o644)
  repo.write('asset.bin', 'y')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['asset.bin'])
})
test('a file that git records as a Git LFS pointer counts as changed when no attribute gives it to Git LFS', () => {
  const repo = scratch()
  repo.write('asset.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881\nsize 1\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'add asset')
  const baseline = captureBaseline(repo.dir)
  repo.write('asset.bin', 'x')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['asset.bin'])
})
test('a rename is reported under both paths, spaces intact', () => {
  const repo = scratch()
  const baseline = captureBaseline(repo.dir)
  mkdirSync(join(repo.dir, 'docs'))
  repo.run('mv', 'README.md', 'docs/READ ME.md')
  repo.run('commit', '-q', '-m', 'rename')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['README.md', 'docs/READ ME.md'])
})
test('an uncommitted rename is reported under both paths', () => {
  const repo = scratch()
  // Whatever the user's git configuration says about rename detection in status.
  repo.run('config', 'status.renames', 'true')
  const baseline = captureBaseline(repo.dir)
  repo.run('mv', 'other.txt', 'moved.txt')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['moved.txt', 'other.txt'])
})
test('a pre-modified file deleted during the job is outside the allow-list', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'other.txt'))
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).outsideAllowList, ['other.txt'])
})
test('a file committed during the job is outside the allow-list even if it was modified before', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  repo.run('add', 'other.txt')
  repo.run('commit', '-q', '-m', 'commit other')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore], [['other.txt'], []])
})
test('a pre-modified file whose staged content changed is outside the allow-list', () => {
  const repo = scratch()
  repo.write('other.txt', 'two\n')
  const baseline = captureBaseline(repo.dir)
  repo.write('other.txt', 'staged\n')
  repo.run('add', 'other.txt')
  repo.write('other.txt', 'two\n')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.modifiedBefore], [['other.txt'], []])
})

// A job branch that is behind main by docs/up.md when its baseline is taken, the way a brief that says "rebase onto main" finds it.
const jobBranchBehindMain = () => {
  const repo = scratch()
  repo.run('branch', 'job')
  repo.write('docs/up.md', 'upstream\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'upstream doc')
  const upstream = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--short', 'main'], { encoding: 'utf8' }).trim()
  repo.run('checkout', '-q', 'job')
  const baseline = captureBaseline(repo.dir)
  const commit = (path: string, text: string, message: string): void => {
    repo.write(path, text)
    repo.run('add', '-A')
    repo.run('commit', '-q', '-m', message)
  }
  return { ...repo, baseline, upstream, commit }
}

test('files a rebase onto main brought in are listed as brought in, not as outside the allow-list, and main\'s commits are not the job\'s', () => {
  const repo = jobBranchBehindMain()
  repo.commit('src/a.ts', 'export const a = 1\n', 'add a')
  repo.run('rebase', '-q', 'main')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [[], { from: 'main', commit: repo.upstream, paths: ['docs/up.md'] }])
  assert.deepEqual(report.commits.map(line => line.replace(/^\S+ /, '')), ['add a'])
})
test('a file the job committed outside the allow-list is still reported after a rebase onto main', () => {
  const repo = jobBranchBehindMain()
  repo.commit('notes.md', 'n\n', 'add notes')
  repo.run('rebase', '-q', 'main')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['notes.md'], { from: 'main', commit: repo.upstream, paths: ['docs/up.md'] }])
})
test('a file main changed and the job then changed again is outside the allow-list', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  repo.commit('docs/up.md', 'upstream, edited by the job\n', 'edit upstream doc')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
test('a file main brought in that the job changed without committing is outside the allow-list', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  repo.write('docs/up.md', 'upstream, edited by the job\n')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
test('a file the job edited inside its merge of main is outside the allow-list', () => {
  const repo = jobBranchBehindMain()
  repo.commit('src/a.ts', 'export const a = 1\n', 'add a')
  repo.run('merge', '-q', '--no-ff', '--no-commit', 'main')
  repo.write('docs/up.md', 'upstream, edited in the merge\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'merge main')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
// The base is then no ancestor of what main brought, so nothing separates the job's changes from main's by trees alone.
const jobBranchWithEarlierCommit = () => {
  const repo = scratch()
  repo.run('checkout', '-q', '-b', 'job')
  repo.write('pre.txt', 'before the job\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'before the job')
  repo.run('checkout', '-q', 'main')
  repo.write('docs/up.md', 'upstream\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'upstream doc')
  repo.run('checkout', '-q', 'job')
  const baseline = captureBaseline(repo.dir)
  repo.run('rebase', '-q', 'main')
  return { ...repo, baseline }
}
test('a rebase that rewrote commits made on the branch before the job reports every changed path as outside the allow-list', () => {
  const repo = jobBranchWithEarlierCommit()
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
test('a file from before the job that the job deleted after such a rebase is outside the allow-list', () => {
  const repo = jobBranchWithEarlierCommit()
  repo.run('rm', '-q', 'pre.txt')
  repo.run('commit', '-q', '-m', 'delete pre')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md', 'pre.txt'], undefined])
})
test('a file the base had that the job deleted inside its merge of a branch forked before the base is outside the allow-list', () => {
  const repo = scratch()
  repo.run('checkout', '-q', '-b', 'old')
  repo.write('o.txt', 'o\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'old work')
  repo.run('checkout', '-q', 'main')
  repo.write('keep.txt', 'k\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'add keep')
  const baseline = captureBaseline(repo.dir)
  repo.run('merge', '-q', '--no-ff', '--no-commit', 'old')
  repo.run('rm', '-q', 'keep.txt')
  repo.run('commit', '-q', '-m', 'merge old')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['keep.txt', 'o.txt'], undefined])
})
test('a recorded branch whose commit is gone is passed over', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  const baseline = { ...repo.baseline, branchesAtSend: { 'refs/heads/gone': '0123456789012345678901234567890123456789', ...repo.baseline.branchesAtSend } }
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).broughtIn, { from: 'main', commit: repo.upstream, paths: ['docs/up.md'] })
})
test('a job that sits on part of a recorded branch, not at the commit it pointed to, reports every changed path as outside the allow-list', () => {
  const repo = scratch()
  repo.run('branch', 'job')
  for (const name of ['one', 'two']) {
    repo.write(`docs/${name}.md`, `${name}\n`)
    repo.run('add', '-A')
    repo.run('commit', '-q', '-m', name)
  }
  repo.run('checkout', '-q', 'job')
  const baseline = captureBaseline(repo.dir)
  repo.run('rebase', '-q', 'main~1')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/one.md'], undefined])
})
test('a file untracked at send that main also added, in the job\'s branch after its rebase, is outside the allow-list', () => {
  const repo = jobBranchBehindMain()
  repo.write('docs/up.md', 'upstream\n')
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'docs/up.md'))
  repo.run('rebase', '-q', 'main')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
test('files brought in from a remote branch that was ahead when the job was sent are named with that remote branch', () => {
  const origin = scratch()
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-changes-clone-')))
  execFileSync('git', ['clone', '-q', origin.dir, dir])
  const run = (...args: string[]): void => { execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args]) }
  run('checkout', '-q', '-b', 'job')
  origin.write('docs/up.md', 'upstream\n')
  origin.run('add', '-A')
  origin.run('commit', '-q', '-m', 'upstream doc')
  const upstream = execFileSync('git', ['-C', origin.dir, 'rev-parse', '--short', 'main'], { encoding: 'utf8' }).trim()
  run('fetch', '-q', 'origin')
  const baseline = captureBaseline(dir)
  run('rebase', '-q', 'origin/main')
  const report = reportChanges(dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [[], { from: 'origin/main', commit: upstream, paths: ['docs/up.md'] }])
})
test('a branch the agent created during the job does not make its own commits count as brought in', () => {
  const repo = scratch()
  repo.run('checkout', '-q', '-b', 'job')
  const baseline = captureBaseline(repo.dir)
  repo.write('notes.md', 'n\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'add notes')
  repo.run('branch', 'backup')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['notes.md'], undefined])
  assert.equal(report.commits.length, 1)
})
test('a baseline recorded before branches were noted reports every changed path as before', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  const { baseCommit, dirty } = repo.baseline
  const report = reportChanges(repo.dir, { baseCommit, dirty }, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})
test('files brought in are attributed to main, not to another branch that was also rebased onto it', () => {
  const repo = scratch()
  repo.run('branch', 'feature')
  repo.run('branch', 'job')
  repo.write('docs/up.md', 'upstream\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'upstream doc')
  const upstream = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--short', 'main'], { encoding: 'utf8' }).trim()
  repo.run('checkout', '-q', 'feature')
  repo.run('rebase', '-q', 'main')
  repo.write('feature.txt', 'f\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'feature work')
  repo.run('checkout', '-q', 'job')
  const baseline = captureBaseline(repo.dir)
  repo.run('rebase', '-q', 'main')
  assert.deepEqual(reportChanges(repo.dir, baseline, ['src/**']).broughtIn, { from: 'main', commit: upstream, paths: ['docs/up.md'] })
})
test('commits that reached main after the job was sent are not taken as brought in', () => {
  const repo = scratch()
  repo.run('checkout', '-q', '-b', 'job')
  const baseline = captureBaseline(repo.dir)
  repo.run('checkout', '-q', 'main')
  repo.write('docs/late.md', 'after the send\n')
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'late upstream doc')
  repo.run('checkout', '-q', 'job')
  repo.run('rebase', '-q', 'main')
  const report = reportChanges(repo.dir, baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/late.md'], undefined])
})
test('a commit outside the allow-list is still reported when the agent detaches HEAD at it', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  repo.commit('secrets.md', 's\n', 'add secrets')
  repo.run('checkout', '-q', '--detach')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['secrets.md'], { from: 'main', commit: repo.upstream, paths: ['docs/up.md'] }])
  assert.deepEqual(report.commits.map(line => line.replace(/^\S+ /, '')), ['add secrets'])
})
test('a branch that existed at send and that the agent moves onto its own commits does not hide them', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  repo.commit('secrets.md', 's\n', 'add secrets')
  repo.run('update-ref', 'refs/heads/main', 'HEAD')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['secrets.md'], { from: 'main', commit: repo.upstream, paths: ['docs/up.md'] }])
  assert.deepEqual(report.commits.map(line => line.replace(/^\S+ /, '')), ['add secrets'])
})
test('a file main brought in that the job then deleted is outside the allow-list', () => {
  const repo = jobBranchBehindMain()
  repo.run('rebase', '-q', 'main')
  repo.run('rm', '-q', 'docs/up.md')
  repo.run('commit', '-q', '-m', 'delete upstream doc')
  const report = reportChanges(repo.dir, repo.baseline, ['src/**'])
  assert.deepEqual([report.outsideAllowList, report.broughtIn], [['docs/up.md'], undefined])
})

test('an untracked directory link can be baselined', () => {
  const repo = scratch()
  symlinkSync('.', join(repo.dir, 'link'))
  const baseline = captureBaseline(repo.dir)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).modifiedBefore, ['link'])
})

test('a tracked file replaced by a directory link can be baselined', () => {
  const repo = scratch()
  const path = join(repo.dir, 'other.txt')
  rmSync(path)
  symlinkSync('.', path)
  const baseline = captureBaseline(repo.dir)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).modifiedBefore, ['other.txt'])
})

test('retargeting a link to identical content counts as a change', () => {
  const repo = scratch()
  repo.write('copy', 'one\n')
  const link = join(repo.dir, 'link')
  symlinkSync('other.txt', link)
  const baseline = captureBaseline(repo.dir)
  rmSync(link)
  symlinkSync('copy', link)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['link'])
})

test('editing a target leaves its link unchanged', () => {
  const repo = scratch()
  symlinkSync('other.txt', join(repo.dir, 'link'))
  const baseline = captureBaseline(repo.dir)
  repo.write('other.txt', 'edited')
  const report = reportChanges(repo.dir, baseline, [])
  assert.deepEqual([report.modifiedBefore, report.outsideAllowList], [['link'], ['other.txt']])
})

test('retargeting a broken link counts as a change', () => {
  const repo = scratch()
  const link = join(repo.dir, 'link')
  symlinkSync('missing', link)
  const baseline = captureBaseline(repo.dir)
  rmSync(link)
  symlinkSync('elsewhere', link)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['link'])
})

test('removing a broken link counts as a change', () => {
  const repo = scratch()
  const link = join(repo.dir, 'link')
  symlinkSync('missing', link)
  const baseline = captureBaseline(repo.dir)
  rmSync(link)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['link'])
})

test('a link differs from a file containing its target name', () => {
  const repo = scratch()
  repo.write('target', 'target')
  repo.write('file', 'target')
  const baseline = captureBaseline(repo.dir)
  const path = join(repo.dir, 'file')
  rmSync(path)
  symlinkSync('target', path)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['file'])
})

test('a directory replaced by a link does not hide a missing child', () => {
  const repo = scratch()
  repo.write('dir/file', 'same')
  repo.write('copy/file', 'same')
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'dir'), { recursive: true })
  symlinkSync('copy', join(repo.dir, 'dir'))
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['dir', 'dir/file'])
})

test('a file replaced by a directory counts as changed', () => {
  const repo = scratch()
  repo.write('file', 'content')
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'file'))
  mkdirSync(join(repo.dir, 'file'))
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['file'])
})

test('a nested repository without a commit has an unborn HEAD', () => {
  const repo = scratch()
  repo.run('init', '-q', '-b', 'main', 'nested')
  const baseline = captureBaseline(repo.dir)
  assert.equal(baseline.dirty['nested/'], 'repo:unborn index:absent')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).modifiedBefore, ['nested/'])
})

const withNestedRepo = () => {
  const repo = scratch()
  repo.run('init', '-q', '-b', 'main', 'nested')
  repo.run('-C', 'nested', 'commit', '-q', '--allow-empty', '-m', 'initial')
  return repo
}

test('a nested repository records HEAD and ignores inner edits', () => {
  const repo = withNestedRepo()
  const head = execFileSync('git', ['-C', join(repo.dir, 'nested'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const baseline = captureBaseline(repo.dir)
  assert.equal(baseline.dirty['nested/'], `repo:${head} index:absent`)
  repo.write('nested/note', 'draft')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).modifiedBefore, ['nested/'])
})

test('a commit in a nested repository counts as a change', () => {
  const repo = withNestedRepo()
  const baseline = captureBaseline(repo.dir)
  repo.run('-C', 'nested', 'commit', '-q', '--allow-empty', '-m', 'second')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['nested/'])
})

test('a nested repository losing its git directory counts as changed', () => {
  const repo = withNestedRepo()
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'nested', '.git'), { recursive: true })
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['nested/'])
})

test('a link replacing a nested repository preserves both reported names', () => {
  const repo = withNestedRepo()
  const baseline = captureBaseline(repo.dir)
  const path = join(repo.dir, 'nested')
  rmSync(path, { recursive: true })
  symlinkSync('.', path)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['nested', 'nested/'])
})

test('a changed submodule with a git file is compared by HEAD', () => {
  const repo = scratch()
  repo.run('init', '-q', '-b', 'main', '--separate-git-dir', join(repo.dir, '.git', 'inner'), 'sub')
  const commit = (name: string) => repo.run('-C', 'sub', 'commit', '-q', '--allow-empty', '-m', name)
  commit('initial')
  repo.run('add', '--no-warn-embedded-repo', 'sub')
  repo.run('commit', '-q', '-m', 'track submodule')
  commit('second')
  const baseline = captureBaseline(repo.dir)
  assert.deepEqual(reportChanges(repo.dir, baseline, []).modifiedBefore, ['sub'])
  commit('third')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['sub'])
})

test('a file replacing a nested repository counts as changed', () => {
  const repo = withNestedRepo()
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'nested'), { recursive: true })
  repo.write('nested', 'file')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['nested', 'nested/'])
})

test('a nested repository that loses HEAD is reported as changed', () => {
  const repo = withNestedRepo()
  const baseline = captureBaseline(repo.dir)
  rmSync(join(repo.dir, 'nested', '.git', 'HEAD'))
  assert.ok(reportChanges(repo.dir, baseline, []).outsideAllowList.includes('nested/'))
})

test('a commit in a nested repository with symlinked metadata counts as a change', () => {
  const repo = withNestedRepo()
  const metadata = join(repo.dir, 'nested', '.git')
  renameSync(metadata, join(repo.dir, '.git', 'inner'))
  symlinkSync('../.git/inner', metadata)
  const baseline = captureBaseline(repo.dir)
  repo.run('-C', 'nested', 'commit', '-q', '--allow-empty', '-m', 'second')
  assert.deepEqual(reportChanges(repo.dir, baseline, []).outsideAllowList, ['nested/'])
})
