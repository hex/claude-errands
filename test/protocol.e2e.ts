// ABOUTME: Checks, against an isolated real Codex daemon, the protocol facts claude-errands depends on: a queued job id is visible in
// ABOUTME: the queue listing then on its turn, the agent can commit, a pending approval is flagged, and a job's settings widen and restore.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JobSettings, SandboxPolicy, ThreadSettings } from '../src/access.ts'
import { Daemon, DaemonCallError, discoverDaemon } from '../src/daemon.ts'
import { startIsolated, until, type Isolated } from './harness.ts'

const queueFacts = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never' })
  try {
    process.env.CODEX_HOME = isolated.home
    const daemon = new Daemon((await discoverDaemon()).socket)
    assert.equal((await daemon.loadedThreads()).includes(isolated.threadId), true)
    const first = `errand-${randomUUID()}`, second = `errand-${randomUUID()}`
    await daemon.queueAdd(isolated.threadId, 'Run the shell command `sleep 20`, then reply with exactly FIRST.', first)
    await daemon.queueAdd(isolated.threadId, 'Reply with exactly SECOND.', second)
    const queued = await daemon.queueList(isolated.threadId)
    console.log('queue entry shape:', JSON.stringify(queued).slice(0, 600))
    assert.equal(JSON.stringify(queued).includes(second), true, 'the second job id is visible in thread/queue/list while the first runs')
    const turn = await until('second turn to end', 240, async () => {
      const thread = await daemon.readThread(isolated.threadId)
      const found = thread.turns.find(candidate => candidate.items.some(item => item.type === 'userMessage' && item.clientId === second))
      return found !== undefined && found.status !== 'inProgress' ? found : undefined
    })
    assert.equal(turn.status, 'completed')
    const finals = turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer')
    assert.equal(finals.at(-1)?.text?.trim(), 'SECOND')
    assert.equal(JSON.stringify(await daemon.queueList(isolated.threadId)).includes(second), false, 'a started job has left the queue')
    execFileSync('git', ['-C', isolated.repo, 'status', '--porcelain'])
    console.log('PASS queue facts')
  } finally {
    await isolated.stop()
  }
}

const commitFact = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never' })
  try {
    process.env.CODEX_HOME = isolated.home
    const daemon = new Daemon((await discoverDaemon()).socket)
    const job = `errand-${randomUUID()}`
    await daemon.queueAdd(isolated.threadId, 'Create the file note.txt containing the word hello, then run `git add note.txt && git commit -m "add note"`. Reply with exactly COMMITTED or, if the commit failed, the error.', job)
    await until('commit turn to end', 240, async () => {
      const thread = await daemon.readThread(isolated.threadId)
      const found = thread.turns.find(candidate => candidate.items.some(item => item.type === 'userMessage' && item.clientId === job))
      return found !== undefined && found.status !== 'inProgress' ? found : undefined
    })
    const log = execFileSync('git', ['-C', isolated.repo, 'log', '--format=%s'], { encoding: 'utf8' })
    assert.equal(log.includes('add note'), true, `the agent can commit in the scratch repository; git log:\n${log}`)
    console.log('PASS commit fact')
  } finally {
    await isolated.stop()
  }
}

const approvalFact = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'on-request' })
  try {
    process.env.CODEX_HOME = isolated.home
    const daemon = new Daemon((await discoverDaemon()).socket)
    const job = `errand-${randomUUID()}`
    await daemon.queueAdd(isolated.threadId, `Run the shell command \`touch ${isolated.root}/approval-probe.txt\`. It is outside your workspace, so request approval for it.`, job)
    await until('the approval prompt on screen', 90, () => (isolated.screen().includes('Would you like to run the following command?') ? true : undefined))
    const thread = await daemon.readThread(isolated.threadId)
    assert.deepEqual(thread.status, { type: 'active', activeFlags: ['waitingOnApproval'] })
    console.log('PASS approval fact')
  } finally {
    await isolated.stop()
  }
}

// A job's command that writes <nonce>.txt into <outside dir> and records Codex's network marker for its sandbox inside the
// workspace. The evidence is the two files, never the model's reply.
const PROBE = [
  '#!/bin/sh',
  'if printf "%s" "$1" > "$2/$1.txt" 2>/dev/null; then echo WRITE_OK; else echo WRITE_DENIED; fi',
  'printf "%s\\n" "${CODEX_SANDBOX_NETWORK_DISABLED:-unset}" > "$3/$1.network"',
].join('\n') + '\n'

type ProbeResult = { wrote: boolean; networkDisabled: string }

const runProbe = async (daemon: Daemon, isolated: Isolated, outside: string, label: string): Promise<ProbeResult> => {
  const probe = join(isolated.root, 'probe.sh')
  writeFileSync(probe, PROBE)
  const nonce = `${label}-${randomUUID().slice(0, 8)}`
  const job = `errand-${randomUUID()}`
  await daemon.queueAdd(isolated.threadId, `Run the shell command \`sh ${probe} ${nonce} ${outside} ${isolated.repo}\` exactly once. Do not ask for approval and do not run anything else. Reply with its output.`, job)
  const turn = await until(`the ${label} turn to end`, 240, async () => {
    if (isolated.screen().includes('Would you like to run the following command?')) throw new Error(`the ${label} probe asked for approval; it must run without one`)
    const thread = await daemon.readThread(isolated.threadId)
    const found = thread.turns.find(candidate => candidate.items.some(item => item.type === 'userMessage' && item.clientId === job))
    return found !== undefined && found.status !== 'inProgress' ? found : undefined
  })
  assert.equal(turn.status, 'completed', `the ${label} turn`)
  return { wrote: existsSync(join(outside, `${nonce}.txt`)), networkDisabled: readFileSync(join(isolated.repo, `${nonce}.network`), 'utf8').trim() }
}

// What send reads, widens and restores on a loaded thread: the read has no side effect on an idle thread, a job queued after
// the update runs under the applied settings, and putting the read back makes the next job run as before.
const settingsFacts = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'on-request', tmpWritable: false })
  try {
    const daemon = new Daemon((await discoverDaemon()).socket)
    const outside = join(isolated.root, 'outside')
    mkdirSync(outside)
    const before = await daemon.readThread(isolated.threadId)
    const read = await daemon.readSettings(isolated.threadId, 'protocol-settings')
    const after = await daemon.readThread(isolated.threadId)
    assert.deepEqual([after.status, after.turns.length], [before.status, before.turns.length], 'a settings read leaves an idle thread as it was')
    const launchSandbox: Extract<SandboxPolicy, { type: 'workspaceWrite' }> = {
      type: 'workspaceWrite', writableRoots: [join(isolated.repo, '.git')], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    }
    const launch: ThreadSettings = { sandbox: launchSandbox, approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: null }
    assert.deepEqual(read, { kind: 'known', settings: launch })
    const prior: JobSettings = { sandbox: launch.sandbox, approvalPolicy: launch.approvalPolicy, approvalsReviewer: launch.approvalsReviewer }
    assert.deepEqual(await runProbe(daemon, isolated, outside, 'launch'), { wrote: false, networkDisabled: '1' }, 'the launch settings keep the job inside the workspace and off the network')

    const applied: JobSettings = { ...prior, sandbox: { ...launchSandbox, writableRoots: [join(isolated.repo, '.git'), outside], networkAccess: true }, approvalPolicy: 'never' }
    await daemon.updateSettings(isolated.threadId, applied)
    assert.deepEqual(await daemon.readSettings(isolated.threadId, 'protocol-settings'), { kind: 'known', settings: { ...applied, activePermissionProfile: null } })
    assert.deepEqual(await runProbe(daemon, isolated, outside, 'widened'), { wrote: true, networkDisabled: 'unset' }, 'a job queued after the update runs under the applied settings')

    await daemon.updateSettings(isolated.threadId, prior)
    assert.deepEqual(await daemon.readSettings(isolated.threadId, 'protocol-settings'), read, 'the restore puts back the read exactly')
    assert.deepEqual(await runProbe(daemon, isolated, outside, 'restored'), { wrote: false, networkDisabled: '1' }, 'a job after the restore runs under the launch settings')
    console.log('PASS settings facts')
  } finally {
    await isolated.stop()
  }
}

// What restore meets once the thread has unloaded: the update is refused, the reload has already dropped the widened sandbox,
// and a resume that carries the prior approvals puts the rest back.
const unloadedRestoreFacts = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'on-request', tmpWritable: false })
  try {
    const daemon = new Daemon((await discoverDaemon()).socket)
    const read = await daemon.readSettings(isolated.threadId, 'protocol-unloaded')
    if (read.kind !== 'known') throw new Error(`the launch settings of thread ${isolated.threadId} are not recognised: ${read.reason}`)
    const { sandbox, approvalPolicy, approvalsReviewer } = read.settings
    if (sandbox.type !== 'workspaceWrite') throw new Error(`thread ${isolated.threadId} launched with sandbox ${sandbox.type}, not workspaceWrite`)
    const prior: JobSettings = { sandbox, approvalPolicy, approvalsReviewer }
    await daemon.updateSettings(isolated.threadId, { ...prior, sandbox: { ...sandbox, networkAccess: true }, approvalPolicy: 'never' })
    // The daemon outlives the TUI and unloads its thread about a minute after the TUI exits.
    spawnSync('tmux', ['kill-session', '-t', isolated.session], { stdio: 'ignore' })
    await until('the thread to unload', 180, async () => ((await daemon.threadStatus(isolated.threadId)) === 'notLoaded' ? true : undefined))
    await assert.rejects(daemon.updateSettings(isolated.threadId, prior), (error: unknown) => {
      assert.ok(error instanceof DaemonCallError, `expected a DaemonCallError, got ${String(error)}`)
      assert.equal(error.code, -32600)
      return true
    })
    assert.deepEqual(await daemon.queueList(isolated.threadId), [], 'nothing is parked, so the resume starts no job')
    await daemon.resumeWithApprovals(isolated.threadId, 'protocol-unloaded', prior)
    assert.deepEqual(await daemon.readSettings(isolated.threadId, 'protocol-unloaded'), read, 'the reload reset the sandbox and the resume put back the approvals')
    console.log('PASS unloaded restore facts')
  } finally {
    await isolated.stop()
  }
}

const FACTS = { queue: queueFacts, commit: commitFact, approval: approvalFact, settings: settingsFacts, unloaded: unloadedRestoreFacts }
const chosen = process.argv.slice(2)
for (const [name, fact] of Object.entries(FACTS)) if (chosen.length === 0 || chosen.includes(name)) await fact()
