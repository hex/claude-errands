// ABOUTME: Claude's live permission mode per session: the record the PreToolUse hook writes before each Bash call, and the
// ABOUTME: reader send uses to learn the session's live mode and whether Claude's own sandbox lets commands reach the network.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { ClaudeMode } from './access.ts'
import { stateDir } from './job.ts'

// How long a record is trusted as the mode of the command that reads it. The hook runs before Claude's permission prompt, so the
// gap to the command holds the time a person takes to approve it, besides the 0.1 to 6.6 s measured with no prompt. An older
// record may come from an earlier call: this call's hook failed, or the command ran long after its call began.
const MODE_RECORD_MAX_AGE_MS = 60_000

// The session's mode as its newest record gives it, or why it is not known; networkAllowed comes from sandboxAllowsNetwork.
export type ClaudeAccess = { kind: 'known'; mode: ClaudeMode; networkAllowed: boolean } | { kind: 'unknown'; reason: string }

// Where Claude Code reads the settings that can turn its sandbox on, besides the project folders above the session's cwd.
export type SettingsSources = { configDir: string; managedFile: string }

export const claudeSettingsSources = (): SettingsSources => ({
  configDir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
  managedFile: '/Library/Application Support/ClaudeCode/managed-settings.json',
})

const CLAUDE_MODES: Record<ClaudeMode, true> = { default: true, acceptEdits: true, plan: true, auto: true, dontAsk: true, bypassPermissions: true }
const isClaudeMode = (value: unknown): value is ClaudeMode => typeof value === 'string' && Object.hasOwn(CLAUDE_MODES, value)

// Claude Code names sessions with UUIDs, in capitals when claude --session-id was given them so; the shape check keeps a session
// id from the environment out of other paths.
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isErrno = (error: unknown): error is NodeJS.ErrnoException => error instanceof Error && 'code' in error

const recordPath = (sessionId: string): string => join(stateDir(), 'modes', `${sessionId}.json`)

// mode and cwd are kept as the hook input gave them and judged when read, so a call whose mode is unknown still replaces the
// record of the call before it. claudePid: the Claude process the hook ran for.
export type ModeRecord = { sessionId: string; mode: unknown; cwd: unknown; claudePid: number; recordedAt: string }

// Writes the session's record from a PreToolUse hook's input, replacing the one before it. Mode 600, written whole under a
// name of this process's own, so parallel calls of one session never write the same file.
export const recordMode = (hookInput: string, claudePid: number, now: Date): void => {
  let input: unknown
  try {
    input = JSON.parse(hookInput)
  } catch {
    throw new Error(`hook input is not JSON: ${JSON.stringify(hookInput.slice(0, 200))}`)
  }
  if (!isRecord(input)) throw new Error(`hook input is not a JSON object: ${hookInput.slice(0, 200)}`)
  const sessionId = input.session_id
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error(`hook input session_id ${JSON.stringify(sessionId)} is not a Claude session id`)
  const record: ModeRecord = { sessionId, mode: input.permission_mode ?? null, cwd: input.cwd ?? null, claudePid, recordedAt: now.toISOString() }
  const path = recordPath(sessionId)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const partial = `${path}.${process.pid}.partial`
  writeFileSync(partial, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  chmodSync(partial, 0o600)
  renameSync(partial, path)
}

const parseRecord = (text: string): ModeRecord | null => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { sessionId, mode, cwd, claudePid, recordedAt } = value
  if (typeof sessionId !== 'string' || typeof claudePid !== 'number' || !Number.isInteger(claudePid)) return null
  if (typeof recordedAt !== 'string' || Number.isNaN(Date.parse(recordedAt))) return null
  return { sessionId, mode, cwd, claudePid, recordedAt }
}

// The processes this one runs under, its parent first, each with its start time as ps prints it in the C locale and UTC.
// launchd (pid 1) is left out: every process runs under it.
const processChain = (): { pid: number; start: string }[] => {
  const listing = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  const processes = new Map<number, { ppid: number; start: string }>()
  for (const line of listing.split('\n')) {
    if (line.trim() === '') continue
    const [, pid, ppid, start] = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line) ?? []
    if (pid === undefined || ppid === undefined || start === undefined) throw new Error(`ps printed a line that is not a pid, a parent pid and a start time: ${JSON.stringify(line)}`)
    processes.set(Number(pid), { ppid: Number(ppid), start })
  }
  const chain: { pid: number; start: string }[] = []
  // A process that ended after ps listed its child is not in the listing, which ends the chain there.
  for (let pid = process.ppid; pid > 1 && !chain.some(entry => entry.pid === pid);) {
    const entry = processes.get(pid)
    if (entry === undefined) break
    chain.push({ pid, start: entry.start })
    pid = entry.ppid
  }
  return chain
}

export const ancestorPids = (): number[] => processChain().map(entry => entry.pid)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// ps's lstart in the C locale and UTC, such as "Wed Dec 16 09:20:22 2026" or "Sat Dec  6 09:20:22 2026", to the second. It names
// no zone, so Date.parse would read it as local time.
const parseStart = (pid: number, start: string): Date => {
  const [, month, day, time, year] = start.split(/\s+/)
  const [hours, minutes, seconds] = (time ?? '').split(':').map(Number)
  const monthIndex = MONTHS.indexOf(month ?? '')
  const parts = [Number(year), monthIndex, Number(day), hours, minutes, seconds]
  if (monthIndex < 0 || parts.some(part => part === undefined || !Number.isInteger(part))) {
    throw new Error(`ps printed a start time for process ${pid} that is not one: ${JSON.stringify(start)}`)
  }
  return new Date(Date.UTC(Number(year), monthIndex, Number(day), hours, minutes, seconds))
}

// The processes this one runs under, as ancestorPids lists them, with the second each started in.
export const ancestorProcesses = (): { pid: number; startedAt: Date }[] =>
  processChain().map(({ pid, start }) => ({ pid, startedAt: parseStart(pid, start) }))

// The session's newest record, which the hook of every Bash call of the session replaces, subagents' included, at any age;
// or why there is none.
export type NewestModeRecord = { kind: 'found'; record: ModeRecord } | { kind: 'missing'; reason: string }

export const newestModeRecord = (sessionId: string): NewestModeRecord => {
  if (!SESSION_ID.test(sessionId)) return { kind: 'missing', reason: `session id ${JSON.stringify(sessionId)} is not a Claude session id` }
  const path = recordPath(sessionId)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (isErrno(error) && error.code === 'ENOENT') return { kind: 'missing', reason: `no permission mode is recorded for session ${sessionId}: ${path} does not exist` }
    throw error
  }
  const record = parseRecord(text)
  if (record === null) return { kind: 'missing', reason: `${path} is not a permission mode record: ${text.trim().slice(0, 200)}` }
  if (record.sessionId !== sessionId) return { kind: 'missing', reason: `${path} holds the permission mode of session ${record.sessionId}, not ${sessionId}` }
  return { kind: 'found', record }
}

// The session's mode from its newest record. Trusted when it was written for a Claude process this command runs under, at
// most MODE_RECORD_MAX_AGE_MS before now, and names one of Claude Code's modes and an absolute cwd.
export const readClaudeAccess = (sessionId: string, now: Date, sources: SettingsSources): ClaudeAccess => {
  const newest = newestModeRecord(sessionId)
  if (newest.kind === 'missing') return { kind: 'unknown', reason: newest.reason }
  const { record } = newest
  const age = now.getTime() - Date.parse(record.recordedAt)
  if (age < 0) return { kind: 'unknown', reason: `the permission mode for session ${sessionId} is dated ${record.recordedAt}, after this read at ${now.toISOString()}` }
  if (age > MODE_RECORD_MAX_AGE_MS) {
    return { kind: 'unknown', reason: `the permission mode for session ${sessionId} was recorded ${age} ms ago; a record older than ${MODE_RECORD_MAX_AGE_MS} ms may not describe this tool call` }
  }
  if (!ancestorPids().includes(record.claudePid)) {
    return { kind: 'unknown', reason: `the permission mode for session ${sessionId} was recorded for process ${record.claudePid}, which this command does not run under` }
  }
  if (!isClaudeMode(record.mode)) return { kind: 'unknown', reason: `the recorded permission mode ${JSON.stringify(record.mode)} is not one of Claude Code's modes` }
  if (typeof record.cwd !== 'string' || !isAbsolute(record.cwd)) return { kind: 'unknown', reason: `the recorded cwd ${JSON.stringify(record.cwd)} is not an absolute path` }
  return { kind: 'known', mode: record.mode, networkAllowed: sandboxAllowsNetwork(record.cwd, sources) }
}

// A file that exists but cannot be read or parsed counts as turning the sandbox on: it may.
const turnsSandboxOn = (path: string): boolean => {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return !(isErrno(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
  }
  let settings: unknown
  try {
    settings = JSON.parse(text)
  } catch {
    return true
  }
  return !isRecord(settings) || (isRecord(settings.sandbox) && settings.sandbox.enabled === true)
}

// False when any settings file Claude Code may read for cwd turns its sandbox on, which restricts network: the user's, the
// managed one, and the project and local files of cwd and every folder above it, since the project root may sit above cwd.
export const sandboxAllowsNetwork = (cwd: string, sources: SettingsSources): boolean => {
  const files = [join(sources.configDir, 'settings.json'), sources.managedFile]
  for (let dir = cwd; ; dir = dirname(dir)) {
    files.push(join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json'))
    if (dirname(dir) === dir) break
  }
  return !files.some(turnsSandboxOn)
}
