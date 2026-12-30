// ABOUTME: Records what a worktree looked like when a job was sent, and reports what changed since:
// ABOUTME: commits, files outside the brief's allow-list, files another branch brought in, and files already modified beforehand.
import { createHash } from 'node:crypto'
import { lstatSync, readlinkSync } from 'node:fs'
import { dirname, join, matchesGlob } from 'node:path'
import { git, gitReading, gitResult } from './git.ts'

// branchesAtSend: the local and remote-tracking branches that held commits the base commit lacks at send time, by full
// name, with the commit each pointed to then. A record written before they were noted has none, and its report takes
// nothing as brought in.
export type Baseline = { baseCommit: string; dirty: Record<string, string>; branchesAtSend?: Record<string, string> }
// from: the branch the job's branch took commits in from, by rebase or merge; commit: the newest of them, abbreviated;
// paths: those outside the allow-list that are the same now as at that commit.
export type BroughtIn = { from: string; commit: string; paths: string[] }
// broughtIn: present only when it has paths.
export type ChangeReport = { commits: string[]; outsideAllowList: string[]; modifiedBefore: string[]; uncommitted: boolean; broughtIn?: BroughtIn }

const nulSeparated = (output: string): string[] => output.split('\0').filter(entry => entry !== '')

// Porcelain v1 with -z: each entry is "XY path". With --no-renames a rename is a deletion and an addition,
// so both of its paths are listed and no entry carries a second path.
const dirtyPaths = (worktree: string): string[] =>
  nulSeparated(git(worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')).map(entry => entry.slice(3))

// Git resolves the nested .git whether it is a directory, file or symlink. Explicit --git-dir
// prevents Git from finding the parent repository if the nested one is gone.
const directoryState = (folder: string): string => {
  const metadata = lstatSync(join(folder, '.git'), { throwIfNoEntry: false })
  if (!metadata) return 'directory'
  const head = gitResult(folder, ['--git-dir=.git', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (head.error) throw head.error
  if (head.status === null) throw new Error(`Git stopped while reading HEAD in ${folder}: ${head.signal}`)
  if (head.status === 1) return 'repo:unborn'
  if (head.status !== 0) return 'repo:unreadable'
  return `repo:${head.stdout.trim()}`
}

// Working tree and index together: a path counts as untouched only when neither changed since the baseline. One git
// run hashes regular files and one lists the index, whatever the number of paths: a session folder can hold
// thousands of untracked files, and two runs per path took minutes there. hash-object --stdin-paths reads one path per
// line and unquotes a line that starts with a double quote, so such a path is hashed on its own.
const contentHashes = (worktree: string, paths: string[]): [string, string][] => {
  if (paths.length === 0) return []
  const working = new Map<string, string>()
  const listable: string[] = []
  // A directory containing a baseline path can itself have been replaced by a link.
  const directories = new Map<string, boolean>([['.', true]])
  const isDirectory = (path: string): boolean => {
    const known = directories.get(path)
    if (known !== undefined) return known
    const present = isDirectory(dirname(path)) && lstatSync(join(worktree, path), { throwIfNoEntry: false })?.isDirectory() === true
    directories.set(path, present)
    return present
  }
  for (const path of paths) {
    if (!isDirectory(dirname(path))) continue
    // Git lists untracked repositories with a slash. A trailing slash makes lstat follow a replacement link.
    const file = join(worktree, path.replace(/\/$/, ''))
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(file, { encoding: 'buffer' })
      working.set(path, `link:${createHash('sha256').update(target).digest('hex')}`)
    } else if (stat.isDirectory()) {
      working.set(path, directoryState(file))
    } else if (path.endsWith('/')) {
      // The former directory is gone. Git reports the replacement file under its own name.
      continue
    } else if (path.includes('\n') || path.startsWith('"')) {
      working.set(path, git(worktree, 'hash-object', '--', path).trim())
    } else {
      listable.push(path)
    }
  }
  if (listable.length > 0) {
    const hashes = gitReading(worktree, listable.map(path => `${path}\n`).join(''), 'hash-object', '--stdin-paths').split('\n').filter(line => line !== '')
    if (hashes.length !== listable.length) throw new Error(`git hash-object --stdin-paths in ${worktree} gave ${hashes.length} hashes for ${listable.length} paths`)
    hashes.forEach((hash, index) => working.set(listable[index] ?? '', hash))
  }
  const staged = new Map<string, string[]>()
  for (const entry of nulSeparated(git(worktree, 'ls-files', '--stage', '-z'))) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    staged.set(path, [...staged.get(path) ?? [], entry.slice(0, tab).split(/\s+/, 2).join(' ')])
  }
  return paths.map(path => [path, `${working.get(path) ?? 'deleted'} index:${staged.get(path)?.join(',') ?? 'absent'}`])
}

// A branch whose commits the base already holds can bring nothing in, so it is not recorded. A remote's HEAD is left
// out: it is a second name for one of that remote's branches.
export const branchesAhead = (repository: string, baseCommit: string): Record<string, string> =>
  Object.fromEntries(git(repository, 'for-each-ref', `--no-merged=${baseCommit}`, '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes')
    .split('\n').filter(line => line !== '').map(line => line.split(' ') as [string, string]).filter(([name]) => !/^refs\/remotes\/[^/]+\/HEAD$/.test(name)))

export const captureBaseline = (worktree: string): Baseline => {
  const baseCommit = git(worktree, 'rev-parse', 'HEAD').trim()
  return { baseCommit, dirty: Object.fromEntries(contentHashes(worktree, dirtyPaths(worktree))), branchesAtSend: branchesAhead(worktree, baseCommit) }
}

const shortName = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, '')

const isAncestor = (worktree: string, ancestor: string, descendant: string): boolean =>
  gitResult(worktree, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0

// The newest commit the job's branch holds since the baseline that a branch pointed at when the job was sent, and
// that branch. Where the branches pointed at send time is what counts, not where they point now: a branch the agent
// creates, moves or pushes onto its own commits brings nothing in. The commit must descend from the base: then all
// between the base and it is the other branch's, and all after it the job's. Without that, as when the job's rebase
// rewrote commits made on the branch before the job, trees cannot tell the two apart, and nothing counts as brought in.
const upstreamTakenIn = (worktree: string, baseline: Baseline): { from: string; commit: string } | undefined => {
  const recorded = Object.entries(baseline.branchesAtSend ?? {})
  // A recorded commit can be gone, after a branch was deleted and pruned; rev-list would refuse the whole list.
  const distinct = [...new Set(recorded.map(([, tip]) => tip))]
  const kinds = gitReading(worktree, distinct.join('\n'), 'cat-file', '--batch-check=%(objecttype)').split('\n')
  const tips = distinct.filter((_, index) => kinds[index] === 'commit')
  if (tips.length === 0) return undefined
  const sinceBase = git(worktree, 'rev-list', '--topo-order', `${baseline.baseCommit}..HEAD`).split('\n').filter(commit => commit !== '')
  const notRecorded = new Set(gitReading(worktree, ['HEAD', `^${baseline.baseCommit}`, ...tips.map(tip => `^${tip}`)].join('\n'), 'rev-list', '--stdin').split('\n'))
  const commit = sinceBase.find(candidate => !notRecorded.has(candidate))
  const from = recorded.find(([, tip]) => tip === commit)
  if (commit === undefined || from === undefined || !isAncestor(worktree, baseline.baseCommit, commit)) return undefined
  return { from: shortName(from[0]), commit }
}

export const reportChanges = (worktree: string, baseline: Baseline, allowedPaths: string[]): ChangeReport => {
  const committed = new Set(nulSeparated(git(worktree, 'diff', '--name-only', '-z', '--no-renames', baseline.baseCommit, 'HEAD')))
  const dirtyNow = new Set(dirtyPaths(worktree))
  const upstream = upstreamTakenIn(worktree, baseline)
  // Everything after the upstream commit is the job's, including a change that puts a path back as the base had it.
  const changedSinceUpstream = upstream === undefined ? null : new Set(nulSeparated(git(worktree, 'diff', '--name-only', '-z', '--no-renames', upstream.commit, 'HEAD')))
  const candidates = [...new Set([...committed, ...(changedSinceUpstream ?? []), ...dirtyNow, ...Object.keys(baseline.dirty)])].sort()
  const outsideAllowList: string[] = []
  const modifiedBefore: string[] = []
  const broughtInPaths: string[] = []
  const reported = candidates.filter(path => !allowedPaths.some(glob => matchesGlob(path, glob)))
  const hashesNow = new Map(contentHashes(worktree, reported.filter(path => baseline.dirty[path] !== undefined && !committed.has(path))))
  for (const path of reported) {
    const before = baseline.dirty[path]
    const untouched = before !== undefined && !committed.has(path) && hashesNow.get(path) === before
    const broughtIn = changedSinceUpstream !== null && committed.has(path) && !changedSinceUpstream.has(path) && before === undefined && !dirtyNow.has(path)
    ;(untouched ? modifiedBefore : broughtIn ? broughtInPaths : outsideAllowList).push(path)
  }
  const log = git(worktree, 'log', '--format=%h %s', `${baseline.baseCommit}..HEAD`, ...(upstream === undefined ? [] : [`^${upstream.commit}`])).trim()
  return {
    commits: log === '' ? [] : log.split('\n'), outsideAllowList, modifiedBefore, uncommitted: dirtyNow.size > 0,
    ...(upstream !== undefined && broughtInPaths.length > 0 ? { broughtIn: { from: upstream.from, commit: git(worktree, 'rev-parse', '--short', upstream.commit).trim(), paths: broughtInPaths } } : {}),
  }
}
