// ABOUTME: Records the plugin folder and version loaded by a Claude Code process.
// ABOUTME: Only a checkout rooted at that folder contributes a commit and changed paths.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitResult } from './git.ts'
import { stateDir, withLoadedRecordLock } from './job.ts'
import { ancestorProcesses } from './mode.ts'

type Checkout = { commit: string; changed: string[] } | { commit: null; changed: null }

export const checkout = (folder: string): Checkout => {
  const git = (...args: string[]) => gitResult(folder, args, { timeoutMs: 5000, env: { LC_ALL: 'C' } })
  const output = (result: ReturnType<typeof git>): string => {
    if (result.status !== 0) {
      const reason = result.error?.message ?? (result.stderr.trim() || `exit ${result.signal ?? result.status}`)
      throw new Error(`git in ${folder} failed: ${reason}`)
    }
    return result.stdout
  }
  const top = git('rev-parse', '--show-toplevel')
  // No repository holds the folder: git looked in "any of the parent directories", or in "any parent up to mount point <path>"
  // when a parent is on another filesystem. A .git that names a missing repository reads otherwise and fails below.
  if (top.status === 128 && top.stderr.startsWith('fatal: not a git repository (or any ')) {
    return { commit: null, changed: null }
  }
  if (realpathSync(output(top).slice(0, -1)) !== folder) return { commit: null, changed: null }
  const commit = output(git('rev-parse', '--verify', 'HEAD')).trim()
  const status = output(git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'))
  const changed = status.split('\0').filter(entry => entry !== '').map(entry => entry.slice(3))
  return { commit, changed }
}

const pluginVersion = (folder: string): string => {
  const path = join(folder, '.claude-plugin', 'plugin.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error}`)
  }
  const version = manifest && typeof manifest === 'object' && 'version' in manifest ? manifest.version : undefined
  if (typeof version !== 'string' || !version.trim()) throw new Error(`Invalid version ${JSON.stringify(version)} in ${path}`)
  return version
}

// Whether the record at path is of a run that started after now. A record whose time cannot be read is of no run that can be
// placed, so it counts as none.
const fromLaterRun = (path: string, now: Date): boolean => {
  if (!existsSync(path)) return false
  let record: unknown
  try {
    record = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
  const recordedAt = record && typeof record === 'object' && 'recordedAt' in record ? record.recordedAt : undefined
  return typeof recordedAt === 'string' && Date.parse(recordedAt) > now.getTime()
}

// now is when this run started. Of two runs for one process, the record left is that of the run that started later, whichever
// finishes last: a run neither removes nor replaces a record of a run that started after it.
export const recordLoaded = (pluginRoot: string, pid: number, now: Date): void => {
  const dir = join(stateDir(), 'loaded')
  const path = join(dir, `${pid}.json`)
  // A run that fails leaves no record from before its start, so an earlier load of this process does not pass for this one.
  withLoadedRecordLock(pid, () => {
    if (!fromLaterRun(path, now)) rmSync(path, { force: true })
  })
  const folder = realpathSync(pluginRoot)
  const parent = ancestorProcesses().find(entry => entry.pid === pid)
  if (!parent) throw new Error(`Cannot find process ${pid} among the ancestors of process ${process.pid}`)
  const record = {
    pid, startedAt: parent.startedAt.toISOString(), folder, version: pluginVersion(folder), ...checkout(folder), recordedAt: now.toISOString(),
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const partial = `${path}.${process.pid}.partial`
  writeFileSync(partial, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  chmodSync(partial, 0o600)
  withLoadedRecordLock(pid, () => {
    if (fromLaterRun(path, now)) rmSync(partial)
    else renameSync(partial, path)
  })
}
