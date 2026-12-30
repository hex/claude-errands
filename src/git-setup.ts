// ABOUTME: Records what decides which programs git runs in a job's repository when the job is sent, and names what changed since.
// ABOUTME: claude-errands runs none of those programs itself (see git.ts); Claude and the person do when they use git there. Also names
// ABOUTME: those that git commit would run, for a commit made without them.
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { commonGitDir, git, gitResult, type Repository } from './git.ts'

// folder: the job's worktree, or the repository of a worktree the agent creates. gitDir: the git directory it leads to.
// digests: one for each setting of the repository's own configuration and each hook, under the name a person knows it by. A
// setting's value stays out of the record: it can hold a credential.
export type GitSetup = { folder: string; gitDir: string; digests: Record<string, string> }

const digest = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex')

// What git config prints for each setting it finds, with the setting's scope. The values that git.ts passes itself have the scope
// "command".
const scopedSettings = (repository: Repository, ...args: string[]): { scope: string; printed: string }[] => {
  const fields = git(repository, 'config', '--show-scope', '-z', ...args).split('\0')
  const settings: { scope: string; printed: string }[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) settings.push({ scope: fields[index] ?? '', printed: fields[index + 1] ?? '' })
  return settings
}

// What scopedSettings gives as printed for a listing: a name, or a name and a value with a line break between them.
const nameOf = (entry: string): string => entry.split('\n', 1)[0] ?? ''
const valueOf = (entry: string): string => entry.slice(entry.indexOf('\n') + 1)

// The settings of the repository's own files, with what those include. Left out is what git push -u and git worktree add write
// for a branch: the ref it merges, whether it rebases, and a remote the settings define. Any other remote is a path or an address.
const repositorySettings = (folder: string): Map<string, string[]> => {
  const settings = new Map<string, string[]>()
  for (const { scope, printed } of scopedSettings(folder, '--list')) {
    if (!['local', 'worktree'].includes(scope)) continue
    settings.set(nameOf(printed), [...settings.get(nameOf(printed)) ?? [], printed])
  }
  const namesRemote = (entry: string): boolean => {
    const remote = valueOf(entry)
    return remote === '.' || settings.has(`remote.${remote}.url`)
  }
  return new Map([...settings].filter(([name, entries]) => !/^branch\..+\.(merge|rebase)$/s.test(name) && !(/^branch\..+\.remote$/s.test(name) && entries.every(namesRemote))))
}

// The folders git takes hooks from, by path, with the name the record gives each: the repository's own, and the one that
// core.hooksPath names. The value that git.ts passes on the command line is left out.
const hookFolders = (folder: string): Map<string, string> => {
  const folders = new Map([[join(commonGitDir(folder), 'hooks'), 'hooks']])
  const configured = scopedSettings(folder, '--type=path', '--get-all', 'core.hooksPath').findLast(({ scope }) => scope !== 'command')?.printed ?? ''
  if (configured !== '' && !folders.has(resolve(folder, configured))) folders.set(resolve(folder, configured), 'core.hooksPath')
  return folders
}

const MAX_HOOK_BYTES = 1024 * 1024

// What `read` gives, or the system's error code: a file that cannot be read is a state to record, as the job's agent can
// make one and must not keep wait from its report by that.
const orErrorCode = <T>(read: () => T): T | string => {
  try { return read() } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
    throw error
  }
}

// A hook's content and whether git may run it. Anything but a file is recorded as that alone: reading a pipe never ends. A
// large file is recorded by its size and the time of its last change.
const hookDigest = (path: string): string => orErrorCode(() => {
  const stat = statSync(path)
  if (!stat.isFile()) return 'no file'
  return `${(stat.mode & 0o111) === 0 ? 'off' : 'on'} ${stat.size > MAX_HOOK_BYTES ? `${stat.size} ${stat.ctimeMs}` : digest(readFileSync(path))}`
})

// Each hook of a folder with its digest. A folder that is not there has none, and one that cannot be read is recorded as such.
const hooksIn = (path: string, shown: string): (readonly [string, string])[] => {
  const entries = orErrorCode(() => readdirSync(path, { withFileTypes: true }))
  if (typeof entries === 'string') return ['ENOENT', 'ENOTDIR'].includes(entries) ? [] : [[shown, entries]]
  return entries.filter(entry => !entry.isDirectory() && !entry.name.endsWith('.sample')).map(({ name }) => [`${shown}/${name}`, hookDigest(join(path, name))])
}

export const readGitSetup = (folder: string): GitSetup => {
  const hooks = [...hookFolders(folder)].flatMap(([path, shown]) => hooksIn(path, shown))
  return {
    folder, gitDir: realpathSync(git(folder, 'rev-parse', '--absolute-git-dir').trim()),
    digests: Object.fromEntries([
      ...[...repositorySettings(folder)].map(([name, entries]) => [name, digest(entries.join('\0'))] as const),
      ...hooks,
    ]),
  }
}

// moved: the folder leads git to another git directory, whose settings and hooks say nothing about the first one's.
// same: names holds each setting and hook that was added, changed or removed, sorted.
export type GitSetupChange = { kind: 'moved'; gitDir: string } | { kind: 'same'; names: string[] }

export const gitSetupChange = (before: GitSetup): GitSetupChange => {
  const now = readGitSetup(before.folder)
  if (now.gitDir !== before.gitDir) return { kind: 'moved', gitDir: now.gitDir }
  const names = new Set([...Object.keys(before.digests), ...Object.keys(now.digests)])
  return { kind: 'same', names: [...names].filter(name => before.digests[name] !== now.digests[name]).sort() }
}

// The settings and hooks that git finds in a worktree the agent created and that the repository did not have, or had
// otherwise, at the send. A worktree can have settings of its own, and a relative core.hooksPath leads to its own files.
export const setupOnlyIn = (worktree: string, before: GitSetup): string[] => {
  if (!existsSync(join(worktree, '.git')) || gitResult(worktree, ['rev-parse', '--git-dir']).status !== 0) return []
  return Object.entries(readGitSetup(worktree).digests).filter(([name, value]) => before.digests[name] !== value).map(([name]) => name)
}

// The hooks git runs for a commit.
const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change']

// Whether git would run this file as a hook. As in git, a file this process may not execute, or cannot reach, is none.
const runsAsHook = (path: string): boolean => {
  try { accessSync(path, constants.X_OK) } catch { return false }
  return statSync(path).isFile()
}

// The hooks, the core.hooksPath and the signing by which git commit would run a program in a repository, sorted, under the names a
// person knows them by. core.hooksPath counts wherever it leads: with it set, git reads no hook of the repository's own folder.
export const commitPrograms = (repository: Repository): string[] => {
  const hooks = join(commonGitDir(repository), 'hooks')
  const settings = scopedSettings(repository, '--list').filter(({ scope }) => scope !== 'command').map(({ printed }) => printed)
  const hookEvents = settings.filter(entry => /^hook\..+\.event$/s.test(nameOf(entry)) && COMMIT_HOOKS.includes(valueOf(entry))).map(nameOf)
  return [...new Set([
    ...COMMIT_HOOKS.filter(name => runsAsHook(join(hooks, name))).map(name => `hooks/${name}`),
    ...hookEvents,
    ...(settings.some(entry => nameOf(entry) === 'core.hookspath') ? ['core.hooksPath'] : []),
    ...(git(repository, 'config', '--type=bool', '--default=false', '--get', 'commit.gpgsign').trim() === 'true' ? ['commit.gpgsign'] : []),
  ])].sort()
}
