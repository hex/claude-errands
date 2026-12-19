// ABOUTME: Runs every git command of the command line, each in the repository of the folder it names.
// ABOUTME: Removes the variables by which git's environment picks a repository, so one Claude Code runs with cannot redirect a command.
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process'

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

let repositoryVariables: string[] | undefined

// This process's environment, with extra added, without the variables git lists as picking a repository and its index, objects
// and configuration: GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the rest. With one set, git -C <folder> reads the repository it
// names. git is asked for the list once per process; it answers outside a repository and whatever those variables hold.
const environment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  repositoryVariables ??= execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8', timeout: 5000 }).split('\n').filter(name => name !== '')
  const env = { ...process.env, ...extra }
  for (const name of repositoryVariables) delete env[name]
  return env
}

// A git command's output. Throws when git fails, and git's stderr goes to this process's.
export const git = (folder: string, ...args: string[]): string =>
  execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, env: environment() })

// As git, for a command that reads input on its stdin.
export const gitReading = (folder: string, input: string, ...args: string[]): string =>
  execFileSync('git', ['-C', folder, ...args], { input, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, env: environment() })

// A git command's exit status and output, for a caller that reads a failure itself. env is added to the environment.
export const gitResult = (folder: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string> } = {}): SpawnSyncReturns<string> =>
  spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, timeout: options.timeoutMs, env: environment(options.env) })
