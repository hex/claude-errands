// ABOUTME: Commits the requested files for an open Codex job with a grant.
// ABOUTME: Only the file reader uses the worktree. Git works in the registered git directory.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, matchesGlob } from 'node:path'
import { git, gitReading, gitResult, type Repository } from './git.ts'
import { commitPrograms } from './git-setup.ts'
import { withCommitGrant, type CommitGrant, type SentJob } from './job.ts'

type Request = { message: string; paths: string[] }
type Refusal = { kind: 'refused'; reason: string; paths: string[]; next: 'call again' | 'leave to Claude' }
export type CommitResult = Refusal | { kind: 'unknown'; reason: string } | { kind: 'committed'; commit: string; parent: string; paths: string[] }

export const refuseCommit = (reason: string, paths: string[] = [], next: Refusal['next'] = 'leave to Claude'): Refusal =>
  ({ kind: 'refused', reason, paths, next })

// Darwin sys/fcntl.h. Node exposes O_NOFOLLOW only for the final component.
const O_NOFOLLOW_ANY = 0x20000000

const folded = (path: string): string => path.normalize('NFD').toUpperCase().toLowerCase()

// A missing spelling is a deletion only for a file the parent actually has. Check every
// directory as well: two files with different names can introduce aliases of one folder.
const checkPaths = (repo: Repository, job: SentJob, parent: string, paths: string[]): Set<string> | Refusal => {
  const files = new Map<string, string>()
  for (const entry of git(repo, 'ls-tree', '-rz', parent).split('\0')) {
    if (entry) files.set(entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6))
  }
  const deleted = new Set<string>()
  const folders = new Map<string, Set<string>>()
  for (const path of paths) {
    const parts = path.split('/')
    if (Buffer.from(path).toString() !== path || path.includes('\0') || parts.some(part => ['', '.', '..', '.git'].includes(folded(part)))) {
      return refuseCommit('Use a normal relative path without a .git component.', [path], 'call again')
    }
    if (!job.allowedPaths.some(glob => matchesGlob(path, glob))) return refuseCommit('Path outside the allow-list.', [path], 'call again')
    if (files.get(path) === '160000') return refuseCommit('Cannot commit a submodule.', [path])
    let folder = job.worktree
    for (const [index, part] of parts.entries()) {
      let names = folders.get(folder)
      if (!names) {
        names = new Set(readdirSync(folder, { encoding: 'buffer' }).map(name => name.toString('hex')))
        folders.set(folder, names)
      }
      if (!names.has(Buffer.from(part).toString('hex'))) {
        if (!files.has(path)) return refuseCommit('No such file with that exact spelling.', [path], 'call again')
        deleted.add(path)
        break
      }
      folder = join(folder, part)
      const stat = lstatSync(folder)
      if (index === parts.length - 1) {
        if (!stat.isFile()) return refuseCommit('Cannot commit a link or other non-regular file.', [path])
      } else {
        if (!stat.isDirectory()) return refuseCommit('Cannot read through a linked folder or non-directory.', [path])
        if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) return refuseCommit('Nested repository.', [path])
      }
    }
  }

  // Absence from a sparse checkout says nothing about the intended contents.
  if (deleted.size) {
    for (const entry of git(repo, 'ls-files', '-t', '-z').split('\0')) {
      if (entry.startsWith('S ') && deleted.has(entry.slice(2))) {
        return refuseCommit('The index marks this missing path skip-worktree. Its absence is not a deletion.', [entry.slice(2)])
      }
    }
  }

  const spellings = new Map<string, string>()
  for (const path of paths) {
    if (deleted.has(path)) continue
    let prefix = ''
    for (const part of path.split('/')) {
      prefix = prefix ? prefix + '/' + part : part
      const key = folded(prefix)
      if (spellings.has(key) && spellings.get(key) !== prefix) return refuseCommit('Conflicting path spelling.', [path])
      spellings.set(key, prefix)
    }
  }
  for (const file of files.keys()) {
    if (deleted.has(file)) continue
    let prefix = ''
    for (const part of file.split('/')) {
      prefix = prefix ? prefix + '/' + part : part
      const requested = spellings.get(folded(prefix))
      if (requested && requested !== prefix) return refuseCommit(`Parent has a different spelling: ${prefix}`, paths.filter(path => path === requested || path.startsWith(requested + '/')))
    }
  }
  return deleted
}

// Give git a private copy and the parent's index so conversion of existing CRLF
// files and mode changes follow the same rules as git add.
const copyFile = (worktree: string, copy: string, path: string): void => {
  const fd = openSync(join(worktree, path), constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`)
    const destination = join(copy, path)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, readFileSync(fd), { flag: 'wx', mode: stat.mode & 0o100 ? 0o700 : 0o600 })
  } finally { closeSync(fd) }
}

// Keep standard trailers together without invoking any configured trailer command.
const withJobTrailer = (message: string, id: string): string => {
  const text = message.trim()
  const paragraphs = text.split(/\r?\n[ \t]*\r?\n/)
  const trailers = paragraphs.length > 1 && paragraphs.at(-1)?.split(/\r?\n/).every(line => /^(?:[\w-]+:|[ \t])/.test(line))
  return `${text}${trailers ? '\n' : '\n\n'}Claude-Errands-Job: ${id}\n`
}

const prepare = (job: SentJob, gitDir: string, parent: string, { message, paths }: Request, deleted: Set<string>): string => {
  // The granted directory is protected from sandbox writes. The system temporary directory is not.
  const temp = mkdtempSync(join(gitDir, 'claude-errands-index-'))
  try {
    const repo = { gitDir, index: join(temp, 'index'), workTree: join(temp, 'files') }
    mkdirSync(repo.workTree)
    git(repo, 'read-tree', parent)
    for (const path of paths) {
      if (!deleted.has(path)) copyFile(job.worktree, repo.workTree, path)
    }
    // A copy with a different spelling can still open at the deleted name on APFS.
    // Remove the exact index entries without consulting the filesystem.
    if (deleted.size) gitReading(repo, [...deleted].join('\0') + '\0', 'update-index', '--force-remove', '-z', '--stdin')
    const present = paths.filter(path => !deleted.has(path))
    if (present.length) gitReading(repo, present.join('\0') + '\0', `--attr-source=${parent}`, 'update-index', '--add', '-z', '--stdin')
    const tree = git(repo, 'write-tree').trim()
    return gitReading(repo, withJobTrailer(message, job.id), 'commit-tree', tree, '-p', parent).trim()
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

const commitFiles = (job: SentJob, grant: CommitGrant, request: Request): CommitResult => {
  const repo = { gitDir: grant.gitDir }
  const ref = `refs/heads/${grant.branch}`
  for (const marker of ['MERGE_HEAD', 'rebase-apply', 'rebase-merge', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']) {
    if (lstatSync(join(grant.gitDir, marker), { throwIfNoEntry: false })) return refuseCommit(`Git operation in progress: ${marker}`, request.paths)
  }
  if (grant.branch !== job.branch || git(repo, 'symbolic-ref', '--no-recurse', 'HEAD').trimEnd() !== ref) {
    return refuseCommit('HEAD must name the job branch.', request.paths)
  }
  const parent = git(repo, 'rev-parse', '--verify', ref).trim()
  const programs = commitPrograms(repo)
  if (programs.length) return refuseCommit(`This repository uses ${programs.join(', ')}. Claude must commit.`, request.paths)
  const checked = checkPaths(repo, job, parent, request.paths)
  if (!(checked instanceof Set)) return checked
  const fields = gitReading(repo, request.paths.join('\0') + '\0', `--attr-source=${parent}`, 'check-attr', '-z', '--stdin',
    'filter', 'ident', 'working-tree-encoding').split('\0')
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [path, name, value] = fields.slice(i, i + 3)
    if (!path || !name || value === undefined) return refuseCommit('Could not read the file attributes.', request.paths)
    if (value !== 'unspecified' && value !== 'unset') return refuseCommit(`Unsupported attribute: ${name}`, [path])
  }
  const commit = prepare(job, grant.gitDir, parent, request, checked)
  const { paths } = request
  const changed = new Set(git(repo, 'diff-tree', '--name-only', '--no-renames', '-r', '-z', parent, commit).split('\0').filter(Boolean))
  const unchanged = paths.filter(path => !changed.has(path))
  if (unchanged.length) return refuseCommit(`Files unchanged at ${parent}.`, unchanged, changed.size ? 'call again' : 'leave to Claude')
  if (changed.size !== paths.length) return refuseCommit('The result would change additional files.', paths)
  const staged = gitResult(repo, ['read-tree', '-i', '-m', parent, commit])
  if (staged.status !== 0) return refuseCommit(`Cannot update the index. Check staged changes. ${staged.error?.message ?? staged.stderr}`, paths)
  const success = { kind: 'committed', commit, parent, paths } as const
  try {
    const subject = request.message.trim().split(/[\r\n]/, 1)[0]
    const result = gitResult(repo, ['update-ref', '--no-deref', '-m', `commit (claude-errands): ${subject}`, ref, commit, parent])
    if (result.status === 0) return success
    const included = gitResult(repo, ['merge-base', '--is-ancestor', commit, ref])
    if (included.status === 0) return success
    if (result.status !== null && included.status === 1) {
      return refuseCommit(`The files were staged but git could not move ${ref}: ${result.stderr}`, paths)
    }
  } catch {
    // After attempting the move, only positive evidence can rule out a lost reply.
  }
  return { kind: 'unknown', reason: `Check ${ref} for ${commit}. Files may be staged. Do not retry.` }
}

export const commitChanges = (jobId: string, threadId: string, request: Request): CommitResult => {
  if (!request.message.trim() || request.message.includes('\0')) return refuseCommit('Give a nonempty commit message.', [], 'call again')
  if (!request.paths.length || new Set(request.paths).size !== request.paths.length) {
    return refuseCommit('Give at least one path and name each path once.', request.paths, 'call again')
  }
  let completed: CommitResult | undefined
  try {
    const answer = withCommitGrant(jobId, (job, grant) => {
      if (job.transport !== 'codex' || job.target !== threadId) return refuseCommit('This job did not go to this Codex thread.')
      if (process.platform !== 'darwin') return refuseCommit('This tool needs macOS.')
      completed = commitFiles(job, grant, request)
      return completed
    })
    return answer.kind === 'ran' ? answer.result : refuseCommit(answer.reason)
  } catch (error) {
    // Releasing the job lock can fail after the branch has moved.
    return completed ?? refuseCommit(String(error), request.paths)
  }
}
