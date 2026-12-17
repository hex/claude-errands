// ABOUTME: Tests the record of Claude's live permission mode: what the PreToolUse hook writes, when send may trust it,
// ABOUTME: and whether Claude's own sandbox, as its settings files set it, leaves commands free to reach the network.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readClaudeAccess, recordMode, sandboxAllowsNetwork, type SettingsSources } from '../src/mode.ts'

const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'claude-errands-mode-')))
const state = temp()
process.env.XDG_STATE_HOME = state
const modes = join(state, 'claude-errands', 'modes')

const hookInput = (sessionId: string, fields: Record<string, unknown>): string => JSON.stringify({
  session_id: sessionId, transcript_path: '/transcripts/a.jsonl', cwd: temp(), prompt_id: 'prompt-1', permission_mode: 'default', effort: 'high',
  model: 'claude-haiku', context_window: 200000, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'node cli.ts send brief.md' },
  tool_use_id: 'toolu_1', ...fields,
})
// No settings file in any of them, so Claude's sandbox is off.
const noSettings = (): SettingsSources => {
  const dir = temp()
  return { configDir: join(dir, 'config'), managedFile: join(dir, 'managed-settings.json') }
}
// This test runs under its parent the way send runs under the Claude process whose hook recorded the mode.
const claude = process.ppid
const recordedAt = new Date('2026-12-17T10:00:00.000Z')
const after = (ms: number): Date => new Date(recordedAt.getTime() + ms)

test('the mode the hook recorded for this session reads back, with network allowed when no settings file turns the sandbox on', () => {
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) {
    const sessionId = randomUUID()
    recordMode(hookInput(sessionId, { permission_mode: mode }), claude, recordedAt)
    assert.deepEqual(readClaudeAccess(sessionId, after(1500), noSettings()), { kind: 'known', mode, networkAllowed: true })
  }
})
test("a record is trusted for 60 s after the hook wrote it, and not a millisecond longer", () => {
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'bypassPermissions' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(60_000), noSettings()), { kind: 'known', mode: 'bypassPermissions', networkAllowed: true })
  assert.deepEqual(readClaudeAccess(sessionId, after(60_001), noSettings()), {
    kind: 'unknown', reason: `the permission mode for session ${sessionId} was recorded 60001 ms ago; a record older than 60000 ms may not describe this tool call`,
  })
})
test('a record dated after the read is refused', () => {
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'bypassPermissions' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(-1), noSettings()), {
    kind: 'unknown', reason: `the permission mode for session ${sessionId} is dated 2026-12-17T10:00:00.000Z, after this read at 2026-12-17T09:59:59.999Z`,
  })
})
test('a session with no record has no known mode', () => {
  const sessionId = randomUUID()
  assert.deepEqual(readClaudeAccess(sessionId, after(0), noSettings()), {
    kind: 'unknown', reason: `no permission mode is recorded for session ${sessionId}: ${join(modes, `${sessionId}.json`)} does not exist`,
  })
})
test("a recorded mode that is not one of Claude Code's has no known mode", () => {
  const manual = randomUUID()
  recordMode(hookInput(manual, { permission_mode: 'manual' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(manual, after(10), noSettings()), { kind: 'unknown', reason: 'the recorded permission mode "manual" is not one of Claude Code\'s modes' })
  const missing = randomUUID()
  recordMode(hookInput(missing, { permission_mode: undefined }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(missing, after(10), noSettings()), { kind: 'unknown', reason: 'the recorded permission mode null is not one of Claude Code\'s modes' })
})
test('a recorded cwd that is not an absolute path has no known mode', () => {
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'auto', cwd: 'work/repo' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(10), noSettings()), { kind: 'unknown', reason: 'the recorded cwd "work/repo" is not an absolute path' })
})
test('a record made for a process this command does not run under is refused', () => {
  const finished = spawnSync('/usr/bin/true').pid
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'bypassPermissions' }), finished, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(10), noSettings()), {
    kind: 'unknown', reason: `the permission mode for session ${sessionId} was recorded for process ${finished}, which this command does not run under`,
  })
})
test('a record copied from another session is refused', () => {
  const source = randomUUID()
  const target = randomUUID()
  recordMode(hookInput(source, { permission_mode: 'bypassPermissions' }), claude, recordedAt)
  copyFileSync(join(modes, `${source}.json`), join(modes, `${target}.json`))
  assert.deepEqual(readClaudeAccess(target, after(10), noSettings()), {
    kind: 'unknown', reason: `${join(modes, `${target}.json`)} holds the permission mode of session ${source}, not ${target}`,
  })
})
test('a file the hook did not write is refused', () => {
  const sessionId = randomUUID()
  mkdirSync(modes, { recursive: true })
  writeFileSync(join(modes, `${sessionId}.json`), '{"sessionId":5}\n')
  assert.deepEqual(readClaudeAccess(sessionId, after(10), noSettings()), {
    kind: 'unknown', reason: `${join(modes, `${sessionId}.json`)} is not a permission mode record: {"sessionId":5}`,
  })
})
test('a session id in capitals, as claude --session-id takes it, is recorded and read back', () => {
  const sessionId = randomUUID().toUpperCase()
  recordMode(hookInput(sessionId, { permission_mode: 'acceptEdits' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(10), noSettings()), { kind: 'known', mode: 'acceptEdits', networkAllowed: true })
})
test('a session id that is not a Claude session id is refused before any file is read', () => {
  assert.deepEqual(readClaudeAccess('../modes/x', after(0), noSettings()), { kind: 'unknown', reason: 'session id "../modes/x" is not a Claude session id' })
})
test('each tool call replaces the record, which only this user can read, and leaves no partial file behind', () => {
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'bypassPermissions' }), claude, recordedAt)
  recordMode(hookInput(sessionId, { permission_mode: 'default' }), claude, after(5))
  assert.deepEqual(readClaudeAccess(sessionId, after(10), noSettings()), { kind: 'known', mode: 'default', networkAllowed: true })
  assert.equal(statSync(join(modes, `${sessionId}.json`)).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(modes).filter(name => name.startsWith(sessionId)), [`${sessionId}.json`])
})
test('the hook refuses input that names no Claude session', () => {
  assert.throws(() => recordMode('{"session_id":"x"}', claude, recordedAt), { message: 'hook input session_id "x" is not a Claude session id' })
  assert.throws(() => recordMode('not json', claude, recordedAt), { message: 'hook input is not JSON: "not json"' })
})

const settingsIn = (dir: string, name: string, text: string): void => {
  mkdirSync(join(dir, '.claude'), { recursive: true })
  writeFileSync(join(dir, '.claude', name), text)
}
test("Claude's sandbox turned on in the user settings keeps network off", () => {
  const sources = noSettings()
  mkdirSync(sources.configDir, { recursive: true })
  writeFileSync(join(sources.configDir, 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }))
  const sessionId = randomUUID()
  recordMode(hookInput(sessionId, { permission_mode: 'bypassPermissions' }), claude, recordedAt)
  assert.deepEqual(readClaudeAccess(sessionId, after(10), sources), { kind: 'known', mode: 'bypassPermissions', networkAllowed: false })
})
test("Claude's sandbox turned on in the managed settings keeps network off", () => {
  const sources = noSettings()
  writeFileSync(sources.managedFile, JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false } }))
  assert.equal(sandboxAllowsNetwork(temp(), sources), false)
})
test("Claude's sandbox turned on in the project settings of a folder above the cwd keeps network off", () => {
  const project = temp()
  const cwd = join(project, 'src', 'deep')
  mkdirSync(cwd, { recursive: true })
  settingsIn(project, 'settings.json', JSON.stringify({ sandbox: { enabled: true } }))
  assert.equal(sandboxAllowsNetwork(cwd, noSettings()), false)
})
test("Claude's sandbox turned on in the local settings of the cwd keeps network off", () => {
  const cwd = temp()
  settingsIn(cwd, 'settings.local.json', JSON.stringify({ sandbox: { enabled: true } }))
  assert.equal(sandboxAllowsNetwork(cwd, noSettings()), false)
})
test('settings that leave the sandbox off allow network', () => {
  const sources = noSettings()
  mkdirSync(sources.configDir, { recursive: true })
  writeFileSync(join(sources.configDir, 'settings.json'), JSON.stringify({ sandbox: { enabled: false }, model: 'opus' }))
  const cwd = temp()
  settingsIn(cwd, 'settings.json', JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }))
  assert.equal(sandboxAllowsNetwork(cwd, sources), true)
})
test('a settings file that cannot be parsed keeps network off, since it may turn the sandbox on', () => {
  const cwd = temp()
  settingsIn(cwd, 'settings.json', '{ "sandbox": { "enabled": tr')
  assert.equal(sandboxAllowsNetwork(cwd, noSettings()), false)
})

const hook = join(import.meta.dirname, '..', 'src', 'record-mode.ts')
test('the hook entry records the mode for the process that started it and prints nothing', () => {
  const sessionId = randomUUID()
  const ran = spawnSync(process.execPath, [hook], { input: hookInput(sessionId, { permission_mode: 'auto' }), encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: state } })
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, '', ''])
  // The hook's parent is this test, which is not among the processes the test itself runs under.
  assert.deepEqual(readClaudeAccess(sessionId, new Date(), noSettings()), {
    kind: 'unknown', reason: `the permission mode for session ${sessionId} was recorded for process ${process.pid}, which this command does not run under`,
  })
})
test('the hook entry that cannot record exits 1 with the path and the error, which Claude Code reports without blocking the call', () => {
  const notADirectory = join(temp(), 'state-file')
  writeFileSync(notADirectory, '')
  const ran = spawnSync(process.execPath, [hook], { input: hookInput(randomUUID(), {}), encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: notADirectory } })
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [
    1, '', `claude-errands: could not record Claude's permission mode: ENOTDIR: not a directory, mkdir '${notADirectory}/claude-errands/modes'\n`,
  ])
})
