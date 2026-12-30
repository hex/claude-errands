// ABOUTME: Runs every git command of the command line, each in the repository of the folder it names.
// ABOUTME: Removes the variables by which git's environment picks a repository, so one Claude Code runs with cannot redirect a command.
// ABOUTME: Runs none of the programs a repository's configuration or hooks can lead git to: a job's agent may have written them.
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { realpathSync } from 'node:fs'

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

let repositoryVariables: string[] | undefined

// This process's environment, with extra added, without the variables git lists as picking a repository and its index, objects
// and configuration: GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the rest. With one set, git -C <folder> reads the repository it
// names. git is asked for the list once per process; it answers outside a repository and whatever those variables hold.
// GIT_ALLOW_PROTOCOL names no protocol, so git starts no transport to fetch an object the repository lacks.
const environment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  repositoryVariables ??= execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', timeout: 5000 }).split('\n').filter(name => name !== '')
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, GIT_ALLOW_PROTOCOL: '' }
  for (const name of repositoryVariables) delete env[name]
  return env
}

// A command's arguments, with the settings off by which a repository has git run its file system monitor, its hooks and its
// signature checker.
const commandLine = (folder: string, args: string[]): string[] =>
  ['-C', folder, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'log.showSignature=false', ...args]

// A setting this process passes to git by environment variable to see that git reads settings there: git before 2.31 does not.
const PROBE = 'claude-errands.probe'

// Runs a git command with every filter driver off and every hook that a setting defines, which core.hooksPath does not stop.
// The person's own are off too: a driver can read the repository's settings and run what they name, as git-lfs does with
// lfs.extension.<name>.clean. The settings go by environment variable: git -c ends a setting's name at the first "=", which the
// name of a driver or a hook may hold. When git cannot list the settings, the command does not run, and that failure is the result.
const run = (folder: string, args: string[], options: { input?: string; timeoutMs?: number; env?: Record<string, string> } = {}): SpawnSyncReturns<string> => {
  const shared = { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, timeout: options.timeoutMs } as const
  const env = environment(options.env)
  const listed = spawnSync('git', commandLine(folder, ['config', '--list', '--name-only', '-z']), { ...shared, env: { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: PROBE, GIT_CONFIG_VALUE_0: '' } })
  if (listed.status !== 0) return listed
  const names = listed.stdout.split('\0')
  if (!names.includes(PROBE)) throw new Error('claude-errands needs git 2.31 or newer: this git ignores the settings that keep it from running programs a repository names')
  const named = (section: string): string[] => [...new Set(names.filter(name => name.startsWith(`${section}.`) && name.split('.').length > 2).map(name => name.slice(0, name.lastIndexOf('.'))))]
  const settings = [
    ...named('filter').flatMap(driver => [[`${driver}.clean`, ''], [`${driver}.process`, ''], [`${driver}.required`, 'false']] as const),
    ...named('hook').map(hook => [`${hook}.enabled`, 'false'] as const),
  ]
  settings.forEach(([name, value], index) => Object.assign(env, { [`GIT_CONFIG_KEY_${index}`]: name, [`GIT_CONFIG_VALUE_${index}`]: value }))
  return spawnSync('git', commandLine(folder, args), { ...shared, input: options.input, env: { ...env, GIT_CONFIG_COUNT: String(settings.length) } })
}

const outputOf = (folder: string, args: string[], result: SpawnSyncReturns<string>): string => {
  if (result.error) throw result.error
  process.stderr.write(result.stderr)
  if (result.status !== 0) throw new Error(`Command failed: git ${commandLine(folder, args).join(' ')}\n${result.stderr}`)
  return result.stdout
}

// A git command's output. Throws when git fails, and git's stderr goes to this process's.
export const git = (folder: string, ...args: string[]): string => outputOf(folder, args, run(folder, args))

// As git, for a command that reads input on its stdin.
export const gitReading = (folder: string, input: string, ...args: string[]): string => outputOf(folder, args, run(folder, args, { input }))

// A git command's exit status and output, for a caller that reads a failure itself. env is added to the environment.
export const gitResult = (folder: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string> } = {}): SpawnSyncReturns<string> =>
  run(folder, args, options)

// What changed in the work tree and the index. Porcelain v1 with -z: each entry is "XY path". With --no-renames a rename is a
// deletion and an addition, so both of its paths are listed and no entry carries a second path. A submodule is listed when the
// commit its HEAD names changed: to look for uncommitted changes in it, git would run the programs its own settings name.
export const STATUS = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty']

// Where git keeps a repository's branches and its worktrees' registrations; a linked worktree's lies outside it.
export const commonGitDir = (dir: string): string =>
  realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim())
