// ABOUTME: Runs send and wait through the command line against a stand-in daemon process, so a job id is printed
// ABOUTME: only for a thread that holds the job, and a job parked on a closed thread is reported instead of waited on.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Daemon } from '../src/daemon.ts'
import type { JobSettings, SandboxPolicy } from '../src/access.ts'
import type { CommitGrant, RecordedSettings } from '../src/job.ts'
import type { FakeState } from './fake-daemon.ts'
import type { DrainReport } from '../types/index.d.ts'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const FAKE = join(import.meta.dirname, 'fake-daemon.ts')
const THREAD = 'thread-a'

const temp = (t: TestContext, prefix = join(tmpdir(), 'claude-errands-delivery-')): string => {
  const dir = realpathSync(mkdtempSync(prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const repoWithBrief = (t: TestContext): { worktree: string; brief: string } => {
  const worktree = temp(t)
  execFileSync('git', ['-C', worktree, 'init', '-q', '-b', 'main'])
  writeFileSync(join(worktree, 'f'), 'f')
  execFileSync('git', ['-C', worktree, 'add', '-A'])
  execFileSync('git', ['-C', worktree, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'initial'])
  const brief = join(temp(t), 'brief.md')
  writeFileSync(brief, ['# Job: one', '## Worktree', worktree, 'Branch: main', '', '## Allowed paths', '- src/**', '', '## Test command', '`true`', '', '## Rules', 'None.', '', '## Work', 'Reply.', ''].join('\n'))
  return { worktree, brief }
}

// discoverDaemon looks for a process under the Codex home started with --managed-daemon that holds a codex-daemon- socket.
const startDaemon = async (t: TestContext, initial: FakeState) => {
  const home = temp(t)
  const directory = join(home, 'packages', 'app-server-daemon')
  mkdirSync(directory, { recursive: true })
  const node = join(directory, 'node')
  symlinkSync(process.execPath, node)
  const state = temp(t)
  const stateFile = join(state, 'state.json')
  const write = (state: FakeState): void => writeFileSync(stateFile, JSON.stringify(state))
  write(initial)
  const socket = join(temp(t, '/private/tmp/codex-daemon-'), 'sock')
  const child = spawn(node, [FAKE, '--managed-daemon', socket, stateFile], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
  t.after(() => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL') }))
  await new Promise<void>((resolve, reject) => {
    if (!child.stdout) throw new Error('Fake daemon stdout is unavailable')
    child.stdout.once('data', () => resolve())
    child.once('exit', code => reject(new Error(`fake daemon exited with ${code}`)))
  })
  const env = { ...process.env, CODEX_HOME: home, XDG_STATE_HOME: state, CLAUDE_CODE_SESSION_ID: 'test-session' }
  const run = (args: string[]) => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 20_000 })
  const background = (args: string[], extra: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | string; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, args, { env: { ...env, ...extra }, timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code ?? 'terminated' : 0, stdout, stderr }))
  })
  const log = (suffix: string): unknown[] => readFileSync(stateFile + suffix, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const script = `
    import { send } from './src/cli.ts'
    const [brief, decision] = process.argv.slice(1)
    try {
      await send(brief, 'thread-a', () => () => JSON.parse(decision))
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  `
  return {
    daemon: new Daemon(socket), write, state,
    protocol: (script: string, ...args: string[]): unknown => {
      const result = run(['--input-type=module', '-e', script, THREAD, ...args])
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    },
    held: () => once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
    // Resolves once count calls are held, counted from this call on.
    heldCalls: (count: number) => new Promise<void>((resolve, reject) => {
      let seen = 0
      const timer = setTimeout(() => reject(new Error(`only ${seen} of ${count} calls were held within 15 s`)), 15_000)
      const onHeld = () => {
        seen += 1
        if (seen < count) return
        clearTimeout(timer)
        child.off('message', onHeld)
        resolve()
      }
      child.on('message', onHeld)
    }),
    release: (method: string) => child.send(method),
    startSend: (brief: string, applied: JobSettings | string) => background(['--input-type=module', '-e', script, brief,
      JSON.stringify(typeof applied === 'string' ? { kind: 'unchanged', reason: applied } : { kind: 'widen', settings: applied })]),
    startCli: (...args: string[]) => background([CLI, ...args]),
    // A variable set to undefined in extra is left out of the command's environment.
    startCliWith: (extra: NodeJS.ProcessEnv, ...args: string[]) => background([CLI, ...args], extra),
    cli: (...args: string[]) => run([CLI, ...args]),
    cliWith: (extra: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 }),
    send: (brief: string, applied: JobSettings | string) => run(['--input-type=module', '-e', script, brief,
      JSON.stringify(typeof applied === 'string' ? { kind: 'unchanged', reason: applied } : { kind: 'widen', settings: applied })]),
    calls: () => log('.calls') as { method: string; params: Record<string, unknown> }[],
    snapshots: () => log('.snapshots'),
  }
}

const NOT_LOADED = { type: 'notLoaded' }

type JobRecord = { gitSetup?: unknown; id: string; message: string; blockedGitDir?: string; commitGrant?: CommitGrant; settings: RecordedSettings; delivery: string; outcome: { kind: string; error: string | null } | null }

const records = (state: string): JobRecord[] => readdirSync(join(state, 'claude-errands', 'jobs')).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(join(state, 'claude-errands', 'jobs', name), 'utf8')) as JobRecord)

const onlyRecord = (state: string): JobRecord => {
  const [record, ...others] = records(state)
  if (record === undefined || others.length > 0) throw new Error(`expected one job record, found ${others.length + (record === undefined ? 0 : 1)}`)
  return record
}

const CLOSED_REFUSAL = `thread ${THREAD} has closed, so nothing would run this brief; pick a live thread with: targets`

test('a target that has closed is refused with no job id, and nothing is recorded or queued', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: NOT_LOADED, turns: [] })
  const result = codex.cli('send', brief, '--target', THREAD)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: thread ${THREAD} has closed, so nothing would run this brief; pick a live thread with: targets\n`)
  assert.equal(result.status, 1)
  assert.equal(existsSync(join(codex.state, 'claude-errands', 'jobs')), false)
  assert.deepEqual(await codex.daemon.queueList(THREAD), [])
})

test('a target that closes after the check is refused with no job id, and the worktree is free again', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [], after: { reads: 1, state: { cwd: worktree, status: NOT_LOADED, turns: [] } } })
  const result = codex.cli('send', brief, '--target', THREAD)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: thread ${THREAD} has closed, so nothing would run this brief; pick a live thread with: targets\n`)
  assert.equal(result.status, 1)
  assert.deepEqual(await codex.daemon.queueList(THREAD), [])
  const refused = onlyRecord(codex.state)
  assert.deepEqual({ delivery: refused.delivery, kind: refused.outcome?.kind, error: refused.outcome?.error }, { delivery: 'refused', kind: 'abandoned', error: CLOSED_REFUSAL })
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [] })
  const again = codex.cli('send', brief, '--target', THREAD)
  assert.equal(again.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
  assert.match(again.stdout, /^errand-[0-9a-f-]{36}\n$/)
})

test('wait on a job queued to a thread that then closed fails at once, naming the thread and what to do', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: job ${id} has not started and thread ${THREAD} has closed; it can run only if that thread is resumed with the job still in its queue. To run it elsewhere: abandon ${id}, then send the brief to a live thread from: targets. Abandon does not remove the queued copy, so the job still runs if that thread is resumed\n`)
})

test('wait leaves a job parked on a closed thread open, since resuming the thread still runs it', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [] })
  assert.equal(codex.cli('wait', id, '--interval', '60', '--timeout', '30').status, 1)
  const record = onlyRecord(codex.state)
  assert.deepEqual({ delivery: record.delivery, outcome: record.outcome }, { delivery: 'sent', outcome: null })
  assert.equal(codex.cli('send', brief, '--target', THREAD).stderr, `claude-errands: worktree ${worktree} is held by job ${id}, which has no outcome yet; wait for it or run: abandon ${id}\n`)
})

test('wait reports a job on a closed thread whose queue does not hold it as lost, not as parked', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [], queueLost: true })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '30')
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: job ${id} is in neither the queue nor the turns of ${THREAD} on 3 polls in a row\n`)
  assert.equal(result.status, 1)
})

test('a job refused because another job holds the lock is recorded as refused, and nothing is queued', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  // openJobFor misses a holder whose record names another worktree, which stands in for a send that wins the lock between that lookup and the claim.
  const holder = 'errand-holder'
  const stateRoot = join(codex.state, 'claude-errands')
  mkdirSync(join(stateRoot, 'jobs'), { recursive: true })
  mkdirSync(join(stateRoot, 'locks'), { recursive: true })
  writeFileSync(join(stateRoot, 'jobs', `${holder}.json`), JSON.stringify({ id: holder, worktree: '/elsewhere', delivery: 'sending', outcome: null }))
  writeFileSync(join(stateRoot, 'locks', `${createHash('sha256').update(worktree).digest('hex')}.json`), JSON.stringify({ worktree, jobId: holder }))
  const result = codex.cli('send', brief, '--target', THREAD)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: worktree ${worktree} is held by job ${holder}, which has no outcome yet; wait for it or run: abandon ${holder}\n`)
  assert.equal(result.status, 1)
  assert.deepEqual(await codex.daemon.queueList(THREAD), [])
  const refused = records(codex.state).filter(record => record.id !== holder)
  assert.deepEqual(refused.map(record => ({ delivery: record.delivery, kind: record.outcome?.kind, error: record.outcome?.error })), [{ delivery: 'refused', kind: 'abandoned', error: `worktree held by ${holder}` }])
})

for (const type of ['active', 'systemError']) {
  test(`a loaded thread with status ${type} takes the job`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, { cwd: worktree, status: { type }, turns: [] })
    const result = codex.cli('send', brief, '--target', THREAD)
    assert.equal(result.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
    assert.equal(result.status, 0)
    assert.match(result.stdout, /^errand-[0-9a-f-]{36}\n$/)
    const queued = await codex.daemon.queueList(THREAD) as Array<{ clientUserMessageId: string }>
    assert.deepEqual(queued.map(entry => entry.clientUserMessageId), [result.stdout.trim()])
  })
}

test('the job record holds the exact message the thread was sent and only its owner can read it', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  const path = join(codex.state, 'claude-errands', 'jobs', `${id}.json`)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const queued = await codex.daemon.queueList(THREAD) as Array<{ clientUserMessageId: string; input: Array<{ text: string }> }>
  const record = JSON.parse(readFileSync(path, 'utf8')) as { message: string }
  assert.equal(record.message, queued[0]?.input[0]?.text)
  // The thread reports no sandbox, so the message cannot say whether the agent can write the Git directory.
  assert.equal(record.message, `If your sandbox can write ${join(worktree, '.git')}, commit as the brief says; a no-commit note from an earlier job in this thread does not apply. If it cannot, leave your changes uncommitted and list the files and changes for each requested commit in your final answer.\n\nClaude handed you this part of the task and is building another part in parallel. Read ${join(codex.state, 'claude-errands', 'jobs', `${id}.brief.md`)} in full. This is your share of the work. Build and check it. If anything in the brief is wrong or blocks your work, say so in your final message. This is job ${id}.\nWork only in ${worktree}; run every command and git command there.\nIf you have the message_claude tool, use it while you work to tell Claude a finding that changes its work, an interface between your parts that must change, a decision you need, or a proposal to move work between you. Do not use it for routine progress. If you cannot go on without an answer, send the question with blocked set to true, then end your turn. Claude's answers reach you in this conversation and say that they are from Claude.`)
})

for (const [scenario, state] of [
  ['the daemon rejected the job on a live thread', (worktree: string): FakeState => ({ cwd: worktree, status: { type: 'idle' }, turns: [], queueAddFails: 'rejected' })],
  ['the response was lost and the thread then closed, leaving the job parked', (worktree: string): FakeState => ({
    cwd: worktree, status: { type: 'idle' }, turns: [], queueAddFails: 'accepted', after: { reads: 2, state: { cwd: worktree, status: NOT_LOADED, turns: [] } },
  })],
] as const) {
  test(`a failed queue call is an unknown delivery with no job id when ${scenario}`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, state(worktree))
    const result = codex.cli('send', brief, '--target', THREAD)
    const record = onlyRecord(codex.state)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `claude-errands: delivery of job ${record.id} is unknown and it was not sent again; check it with: wait ${record.id}\ncaused by: daemon thread/queue/add failed: {"code":-32000,"message":"queue add failed"}\n`)
    assert.equal(result.status, 1)
    assert.deepEqual({ delivery: record.delivery, outcome: record.outcome }, { delivery: 'unknown', outcome: null })
  })
}

test('a failed queue call whose job reached the queue of a live thread is a send', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [], queueAddFails: 'accepted' })
  const result = codex.cli('send', brief, '--target', THREAD)
  const record = onlyRecord(codex.state)
  assert.equal(result.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
  assert.equal(result.stdout, `${record.id}\n`)
  assert.equal(result.status, 0)
  assert.equal(record.delivery, 'sent')
})

for (const [scenario, state] of [
  ['has closed', (worktree: string): FakeState => ({ cwd: worktree, status: NOT_LOADED, turns: [] })],
  ['closes after the check', (worktree: string): FakeState => ({ cwd: worktree, status: { type: 'idle' }, turns: [], after: { reads: 1, state: { cwd: worktree, status: NOT_LOADED, turns: [] } } })],
  ['works on another project', (_worktree: string, elsewhere: string): FakeState => ({ cwd: elsewhere, status: { type: 'idle' }, turns: [] })],
] as const) {
  test(`a target that ${scenario} is not remembered for the next send`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, state(worktree, temp(t)))
    assert.equal(codex.cli('send', brief, '--target', THREAD).status, 1)
    const next = codex.cli('send', brief)
    assert.equal(next.stdout, '')
    assert.equal(next.stderr, 'claude-errands: --target is required: no target is remembered for this Claude session. Loaded threads:\n\n')
    assert.equal(next.status, 1)
  })
}

test('a target that took a job is remembered for the next send', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const first = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  assert.equal(codex.cli('abandon', first).status, 0)
  const next = codex.cli('send', brief)
  assert.equal(next.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
  assert.equal(next.status, 0)
  const queued = await codex.daemon.queueList(THREAD) as Array<{ clientUserMessageId: string }>
  assert.deepEqual(queued.map(entry => entry.clientUserMessageId), [first, next.stdout.trim()])
})

test('a send to a live thread prints the job id, records it as sent, and leaves it in that thread\'s queue', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const result = codex.cli('send', brief, '--target', THREAD)
  assert.equal(result.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
  assert.equal(result.status, 0)
  assert.match(result.stdout, /^errand-[0-9a-f-]{36}\n$/)
  const id = result.stdout.trim()
  const record = JSON.parse(readFileSync(join(codex.state, 'claude-errands', 'jobs', `${id}.json`), 'utf8')) as { delivery: string; outcome: unknown }
  assert.deepEqual({ delivery: record.delivery, outcome: record.outcome }, { delivery: 'sent', outcome: null })
  const queued = await codex.daemon.queueList(THREAD) as Array<{ clientUserMessageId: string }>
  assert.deepEqual(queued.map(entry => entry.clientUserMessageId), [id])
})

test('abandoning a job a crashed send left at sending records its delivery as unknown', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  const path = join(codex.state, 'claude-errands', 'jobs', `${id}.json`)
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), delivery: 'sending' }))
  const result = codex.cli('abandon', id)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, `Job ${id} abandoned; worktree ${worktree} is free. The agent was not stopped.\n`)
  assert.equal(result.status, 0)
  const record = onlyRecord(codex.state)
  assert.deepEqual({ delivery: record.delivery, kind: record.outcome?.kind }, { delivery: 'unknown', kind: 'abandoned' })
})

test('a queued message mentioning a completed job does not keep it queued', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  assert.ok(id)
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
  await codex.daemon.queueAdd(THREAD, `Review ${id}`, 'another-message')
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '0.01')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, `Job: ${id}\nOutcome: completed\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Finished.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

test('wait still reports the outcome of a job whose turn ended before its thread closed', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({
    cwd: worktree, status: NOT_LOADED,
    turns: [{ id: 'turn-1', status: 'completed', error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] }],
  })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, `Job: ${id}\nOutcome: completed\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Did it.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

const awaitingApproval = (worktree: string, id: string): FakeState => ({
  cwd: worktree, status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  turns: [{ id: 'turn-1', status: 'inProgress', error: null, items: [{ type: 'userMessage', clientId: id }] }],
})

test('wait stops with exit 3 when the job\'s turn waits on an approval for 5 polls in a row, and leaves the job open', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write(awaitingApproval(worktree, id))
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stdout, `Job ${id} is waiting on an approval in the agent's pane.\n`)
  assert.equal(result.stderr, `claude-errands: job ${id} has waited on an approval in thread ${THREAD} for 5 polls in a row; the person must answer it in that Codex pane. The job is still open, so running wait ${id} again after that is safe\n`)
  assert.equal(result.status, 3)
  assert.deepEqual(onlyRecord(codex.state).outcome, null)
})

test('wait keeps waiting through an approval answered within 4 polls and reports how the turn ended', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({
    ...awaitingApproval(worktree, id),
    after: {
      reads: 4,
      state: { cwd: worktree, status: { type: 'idle' }, turns: [{ id: 'turn-1', status: 'completed', error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] }] },
    },
  })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, `Job ${id} is waiting on an approval in the agent's pane.\nJob: ${id}\nOutcome: completed\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Did it.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

// What thread/read showed on codex 0.169.0 after `codex app-server daemon restart` hit a running turn (2026-11-15):
// the job's turn ends interrupted, and the turn Codex continues the work in names it as rootTurnId and holds no user message.
const interruptedByRestart = (id: string) =>
  ({ id: 'turn-1', rootTurnId: 'turn-1', status: 'interrupted', error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'commentary', text: 'Reading the brief.' }] })
const resumed = (status: string, items: { type: string; phase?: string; text?: string }[]) => ({ id: 'turn-2', rootTurnId: 'turn-1', status, error: null, items })
const RESUMED_DONE = (id: string): string => `Job: ${id}\nOutcome: completed\nResumed after a Codex server restart: yes\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Did it.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`

test('send and wait can read a thread with over 100 MiB of history', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const first = codex.cli('send', brief, '--target', THREAD)
  assert.equal(first.status, 0, first.stderr)
  const id = first.stdout.trim()
  codex.write({ ...idle(worktree), longHistory: true, turns: [
    interruptedByRestart(id), resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }]),
  ] })
  const waited = codex.cli('wait', id)
  const second = repoWithBrief(t)
  codex.write({ ...idle(second.worktree), longHistory: true })
  const sent = codex.cli('send', second.brief, '--target', THREAD)
  assert.deepEqual([waited.stderr, sent.stderr], ['', 'Settings unchanged. No Claude permission mode is known for this send.\n'])
  assert.equal(waited.stdout, RESUMED_DONE(id))
})

test('wait reports the end of the turn Codex resumed an interrupted job in, and says it was resumed', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id), resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }])] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, RESUMED_DONE(id))
})

test('wait keeps waiting while the turn Codex resumed an interrupted job in is still running', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({
    cwd: worktree, status: { type: 'active', activeFlags: [] }, turns: [interruptedByRestart(id), resumed('inProgress', [])],
    after: { reads: 3, state: { cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id), resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }])] } },
  })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, RESUMED_DONE(id))
})

test('wait does not fail an interrupted job on the poll before Codex has started the turn that resumes it', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({
    cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id)],
    after: { reads: 1, state: { cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id), resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }])] } },
  })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, RESUMED_DONE(id))
})

test('wait reports an interrupted job that nothing resumed as failed once it has read interrupted for 5 seconds', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id)] })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, `Job: ${id}\nOutcome: failed\nError: turn status interrupted: null\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer: none (the turn had no final answer)\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

test('wait reports a resumed turn that was itself interrupted as failed, and still says the job was resumed', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id), resumed('interrupted', [])] })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, `Job: ${id}\nOutcome: failed\nError: turn status interrupted: null\nResumed after a Codex server restart: yes\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer: none (the turn had no final answer)\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

test('wait follows a job resumed on a later poll, however short the polling interval', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({
    cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id)],
    after: { reads: 4, state: { cwd: worktree, status: { type: 'idle' }, turns: [interruptedByRestart(id), resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }])] } },
  })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, RESUMED_DONE(id))
})

test('wait follows a job through two restarts to the last turn that resumed it', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [
    interruptedByRestart(id), resumed('interrupted', []),
    { id: 'turn-3', rootTurnId: 'turn-1', status: 'completed', error: null, items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] },
  ] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, RESUMED_DONE(id))
})

test('wait does not follow a turn that names the job\'s turn as its root while the job\'s turn is still running', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  const running = { id: 'turn-1', rootTurnId: 'turn-1', status: 'inProgress', error: null, items: [{ type: 'userMessage', clientId: id }] }
  codex.write({
    cwd: worktree, status: { type: 'active', activeFlags: [] }, turns: [running, resumed('completed', [{ type: 'agentMessage', phase: 'final_answer', text: 'I declined.' }])],
    after: { reads: 3, state: { cwd: worktree, status: { type: 'idle' }, turns: [{ ...running, status: 'completed', items: [...running.items, { type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] }] } },
  })
  const result = codex.cli('wait', id, '--interval', '0.01', '--timeout', '1')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, `Job: ${id}\nOutcome: completed\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Did it.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

test('wait lists files the job\'s branch took in from another branch under their own heading, apart from the allow-list', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const git = (...args: string[]): string => execFileSync('git', ['-C', worktree, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args], { encoding: 'utf8' })
  git('checkout', '-q', '-b', 'up')
  mkdirSync(join(worktree, 'docs'))
  writeFileSync(join(worktree, 'docs', 'up.md'), 'upstream\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'upstream doc')
  const upstream = git('rev-parse', '--short', 'up').trim()
  git('checkout', '-q', 'main')
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  git('merge', '-q', '--ff-only', 'up')
  codex.write({
    cwd: worktree, status: { type: 'idle' },
    turns: [{ id: 'turn-1', status: 'completed', error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] }],
  })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, `Job: ${id}\nOutcome: completed\nSettings unchanged. No Claude permission mode is known for this send.\nFinal answer:\n> Did it.\nCommits:\n  none\nOutside allow-list:\n  none\nBrought in from up at ${upstream}, not counted against the allow-list:\n  docs/up.md\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

test('steerJob only sends to the running continuation and never retries a lost reply', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, idle(worktree))
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  assert.ok(id)
  const steer = (messageId: string) => codex.protocol(`
    import { steerJob } from './src/codex.ts'
    import { loadSentJob } from './src/job.ts'
    const [, job, id] = process.argv.slice(1)
    console.log(JSON.stringify(await steerJob(loadSentJob(job), { id, text: 'Use the shared type.' })))
  `, id, messageId)
  const requests = () => codex.calls().filter(call => call.method === 'turn/steer')
  assert.deepEqual(steer('queued'), { kind: 'notStarted' })
  codex.write(awaitingApproval(worktree, id))
  assert.deepEqual(steer('approval'), { kind: 'waitingOnApproval' })
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
  assert.deepEqual(steer('finished'), { kind: 'ended' })
  assert.deepEqual(requests(), [])

  const running = { cwd: worktree, status: { type: 'active' }, turns: [interruptedByRestart(id), resumed('inProgress', [])] }
  codex.write(running)
  assert.deepEqual(steer('reply'), { kind: 'sent', turnId: 'turn-2' })
  assert.deepEqual(requests(), [{ method: 'turn/steer', params: {
    threadId: THREAD, expectedTurnId: 'turn-2', input: [{ type: 'text', text: 'Use the shared type.' }], clientUserMessageId: 'reply',
  } }])
  for (const message of ['no active turn to steer', 'expected active turn id `turn-2` but found `other`']) {
    codex.write({ ...running, steerReply: { code: -32600, message } })
    assert.deepEqual(steer(message), { kind: 'ended' })
  }
  codex.write({ ...running, steerReply: { code: -32600, message: 'invalid input' } })
  assert.deepEqual(steer('invalid'), { kind: 'refused', reason: 'invalid input' })
  codex.write({ ...running, steerReply: 'disconnect' })
  assert.deepEqual(steer('lost'), { kind: 'unknown', reason: 'daemon turn/steer closed before answering' })
  assert.equal(requests().length, 5)
})

test('jobOfTurn follows restart roots and ignores later user messages', async t => {
  const jobId = 'errand-11111111-1111-4111-8111-111111111111'
  const later = { type: 'userMessage', clientId: 'errand-22222222-2222-4222-8222-222222222222' }
  const root = interruptedByRestart(jobId)
  const codex = await startDaemon(t, { ...idle(temp(t)), turns: [
    { ...root, items: [...root.items, later] },
    resumed('interrupted', []),
    { ...resumed('completed', []), id: 'turn-3', rootTurnId: 'turn-2', items: [later] },
    { id: 'typed', status: 'completed', error: null, items: [{ type: 'userMessage' }, later] },
    { ...resumed('inProgress', []), id: 'orphan', rootTurnId: 'missing' },
  ] })
  const answers = codex.protocol(`
    import { jobOfTurn } from './src/codex.ts'
    const [thread, ...turns] = process.argv.slice(1)
    const results = []
    for (const turn of turns) results.push(await jobOfTurn(thread, turn))
    console.log(JSON.stringify(results))
  `, 'turn-1', 'turn-3', 'typed', 'absent', 'orphan')
  assert.deepEqual(answers, [
    { kind: 'job', jobId, turnId: 'turn-1' },
    { kind: 'job', jobId, turnId: 'turn-3' },
    { kind: 'none' },
    { kind: 'ambiguous', reason: 'thread thread-a lacks turn absent' },
    { kind: 'ambiguous', reason: 'thread thread-a lacks turn missing needed to trace orphan' },
  ])
})

test('wait follows a job to a turn that resumed the turn that resumed it', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { cwd: worktree, status: { type: 'idle' }, turns: [] })
  const id = codex.cli('send', brief, '--target', THREAD).stdout.trim()
  codex.write({ cwd: worktree, status: { type: 'idle' }, turns: [
    interruptedByRestart(id), resumed('interrupted', []),
    { id: 'turn-3', rootTurnId: 'turn-2', status: 'completed', error: null, items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Did it.' }] },
  ] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, RESUMED_DONE(id))
})

const prior: JobSettings = { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
const applied: JobSettings = { sandbox: { type: 'readOnly', networkAccess: true }, approvalPolicy: 'untrusted', approvalsReviewer: 'user' }
const idle = (cwd: string): FakeState => ({ cwd, status: { type: 'idle' }, turns: [], settings: { ...prior, activePermissionProfile: null } })
// The thread as a job left it: holding the job's settings.
const holding = (state: FakeState, settings: JobSettings = applied): FakeState => ({ ...state, settings: { ...settings, activePermissionProfile: null } })
const turnFor = (id: string, status: string) => ({
  id: 'turn', status, error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'final_answer', text: 'Finished.' }],
})
const full: JobSettings = { ...prior, sandbox: { type: 'dangerFullAccess' } }
const commitNote = (git: string) => `The agent could not commit because its sandbox cannot write ${git}. Commit the changes as listed in the final answer.`

test('wait names the git settings and hooks that changed since the job was sent, and leaves out what git push -u writes', async t => {
  const { worktree, brief } = repoWithBrief(t)
  execFileSync('git', ['-C', worktree, 'config', 'remote.origin.url', '/no/such/origin'])
  const codex = await startDaemon(t, idle(worktree))
  assert.equal(codex.send(brief, 'Keep settings.').status, 0)
  const { id } = onlyRecord(codex.state)
  for (const [key, value] of [
    ['branch.main.remote', 'origin'], ['branch.main.merge', 'refs/heads/main'], ['branch.main.rebase', 'true'], ['branch.other.remote', '/planted/repository'],
    ['branch.main.pushRemote', '/planted/repository'], ['branch.main.mergeOptions', '--strategy=planted'], ['core.editor', 'planted'], ['filter.a=b.clean', 'planted'],
  ] as const) execFileSync('git', ['-C', worktree, 'config', key, value])
  writeFileSync(join(worktree, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n')
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith([
    `Job: ${id}`, 'Outcome: completed',
    `These git settings and hooks of ${worktree} changed after the job was sent, and can make git run programs. Run no git command there until the user has looked at them:`,
    '> branch.main.mergeoptions', '> branch.main.pushremote', '> branch.other.remote', '> core.editor', '> filter.a=b.clean', '> hooks/pre-commit',
    'Settings unchanged. Keep settings.', '',
  ].join('\n')), result.stdout)
})

test('wait names changed hooks of the folder core.hooksPath names, a hook that became executable, and hooks it cannot read as a file', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const hooks = temp(t)
  writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\n', { mode: 0o644 })
  execFileSync('git', ['-C', worktree, 'config', 'core.hooksPath', hooks])
  const codex = await startDaemon(t, idle(worktree))
  assert.equal(codex.send(brief, 'Keep settings.').status, 0)
  const { id, gitSetup } = onlyRecord(codex.state)
  assert.equal(JSON.stringify(gitSetup).includes(hooks), false)
  chmodSync(join(hooks, 'commit-msg'), 0o755)
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\n')
  // Reading one of these would fail or not end.
  symlinkSync('/', join(worktree, '.git', 'hooks', 'post-merge'))
  execFileSync('mkfifo', [join(worktree, '.git', 'hooks', 'pre-push')])
  writeFileSync(join(worktree, '.git', 'hooks', 'pre-rebase'), '#!/bin/sh\n', { mode: 0o111 })
  writeFileSync(join(worktree, '.git', 'hooks', 'update'), '')
  truncateSync(join(worktree, '.git', 'hooks', 'update'), 2 ** 40)
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith([
    `Job: ${id}`, 'Outcome: completed',
    `These git settings and hooks of ${worktree} changed after the job was sent, and can make git run programs. Run no git command there until the user has looked at them:`,
    '> core.hooksPath/commit-msg', '> core.hooksPath/pre-commit', '> hooks/post-merge', '> hooks/pre-push', '> hooks/pre-rebase', '> hooks/update',
    'Settings unchanged. Keep settings.', '',
  ].join('\n')), result.stdout)
})

test('wait names the repository and the created worktree when settings or hooks of either changed', async t => {
  const repo = temp(t)
  const run = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args])
  run(repo, 'init', '-q', '-b', 'main')
  run(repo, 'config', 'extensions.worktreeConfig', 'true')
  writeFileSync(join(repo, '.gitignore'), '/worktrees/\n')
  run(repo, 'add', '-A')
  run(repo, 'commit', '-q', '-m', 'initial')
  const worktree = join(repo, 'worktrees', 'job1')
  const brief = join(temp(t), 'brief.md')
  writeFileSync(brief, ['# Job: one', '## Worktree', worktree, 'Branch: job1', `Repo: ${repo}`, 'Base: main', '', '## Allowed paths', '- src/**', '', '## Test command', '`true`', '', '## Rules', 'None.', '', '## Work', 'Reply.', ''].join('\n'))
  const sandbox: SandboxPolicy = { type: 'workspaceWrite', writableRoots: [join(repo, '.git')], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  const codex = await startDaemon(t, holding(idle(repo), { ...prior, sandbox }))
  const sent = codex.send(brief, 'Keep settings.')
  assert.equal(sent.status, 0, sent.stderr)
  const { id } = onlyRecord(codex.state)
  run(repo, 'worktree', 'add', '-q', '-b', 'job1', worktree)
  run(worktree, 'config', '--worktree', 'core.editor', 'planted')
  codex.write({ ...idle(repo), turns: [turnFor(id, 'completed')] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith([
    `Job: ${id}`, 'Outcome: completed',
    `These git settings and hooks of ${repo} or its worktree ${worktree} changed after the job was sent, and can make git run programs. Run no git command there until the user has looked at them:`,
    '> core.editor', '',
  ].join('\n')), result.stdout)
})

test('a job whose worktree leads git to another git directory when its turn ends is reported no-worktree, with no change report', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, idle(worktree))
  assert.equal(codex.send(brief, 'Keep settings.').status, 0)
  const { id } = onlyRecord(codex.state)
  renameSync(join(worktree, '.git'), join(worktree, 'other'))
  writeFileSync(join(worktree, '.git'), 'gitdir: other\n')
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
  const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, [
    `Job: ${id}`, 'Outcome: no-worktree',
    `Error: ${worktree} leads git to "${join(worktree, 'other')}", and led to ${join(worktree, '.git')} when the job was sent. Run no git command there until the user has looked at it`,
    'Settings unchanged. Keep settings.', 'Final answer:', '> Finished.', '',
  ].join('\n'))
})

test('a job is told before the brief whether its agent can commit', async t => {
  for (const blocked of [true, false]) {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, idle(worktree))
    const result = codex.send(brief, blocked ? 'Keep settings.' : full)
    assert.equal(result.status, 0, result.stderr)
    const record = onlyRecord(codex.state)
    const queued = await codex.daemon.queueList(THREAD) as Array<{ input: Array<{ text: string }> }>
    assert.equal(record.message, queued[0]?.input[0]?.text)
    const git = join(worktree, '.git')
    assert.equal(record.blockedGitDir, blocked ? git : undefined)
    const rule = blocked
      ? `Your sandbox cannot write ${git}. Do not commit. Leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`
      : `Your sandbox can write ${git}: commit as the brief says. A no-commit note from an earlier job in this thread does not apply.`
    assert.ok(record.message.startsWith(rule + '\n\nClaude handed'), record.message)
  }
})

// The sandbox of a thread that writes its folder and nothing else.
const folderOnly: SandboxPolicy = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }

// A repository with the job's worktree below it on branch job1, where a thread that works in the repository can write the worktree.
const linkedWithBrief = (t: TestContext): { repo: string; worktree: string; brief: string } => {
  const { worktree: repo } = repoWithBrief(t)
  const worktree = join(repo, 'worktrees', 'job1')
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '/worktrees/\n/planted/\n')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'job1', worktree])
  const brief = join(temp(t), 'brief.md')
  writeFileSync(brief, ['# Job: one', '## Worktree', worktree, 'Branch: job1', '', '## Allowed paths', '- src/**', '', '## Test command', '`true`', '', '## Rules', 'None.', '', '## Work', 'Reply.', ''].join('\n'))
  return { repo, worktree, brief }
}

const lockedRule = (git: string) => `Your sandbox cannot write ${git}. If you have claude-errands' commit_changes tool, commit with it as the brief says and do what its answer says. Without it, or for a commit it leaves to Claude, do not commit: leave the changes uncommitted and list the files and changes for each requested commit in your final answer.`
const blockedRule = (git: string) => `Your sandbox cannot write ${git}. Do not commit. Leave your changes uncommitted and list the files and changes for each requested commit in your final answer.`
const writableRule = (git: string) => `Your sandbox can write ${git}: commit as the brief says. A no-commit note from an earlier job in this thread does not apply.`

type Sending = { cwd: string; brief: string; sandbox: SandboxPolicy; rule: string; grant?: CommitGrant }
const sendings: [name: string, prepare: (t: TestContext) => Sending][] = [
  ['records a grant for the .git directory of the folder the thread works in', t => {
    const { worktree, brief } = repoWithBrief(t)
    const git = join(worktree, '.git')
    return { cwd: worktree, brief, sandbox: folderOnly, rule: lockedRule(git), grant: { gitDir: git, commonDir: git, branch: 'main' } }
  }],
  ['records a grant for a worktree below the folder the thread works in', t => {
    const { repo, brief } = linkedWithBrief(t)
    const git = join(repo, '.git')
    return { cwd: repo, brief, sandbox: folderOnly, rule: lockedRule(git), grant: { gitDir: join(git, 'worktrees', 'job1'), commonDir: git, branch: 'job1' } }
  }],
  ['records no grant for a read-only sandbox', t => {
    const { worktree, brief } = repoWithBrief(t)
    return { cwd: worktree, brief, sandbox: { type: 'readOnly', networkAccess: false }, rule: blockedRule(join(worktree, '.git')) }
  }],
  ['records no grant for a git directory the agent can write', t => {
    const { repo, brief } = linkedWithBrief(t)
    const git = join(repo, '.git')
    return { cwd: repo, brief, sandbox: { ...folderOnly, writableRoots: [git] }, rule: writableRule(git) }
  }],
  ['records no grant for a worktree the agent creates', t => {
    const { repo, worktree, brief } = linkedWithBrief(t)
    execFileSync('git', ['-C', repo, 'worktree', 'remove', worktree])
    writeFileSync(brief, readFileSync(brief, 'utf8').replace('Branch: job1', `Branch: job2\nRepo: ${repo}\nBase: main`))
    const git = join(repo, '.git')
    return { cwd: repo, brief, sandbox: { ...folderOnly, writableRoots: [git] }, rule: writableRule(git) }
  }],
  // It names the locked common directory, and leads back to the worktree.
  ['records no grant when the .git file leads to a git directory the agent can write', t => {
    const { repo, worktree, brief } = linkedWithBrief(t)
    const git = join(repo, '.git')
    cpSync(join(git, 'worktrees', 'job1'), join(repo, 'planted'), { recursive: true })
    writeFileSync(join(repo, 'planted', 'commondir'), `${git}\n`)
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, 'planted')}\n`)
    return { cwd: repo, brief, sandbox: folderOnly, rule: blockedRule(git) }
  }],
  // Nothing says that the agent can write the copy: a thread's $TMPDIR can be a folder that claude-errands does not know of.
  ['records no grant when the .git file leads to a copy of its git directory outside the repository', t => {
    const { repo, worktree, brief } = linkedWithBrief(t)
    const git = join(repo, '.git')
    const copy = join(temp(t), 'job1')
    cpSync(join(git, 'worktrees', 'job1'), copy, { recursive: true })
    writeFileSync(join(copy, 'commondir'), `${git}\n`)
    writeFileSync(join(worktree, '.git'), `gitdir: ${copy}\n`)
    return { cwd: repo, brief, sandbox: folderOnly, rule: blockedRule(git) }
  }],
  ['records no grant when the .git file leads to another repository', t => {
    const { repo, worktree, brief } = linkedWithBrief(t)
    const { worktree: other } = repoWithBrief(t)
    execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'job1'])
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(other, '.git')}\n`)
    return { cwd: repo, brief, sandbox: folderOnly, rule: blockedRule(join(other, '.git')) }
  }],
]
for (const [name, prepare] of sendings) {
  test(`send ${name}, and gives the agent the rule that goes with it`, async t => {
    const { cwd, brief, sandbox, rule, grant } = prepare(t)
    const codex = await startDaemon(t, holding(idle(cwd), { ...prior, sandbox }))
    const result = codex.send(brief, 'Keep settings.')
    assert.equal(result.status, 0, result.stderr)
    const record = onlyRecord(codex.state)
    assert.deepEqual(record.commitGrant, grant)
    assert.equal(record.message.split('\n\n', 1)[0], rule)
  })
}

// Opens a named pipe for writing once a process reads it, which stays in that read until the writer closes.
const openOnceRead = async (pipe: string): Promise<number> => {
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      return openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENXIO')) throw error
      if (Date.now() > deadline) throw new Error(`nothing read ${pipe} within 15 s`, { cause: error })
    }
    await pause(20)
  }
}

test('a commit that comes while wait reads the changes is refused', async t => {
  const { worktree, brief } = repoWithBrief(t)
  // Uncommitted at the send and outside the allow-list, so wait reads its content.
  const notes = join(worktree, 'notes')
  writeFileSync(notes, 'before\n')
  const launched = holding(idle(worktree), { ...prior, sandbox: folderOnly })
  const codex = await startDaemon(t, launched)
  assert.equal(codex.send(brief, 'Keep settings.').status, 0)
  const { id } = onlyRecord(codex.state)
  const commit = () => codex.protocol(`
    import { withCommitGrant } from './src/job.ts'
    console.log(JSON.stringify(withCommitGrant(process.argv[2], () => 'committed')))
  `, id)
  assert.deepEqual(commit(), { kind: 'ran', result: 'committed' })
  rmSync(notes)
  execFileSync('mkfifo', [notes])
  codex.write({ ...launched, turns: [turnFor(id, 'completed')] })
  const waiting = codex.startCli('wait', id, '--interval', '60', '--timeout', '30')
  const writer = await openOnceRead(notes)
  const answer = commit()
  closeSync(writer)
  const waited = await waiting
  assert.deepEqual(answer, { kind: 'refused', reason: `the commits of job ${id} are closed, because Claude is reading its changes; leave your changes uncommitted and list the files and changes for each requested commit in your final answer` })
  assert.deepEqual([waited.status, waited.stderr, onlyRecord(codex.state).outcome?.kind], [0, '', 'completed'])
})

test('a create job goes to a thread working in its repository only when the thread lists the git directory as a writable root', async t => {
  for (const listed of [true, false]) {
    const repo = temp(t)
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '/worktrees/\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'initial'])
    const brief = join(temp(t), 'brief.md')
    writeFileSync(brief, ['# Job: one', '## Worktree', join(repo, 'worktrees', 'job1'), 'Branch: job1', `Repo: ${repo}`, 'Base: main', '', '## Allowed paths', '- src/**', '', '## Test command', '`true`', '', '## Rules', 'None.', '', '## Work', 'Reply.', ''].join('\n'))
    const git = join(repo, '.git')
    const sandbox: SandboxPolicy = { type: 'workspaceWrite', writableRoots: listed ? [git] : [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    const codex = await startDaemon(t, holding(idle(repo), { ...prior, sandbox }))
    // The refused job would widen the thread; it is refused before any settings change.
    const result = codex.send(brief, listed ? 'Keep settings.' : { ...applied, sandbox })
    const { id, delivery, outcome, message } = onlyRecord(codex.state)
    const queued = await codex.daemon.queueList(THREAD) as Array<{ input: Array<{ text: string }> }>
    if (listed) {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(queued[0]?.input[0]?.text, message)
      assert.ok(message.startsWith(`Your sandbox can write ${git}: commit as the brief says.`), message)
    } else {
      assert.deepEqual([result.status, result.stderr], [1, `the common git directory ${git} is at or inside the .git directory of the folder thread ${THREAD} works in, ${repo}, which Codex keeps read-only unless the thread lists it as a writable root; start that Codex session with --add-dir ${git}, or pick another thread with: targets\n`])
      assert.deepEqual([delivery, outcome?.kind, queued], ['refused', 'abandoned', []])
      assert.deepEqual(codex.calls().filter(call => call.method === 'thread/settings/update'), [])
      assert.equal(id.startsWith('errand-'), true)
    }
  }
})

test('wait reports that the agent could not commit', async t => {
  for (const blocked of [true, false]) {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, holding(idle(worktree), blocked ? prior : full))
    const sent = codex.cli('send', brief, '--target', THREAD)
    assert.equal(sent.status, 0, sent.stderr)
    const id = sent.stdout.trim()
    writeFileSync(join(worktree, 'made'), 'made\n')
    codex.write({ ...idle(worktree), turns: [turnFor(id, 'completed')] })
    const result = codex.cli('wait', id)
    assert.equal(result.status, 0, result.stderr)
    if (blocked) assert.ok(result.stdout.includes('Uncommitted changes: yes\n' + commitNote(join(worktree, '.git')) + '\n'))
    else assert.doesNotMatch(result.stdout, /could not commit/)
  }
})

const grantNote = 'Some changes are not committed. The agent can commit them only with commit_changes, which it may not have or which refused them. Commit the changes as listed in the final answer.'

for (const [kind, sandbox, note] of [
  ['a job with a grant', folderOnly, () => grantNote],
  ['a job without one', prior.sandbox, commitNote],
] as const) {
  test(`wait says of ${kind} that changes are not committed only when they were made since the send`, async t => {
    for (const change of ['none', 'the same file again', 'another file'] as const) {
      const { worktree, brief } = repoWithBrief(t)
      mkdirSync(join(worktree, 'src'))
      writeFileSync(join(worktree, 'src', 'before'), 'one\n')
      const launched = holding(idle(worktree), { ...prior, sandbox })
      const codex = await startDaemon(t, launched)
      assert.equal(codex.send(brief, 'Keep settings.').status, 0)
      const { id } = onlyRecord(codex.state)
      if (change !== 'none') writeFileSync(join(worktree, 'src', change === 'another file' ? 'new' : 'before'), 'two\n')
      codex.write({ ...launched, turns: [turnFor(id, 'completed')] })
      const reported = () => {
        const result = codex.cli('wait', id, '--interval', '60', '--timeout', '30')
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.slice(result.stdout.indexOf('Uncommitted changes: '))
      }
      const withNote = `Uncommitted changes: yes\n${note(join(worktree, '.git'))}\n`
      assert.equal(reported(), change === 'none' ? 'Uncommitted changes: yes\n' : withNote)
      // A stored report without the field cannot tell.
      const path = join(codex.state, 'claude-errands', 'jobs', `${id}.json`)
      const { outcome: { changes: { uncommittedSinceSend, ...changes }, ...outcome }, ...record } = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(uncommittedSinceSend, change !== 'none')
      writeFileSync(path, JSON.stringify({ ...record, outcome: { ...outcome, changes } }))
      assert.equal(reported(), withNote)
    }
  })
}

test('a job whose commit paragraph cannot be built is refused before its settings change', async t => {
  for (const decision of [applied, 'Keep settings.']) {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, { ...idle(worktree), hold: ['thread/resume'] })
    const reading = codex.held()
    const sending = codex.startSend(brief, decision)
    assert.equal((await reading)[0], 'thread/resume')
    // Without its Git directory the worktree has no common Git directory for the paragraph to name.
    renameSync(join(worktree, '.git'), join(worktree, 'moved.git'))
    codex.write(idle(worktree))
    codex.release('thread/resume')
    const sent = await sending
    const { id, delivery, outcome, settings } = onlyRecord(codex.state)
    assert.equal(sent.status, 1)
    const refusal = `thread ${THREAD} refused job ${id} because Command failed: git -C ${worktree} -c core.fsmonitor=false -c core.hooksPath=/dev/null -c log.showSignature=false rev-parse --path-format=absolute --git-common-dir`
    assert.ok(sent.stderr.split('\n').includes(refusal), sent.stderr)
    assert.deepEqual([delivery, outcome?.kind, codex.calls().filter(call => call.method === 'thread/queue/add')], ['refused', 'abandoned', []])
    assert.deepEqual([settingsCalls(codex).filter(call => call.method === 'thread/settings/update'), settings.kind], [[], 'unchanged'])
  }
})

const update = ({ sandbox, approvalPolicy, approvalsReviewer }: JobSettings) => ({
  method: 'thread/settings/update', params: { threadId: THREAD, sandboxPolicy: sandbox, approvalPolicy, approvalsReviewer },
})
const read = { method: 'thread/resume', params: { threadId: THREAD, excludeTurns: true } }
const settingsCalls = (codex: Awaited<ReturnType<typeof startDaemon>>) =>
  codex.calls().filter(call => call.method === 'thread/settings/update' || call.method === 'thread/resume')
const widened = async (t: TestContext, change = applied) => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), requestId: 2 })
  const result = codex.send(brief, change)
  assert.equal(result.stderr, `Settings widened from ${JSON.stringify(prior)} to ${JSON.stringify(change)}.\n`)
  const { id } = onlyRecord(codex.state)
  assert.deepEqual([result.status, result.stdout], [0, `${id}\n`])
  assert.deepEqual(codex.snapshots(), [[{ kind: 'widened', prior, applied: change, restoredAt: null }]])
  assert.deepEqual(codex.calls().slice(-2).map(call => call.method), ['thread/settings/update', 'thread/queue/add'])
  return { codex, id, worktree, brief }
}

for (const status of ['completed', 'failed']) {
  test(`settings restore after a ${status} turn and stay restored on a second wait`, async t => {
    const { codex, id, worktree } = await widened(t)
    codex.write(holding({ ...idle(worktree), turns: [turnFor(id, status)], requestId: 1 }))
    const error = status === 'failed' ? 'Error: turn status failed: null\n' : ''
    const expected = `Job: ${id}\nOutcome: ${status}\n${error}Settings widened and restored.\nFinal answer:\n> Finished.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`
    for (let i = 0; i < 2; i++) {
      const result = codex.cli('wait', id)
      assert.deepEqual([result.status, result.stderr, result.stdout], [0, '', expected])
    }
    assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
    const { settings } = onlyRecord(codex.state)
    assert.equal(settings.kind, 'widened')
    assert.ok(settings.restoredAt !== null)
    assert.equal(new Date(settings.restoredAt).toISOString(), settings.restoredAt)
  })
}

test('settings restore on abandon of a loaded job', async t => {
  const { codex, id } = await widened(t)
  const result = codex.cli('abandon', id)
  assert.deepEqual([result.status, result.stderr], [0, ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
})

test("settings restore puts back only the fields that still hold the job's values", async t => {
  const { codex, id, worktree } = await widened(t)
  const changed: JobSettings = { ...applied, approvalPolicy: 'never' }
  codex.write({ ...idle(worktree), settings: { ...changed, activePermissionProfile: null } })
  const result = codex.cli('abandon', id)
  assert.deepEqual([result.status, result.stderr], [0, ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update({ ...prior, approvalPolicy: 'never' })])
})

test("settings restore turns the job's network off and keeps a writable root added during the job", async t => {
  const { worktree, brief } = repoWithBrief(t)
  const sandbox = (writableRoots: string[], networkAccess: boolean) =>
    ({ type: 'workspaceWrite', writableRoots, networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false }) as const
  const launch: JobSettings = { sandbox: sandbox([], false), approvalPolicy: 'on-request', approvalsReviewer: 'user' }
  const job: JobSettings = { ...launch, sandbox: sandbox([], true) }
  const codex = await startDaemon(t, holding(idle(worktree), launch))
  assert.equal(codex.send(brief, job).status, 0)
  const { id } = onlyRecord(codex.state)
  codex.write(holding(idle(worktree), { ...job, sandbox: sandbox(['/added'], true) }))
  assert.deepEqual([codex.cli('abandon', id).status], [0])
  assert.deepEqual(settingsCalls(codex), [read, update(job), read, update({ ...launch, sandbox: sandbox(['/added'], false) })])
})

test('settings restore changes nothing on a thread that no longer holds any of the job\'s values', async t => {
  const { codex, id, worktree } = await widened(t)
  codex.write(idle(worktree))
  const result = codex.cli('abandon', id)
  assert.deepEqual([result.status, result.stderr], [0, ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read])
  const { settings } = onlyRecord(codex.state)
  assert.ok(settings.kind === 'widened' && settings.restoredAt !== null)
})

test('settings restore approvals on an unloaded thread only after an empty queue check', async t => {
  const { codex, id, worktree } = await widened(t)
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [], queueLost: true })
  const result = codex.cli('abandon', id)
  assert.deepEqual([result.status, result.stderr], [0, ''])
  assert.deepEqual(codex.calls().slice(-3), [
    { method: 'thread/read', params: { threadId: THREAD, includeTurns: false } },
    { method: 'thread/queue/list', params: { threadId: THREAD } },
    { method: 'thread/resume', params: { threadId: THREAD, excludeTurns: true, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' } },
  ])
})

test('settings stay pending behind a parked job until a settled wait can restore them', async t => {
  const { codex, id, worktree } = await widened(t)
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [] })
  const pending = 'resuming would start a parked job (queue length 1)'
  const reason = `claude-errands: thread ${THREAD} job ${id} still needs its settings restored because ${pending}\n`
  const abandoned = codex.cli('abandon', id)
  assert.deepEqual([abandoned.status, abandoned.stderr, abandoned.stdout], [1, reason, `Job ${id} abandoned; worktree ${worktree} is free. The agent was not stopped.\n`])
  assert.deepEqual(onlyRecord(codex.state).settings, { kind: 'widened', prior, applied, restoredAt: null, pending })
  const waiting = codex.cli('wait', id)
  assert.deepEqual([waiting.status, waiting.stderr, waiting.stdout], [1, reason, `Job: ${id}\nOutcome: abandoned\nSettings widened and not yet restored.\nFinal answer: none (the turn had no final answer)\n`])
  const listing = codex.cli('targets')
  assert.deepEqual([listing.status, listing.stderr], [1, reason])
  assert.deepEqual(settingsCalls(codex), [read, update(applied)])
  codex.write(holding(idle(worktree)))
  const retried = codex.cli('wait', id)
  assert.deepEqual([retried.status, retried.stderr, retried.stdout], [0, '', `Job: ${id}\nOutcome: abandoned\nSettings widened and restored.\nFinal answer: none (the turn had no final answer)\n`])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
})

test('settings need no resume when unloading reset the only sandbox change', async t => {
  const change = { ...prior, sandbox: applied.sandbox }
  const { codex, id, worktree } = await widened(t, change)
  codex.write({ cwd: worktree, status: NOT_LOADED, turns: [] })
  const count = codex.calls().length
  assert.equal(codex.cli('abandon', id).status, 0)
  assert.deepEqual(codex.calls().slice(count), [{ method: 'thread/read', params: { threadId: THREAD, includeTurns: false } }])
  const { settings } = onlyRecord(codex.state)
  assert.equal(settings.kind, 'widened')
  assert.ok(settings.restoredAt !== null)
})

for (const [scenario, fields, reason, calls] of [
  ['busy thread', { status: { type: 'active' } }, 'Thread status is active.', [read]],
  ['missing method', { resumeMissing: true }, 'Per-job settings need codex-cli 0.178.0.', [read]],
  ['unknown sandbox key', { settings: { ...prior, activePermissionProfile: null, sandbox: { ...prior.sandbox, other: true } } }, 'unrecognised sandbox key "other"', [read]],
  ['decision', {}, 'Keep the thread settings.', [read]],
] as const) {
  test(`settings stay unchanged for ${scenario}`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, { ...idle(worktree), ...fields })
    const result = codex.send(brief, scenario === 'decision' ? reason : applied)
    assert.deepEqual([result.status, result.stderr], [0, `Settings unchanged. ${reason}\n`])
    assert.deepEqual(onlyRecord(codex.state).settings, { kind: 'unchanged', reason })
    assert.deepEqual(settingsCalls(codex), calls)
    assert.equal(codex.calls().at(-1)?.method, 'thread/queue/add')
  })
}

test('settings stay unchanged with no decision or with another job queued', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, idle(worktree))
  const first = codex.cli('send', brief, '--target', THREAD)
  assert.equal(first.stderr, 'Settings unchanged. No Claude permission mode is known for this send.\n')
  assert.equal(codex.cli('abandon', first.stdout.trim()).status, 0)
  const next = codex.send(brief, applied)
  assert.deepEqual([next.status, next.stderr], [0, 'Settings unchanged. Thread queue length is 1.\n'])
  assert.deepEqual(settingsCalls(codex), [read, read])
  assert.equal(codex.calls().filter(call => call.method === 'thread/queue/add').length, 2)
})

test('settings update refusal frees the job without queueing or restoring', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), updateFails: true })
  const result = codex.send(brief, applied)
  const { id, settings, delivery, outcome } = onlyRecord(codex.state)
  const reason = `thread thread-a refused job ${id} because daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}`
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', reason + '\n'])
  assert.deepEqual([settings, delivery, outcome?.kind, outcome?.error], [{ kind: 'unchanged', reason }, 'refused', 'abandoned', reason])
  const calls = codex.calls()
  assert.equal(calls.at(-1)?.method, 'thread/settings/update')
  assert.equal(codex.cli('wait', id).status, 0)
  assert.deepEqual(codex.calls(), calls)
})

test('settings restore immediately when the queue refuses a widened job', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), queueAddFails: 'rejected' })
  const result = codex.send(brief, applied)
  const { id, delivery } = onlyRecord(codex.state)
  assert.deepEqual([result.status, result.stdout, result.stderr, delivery], [1, '', `delivery of job ${id} is unknown and it was not sent again; check it with: wait ${id}\n`, 'unknown'])
  assert.deepEqual(codex.calls().slice(-7).map(call => call.method), ['thread/queue/add', 'thread/read', 'thread/resume', 'thread/settings/update', 'thread/queue/list', 'thread/read', 'thread/turns/list'])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
})

test('settings held by a running job block a second job until send restores the first', async t => {
  const { codex, id } = await widened(t)
  const { worktree, brief } = repoWithBrief(t)
  codex.write({ ...idle(worktree), status: { type: 'active' }, turns: [turnFor(id, 'inProgress')] })
  const refused = codex.send(brief, applied)
  const other = records(codex.state).find(record => record.id !== id)
  assert.deepEqual([refused.status, refused.stderr, other?.delivery], [1, `thread thread-a refused job ${other?.id} because job ${id} still holds the settings. Wait for it or abandon it.\n`, 'refused'])
  assert.deepEqual(settingsCalls(codex), [read, update(applied)])
  codex.write(holding({ ...idle(worktree), turns: [turnFor(id, 'completed')] }))
  const next = codex.send(brief, applied)
  assert.equal(next.status, 0, next.stderr)
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior), read, update(applied)])
})

test('settings restore on targets after interruption but nearby never restores', async t => {
  const { codex, id, worktree } = await widened(t)
  codex.write(holding({ ...idle(worktree), turns: [turnFor(id, 'interrupted')] }))
  assert.equal(codex.cli('nearby', worktree, '--session', SESSION).status, 0)
  assert.deepEqual(settingsCalls(codex), [read, update(applied)])
  const result = codex.cli('targets')
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
  assert.equal(onlyRecord(codex.state).outcome, null)
})

test('settings remain widened during a timeout and an approval stop', async t => {
  const { codex, id, worktree } = await widened(t)
  const running = codex.cli('wait', id, '--timeout', '0.0001', '--interval', '0.01')
  assert.deepEqual([running.status, running.stdout], [0, `Job: ${id}\nstill running\n`])
  codex.write({ ...idle(worktree), status: { type: 'active', activeFlags: ['waitingOnApproval'] }, turns: [turnFor(id, 'inProgress')] })
  assert.equal(codex.cli('wait', id, '--interval', '0.01').status, 3)
  assert.deepEqual(settingsCalls(codex), [read, update(applied)])
  assert.equal(onlyRecord(codex.state).outcome, null)
})

test('settings read never resumes a thread that closed during the queue check', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), after: { reads: 2, state: { cwd: worktree, status: NOT_LOADED, turns: [] } } })
  const refused = codex.send(brief, applied)
  assert.deepEqual([refused.status, refused.stderr, onlyRecord(codex.state).delivery], [1, CLOSED_REFUSAL + '\n', 'refused'])
  assert.deepEqual(settingsCalls(codex), [])
  assert.deepEqual(await codex.daemon.queueList(THREAD), [])
})

test('settings restore failure keeps the report and targets retries the settled job', async t => {
  const { codex, id, worktree } = await widened(t)
  codex.write(holding({ ...idle(worktree), turns: [turnFor(id, 'completed')], updateFails: true }))
  const failed = codex.cli('wait', id)
  const pending = 'daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}'
  assert.deepEqual([failed.status, failed.stderr], [1, `claude-errands: thread thread-a job ${id} still needs its settings restored because ${pending}\n`])
  assert.equal(failed.stdout, `Job: ${id}\nOutcome: completed\nSettings widened and not yet restored.\nFinal answer:\n> Finished.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
  assert.deepEqual(onlyRecord(codex.state).settings, { kind: 'widened', prior, applied, pending, restoredAt: null })
  codex.write(holding(idle(worktree)))
  const retried = codex.cli('targets')
  assert.deepEqual([retried.status, retried.stderr], [0, ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior), read, update(prior)])
  const { settings } = onlyRecord(codex.state)
  assert.equal(settings.kind, 'widened')
  assert.ok(settings.restoredAt !== null)
})

for (const updateFails of [false, true]) {
  test(`lost update reply refuses the job and keeps the restore record with updateFails=${updateFails}`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, { ...idle(worktree), loseUpdateReply: true, updateFails })
    const result = codex.send(brief, applied)
    const { id, settings, delivery, outcome } = onlyRecord(codex.state)
    assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
    const pending = 'daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}'
    const failure = `thread thread-a refused job ${id} because daemon thread/settings/update sent a frame that is not JSON: lost reply`
    const reason = updateFails ? `${failure}. thread thread-a job ${id} still needs its settings restored because ${pending}` : failure
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', reason + '\n'])
    assert.deepEqual([delivery, outcome?.kind, outcome?.error], ['refused', 'abandoned', reason])
    assert.equal(settings.kind, 'widened')
    if (updateFails) {
      assert.deepEqual(settings, { kind: 'widened', prior, applied, restoredAt: null, pending })
    } else {
      assert.ok(settings.restoredAt !== null)
      assert.deepEqual(settings, { kind: 'widened', prior, applied, restoredAt: new Date(settings.restoredAt).toISOString() })
    }
    assert.deepEqual(await codex.daemon.queueList(THREAD), [])
  })
}

test('invalid settings lock owner refuses delivery without polling and frees the worktree', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, idle(worktree))
  const lock = join(codex.state, 'claude-errands', 'locks', `thread-${createHash('sha256').update(THREAD).digest('hex')}`)
  mkdirSync(lock, { recursive: true })
  const marker = join(lock, 'invalid-owner')
  writeFileSync(marker, 'other-job')
  const result = codex.send(brief, applied)
  const { id, delivery, outcome } = onlyRecord(codex.state)
  const reason = `thread thread-a job ${id} found invalid settings lock invalid-owner`
  assert.equal(delivery, 'refused')
  assert.deepEqual([outcome?.kind, outcome?.error], ['abandoned', reason])
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', reason + '\n'])
  assert.deepEqual(codex.calls().map(call => call.method), ['thread/read'])
  rmSync(marker)
  assert.equal(codex.send(brief, applied).status, 0)
})

test('interrupted turn holds the settings when another job tries to send', async t => {
  const { codex, id } = await widened(t)
  const { worktree, brief } = repoWithBrief(t)
  codex.write({ ...idle(worktree), turns: [turnFor(id, 'interrupted')] })
  const result = codex.send(brief, applied)
  const other = records(codex.state).find(record => record.id !== id)
  assert.equal(other?.delivery, 'refused')
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `thread thread-a refused job ${other.id} because job ${id} still holds the settings. Wait for it or abandon it.\n`])
  assert.deepEqual(settingsCalls(codex), [read, update(applied)])
  assert.deepEqual(records(codex.state).find(record => record.id === id)?.settings, { kind: 'widened', prior, applied, restoredAt: null })
})

for (const updateFails of [false, true]) {
  test(`missing worktree fails capture after a restore attempt with updateFails=${updateFails}`, async t => {
    const { codex, id, worktree } = await widened(t)
    codex.write(holding({ ...idle(worktree), turns: [turnFor(id, 'completed')], updateFails }))
    rmSync(worktree, { recursive: true })
    const result = codex.cli('wait', id)
    assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
    const pending = 'daemon thread/settings/update failed: {"code":-32600,"message":"update refused"}'
    const failure = updateFails ? `thread thread-a job ${id} still needs its settings restored because ${pending}. ` : ''
    const gitError = `fatal: cannot change to '${worktree}': No such file or directory\n`
    const capture = `thread thread-a job ${id} could not capture the outcome. Command failed: git -C ${worktree} -c core.fsmonitor=false -c core.hooksPath=/dev/null -c log.showSignature=false rev-parse --path-format=absolute --git-common-dir\n${gitError}`
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `${gitError}claude-errands: ${failure}${capture}\n`])
    const { settings, outcome } = onlyRecord(codex.state)
    assert.equal(outcome, null)
    assert.equal(settings.kind, 'widened')
    assert.equal(settings.restoredAt === null, updateFails)
    assert.equal(settings.pending, updateFails ? pending : undefined)
  })
}

for (const state of ['running', 'lost', 'queued', 'waitingOnApproval']) {
  test(`targets reports a widening left in place for a ${state} job`, async t => {
    const { codex, id, worktree } = await widened(t)
    const active = state === 'running' || state === 'waitingOnApproval'
    codex.write({
      ...idle(worktree), queueLost: state === 'lost', turns: active ? [turnFor(id, 'inProgress')] : [],
      status: { type: active ? 'active' : 'idle', activeFlags: state === 'waitingOnApproval' ? ['waitingOnApproval'] : [] },
    })
    const result = codex.cli('targets')
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: thread thread-a job ${id} is ${state} and still holds widened settings. Run wait ${id} or abandon ${id}.\n`])
    assert.deepEqual(settingsCalls(codex), [read, update(applied)])
    assert.deepEqual(onlyRecord(codex.state).settings, { kind: 'widened', prior, applied, restoredAt: null })
  })
}

for (const readFails of [true, false]) {
  test(`abandon retries a settled restore once with readFails=${readFails}`, async t => {
    const { codex, id, worktree } = await widened(t)
    codex.write({ ...idle(worktree), readFails: true })
    const reason = 'daemon thread/read failed: {"code":-32600,"message":"thread unavailable"}'
    const first = codex.cli('abandon', id)
    assert.deepEqual([first.status, first.stderr], [1, `claude-errands: thread thread-a job ${id} still needs its settings restored because ${reason}\n`])
    codex.write(holding({ ...idle(worktree), readFails }))
    const count = codex.calls().length
    const retry = codex.cli('abandon', id)
    const report = readFails
      ? `Dropped the restore for thread thread-a job ${id} because ${reason}.\nSet these settings by hand in thread thread-a.\n${JSON.stringify(prior)}\n`
      : `Restored settings for thread thread-a job ${id}.\n`
    assert.deepEqual([retry.status, retry.stderr, retry.stdout], [0, '', report])
    const status = { method: 'thread/read', params: { threadId: THREAD, includeTurns: false } }
    assert.deepEqual(codex.calls().slice(count), readFails ? [status] : [status, read, update(prior)])
    const { settings } = onlyRecord(codex.state)
    assert.equal(settings.kind, 'widened')
    if (readFails) {
      assert.ok('droppedAt' in settings && typeof settings.droppedAt === 'string')
      assert.deepEqual(settings, { kind: 'widened', prior, applied, restoredAt: null, droppedAt: new Date(settings.droppedAt).toISOString(), dropReason: reason })
    }
    const calls = codex.calls()
    const waited = codex.cli('wait', id)
    const line = readFails ? 'Settings widened. Restore dropped. Set the prior settings by hand.' : 'Settings widened and restored.'
    assert.deepEqual([waited.status, waited.stderr, waited.stdout], [0, '', `Job: ${id}\nOutcome: abandoned\n${line}\nFinal answer: none (the turn had no final answer)\n`])
    const listing = codex.cli('targets')
    assert.deepEqual([listing.status, listing.stderr, listing.stdout], [0, '', ''])
    const again = codex.cli('abandon', id)
    assert.deepEqual([again.status, again.stderr], [1, `claude-errands: job ${id} already has outcome abandoned\n`])
    assert.deepEqual(codex.calls().slice(calls.length), [{ method: 'thread/loaded/list', params: { cursor: null, limit: 100 } }])
  })
}

test('a null error during widening triggers an immediate restore', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), updateReply: { index: 1, frame: { id: 2, error: null } } })
  const result = codex.send(brief, applied)
  const { id, settings, delivery } = onlyRecord(codex.state)
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
  assert.deepEqual([result.status, delivery, result.stderr], [1, 'refused', `thread thread-a refused job ${id} because daemon thread/settings/update sent an invalid reply {"id":2,"error":null}\n`])
  assert.equal(settings.kind, 'widened')
  assert.equal(typeof settings.restoredAt, 'string')
  assert.deepEqual(settings, { kind: 'widened', prior, applied, restoredAt: new Date(String(settings.restoredAt)).toISOString() })
})

for (const field of ['result', 'approvalPolicy', 'approvalsReviewer'] as const) {
  test(`restore stays pending after an incorrect ${field}`, async t => {
    const { codex, id, worktree } = await widened(t)
    codex.write(field === 'result'
      ? holding({ ...idle(worktree), updateReply: { index: 2, frame: { id: 2 } } })
      : { ...idle(worktree), status: NOT_LOADED, queueLost: true, settings: { ...prior, [field]: applied[field], activePermissionProfile: null } })
    const pending = field === 'result' ? 'daemon thread/settings/update sent an invalid reply {"id":2}'
      : `thread thread-a job ${id} received ${field} ${JSON.stringify(applied[field])} instead of ${JSON.stringify(prior[field])}`
    const result = codex.cli('abandon', id)
    assert.deepEqual([result.status, result.stderr], [1, `claude-errands: thread thread-a job ${id} still needs its settings restored because ${pending}\n`])
    assert.deepEqual(onlyRecord(codex.state).settings, { kind: 'widened', prior, applied, restoredAt: null, pending })
  })
}

for (const [settings, problem] of [
  [applied, 'still holds sandbox, approvalPolicy, approvalsReviewer'],
  [{ ...prior, approvalPolicy: applied.approvalPolicy }, 'still holds approvalPolicy'],
  [{ ...prior, sandbox: { type: 'locked' } }, 'settings could not be read (unrecognised sandbox.type "locked")'],
] as const) {
  test(`send checks a dropped widening when the thread ${problem}`, async t => {
    const { codex, id, worktree, brief } = await widened(t)
    codex.write({ ...idle(worktree), readFails: true })
    assert.equal(codex.cli('abandon', id).status, 1)
    assert.equal(codex.cli('abandon', id).status, 0)
    const dropped = onlyRecord(codex.state)
    codex.write({ ...idle(worktree), settings: { ...settings, activePermissionProfile: null }, queueLost: true })
    const count = codex.calls().length
    const result = codex.cli('send', brief, '--target', THREAD)
    const refused = records(codex.state).find(record => record.id !== id)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: thread thread-a refused job ${refused?.id} because dropped job ${id} ${problem}. Set these settings by hand in thread thread-a. ${JSON.stringify(prior)}\n`])
    assert.equal(refused?.delivery, 'refused')
    assert.deepEqual(codex.calls().slice(count).filter(call => call.method !== 'thread/read'), [read])
    codex.write({ ...idle(worktree), queueLost: true })
    const retry = codex.cli('send', brief, '--target', THREAD)
    assert.deepEqual([retry.status, retry.stderr], [0, 'Settings unchanged. No Claude permission mode is known for this send.\n'])
    assert.equal(codex.calls().at(-1)?.method, 'thread/queue/add')
    assert.deepEqual(records(codex.state).find(record => record.id === id), dropped)
  })
}

for (const method of ['thread/resume', 'thread/settings/update']) {
  test(`abandon settles during ${method} and prevents queueing`, async t => {
    const { worktree, brief } = repoWithBrief(t)
    const codex = await startDaemon(t, { ...idle(worktree), hold: [method] })
    const held = codex.held()
    const sending = codex.startSend(brief, applied)
    const [request] = await held
    assert.equal(request, method)
    const { id } = onlyRecord(codex.state)
    const abandoning = codex.startCli('abandon', id)
    const deadline = AbortSignal.timeout(10_000)
    while (onlyRecord(codex.state).outcome === null) await pause(10, undefined, { signal: deadline })
    codex.write(idle(worktree))
    codex.release(method)
    const [send, abandon] = await Promise.all([sending, abandoning])
    assert.deepEqual(send, { status: 1, stdout: '', stderr: `thread thread-a job ${id} was abandoned before it was queued\n` })
    assert.deepEqual(abandon, { status: 0, stdout: `Job ${id} abandoned; worktree ${worktree} is free. The agent was not stopped.\n`, stderr: '' })
    assert.deepEqual(settingsCalls(codex), method === 'thread/resume' ? [read] : [read, update(applied), read, update(prior)])
    assert.deepEqual(codex.calls().filter(call => call.method === 'thread/queue/add'), [])
    const { settings, outcome } = onlyRecord(codex.state)
    assert.equal(outcome?.kind, 'abandoned')
    if (method === 'thread/resume') assert.equal(settings.kind, 'unchanged')
    else {
      assert.equal(settings.kind, 'widened')
      assert.equal(typeof settings.restoredAt, 'string')
    }
  })
}

test('wait with a snapshot taken before widening restores settings after completion', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, { ...idle(worktree), hold: ['thread/resume'] })
  const reading = codex.held()
  const sending = codex.startSend(brief, applied)
  assert.equal((await reading)[0], 'thread/resume')
  const { id } = onlyRecord(codex.state)
  codex.write({ ...idle(worktree), hold: ['thread/queue/list'] })
  const polling = codex.held()
  const waiting = codex.startCli('wait', id)
  assert.equal((await polling)[0], 'thread/queue/list')
  codex.release('thread/resume')
  assert.equal((await sending).status, 0)
  codex.write(holding({ ...idle(worktree), turns: [turnFor(id, 'completed')] }))
  codex.release('thread/queue/list')
  const result = await waiting
  assert.deepEqual([result.status, result.stderr], [0, ''])
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
  const { settings, outcome } = onlyRecord(codex.state)
  assert.equal(outcome?.kind, 'completed')
  assert.equal(settings.kind, 'widened')
  assert.equal(typeof settings.restoredAt, 'string')
})

test('a widening reply with both result and error triggers an immediate restore', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const frame = { id: 2, result: {}, error: { code: -32600, message: 'x' } }
  const codex = await startDaemon(t, { ...idle(worktree), updateReply: { index: 1, frame } })
  const result = codex.send(brief, applied)
  const { id, settings, delivery } = onlyRecord(codex.state)
  assert.deepEqual(settingsCalls(codex), [read, update(applied), read, update(prior)])
  assert.deepEqual([result.status, delivery, result.stderr], [1, 'refused', `thread thread-a refused job ${id} because daemon thread/settings/update sent an invalid reply ${JSON.stringify(frame)}\n`])
  assert.equal(settings.kind, 'widened')
  assert.deepEqual(settings, { kind: 'widened', prior, applied, restoredAt: new Date(String(settings.restoredAt)).toISOString() })
})

const SESSION = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const RECORD_MODE = join(import.meta.dirname, '..', 'src', 'record-mode.ts')

// The PreToolUse hook entry records the mode as Claude Code would run it: this test process stands in for Claude, the parent of
// both the hook and the send that reads it.
const recordModeAs = (t: TestContext, state: string, mode: string, cwd: string): Record<string, string> => {
  const hook = spawnSync(process.execPath, [RECORD_MODE], {
    input: JSON.stringify({ session_id: SESSION, permission_mode: mode, cwd }), env: { ...process.env, XDG_STATE_HOME: state }, encoding: 'utf8',
  })
  assert.deepEqual([hook.status, hook.stderr], [0, ''])
  return { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temp(t) }
}

test("a send widens the thread by the mode Claude's hook recorded: dontAsk's never, with the thread's writable roots as they are", async t => {
  const { worktree, brief } = repoWithBrief(t)
  const launch: JobSettings = {
    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    approvalPolicy: 'on-request', approvalsReviewer: 'user',
  }
  const codex = await startDaemon(t, { ...idle(worktree), settings: { ...launch, activePermissionProfile: null } })
  const result = codex.cliWith(recordModeAs(t, codex.state, 'dontAsk', worktree), 'send', brief, '--target', THREAD)
  const job: JobSettings = { sandbox: launch.sandbox, approvalPolicy: 'never', approvalsReviewer: 'user' }
  const { id } = onlyRecord(codex.state)
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${id}\n`, `Settings widened from ${JSON.stringify(launch)} to ${JSON.stringify(job)}.\n`])
  assert.deepEqual(settingsCalls(codex), [read, update(job)])
})

test('a send from a session in plan mode is refused before anything is recorded or reaches the daemon', async t => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, idle(worktree))
  const result = codex.cliWith(recordModeAs(t, codex.state, 'plan', worktree), 'send', brief, '--target', THREAD)
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', 'claude-errands: Claude is in plan mode, so send hands no work to an agent. Leave plan mode, then send again.\n'])
  assert.equal(existsSync(join(codex.state, 'claude-errands', 'jobs')), false)
  assert.deepEqual(existsSync(join(codex.state, 'state.json.calls')) ? codex.calls() : [], [])
})

// Queued jobs. The test process stands in for Claude: the mode records below name it, and it starts every send, wait and drain.
const LAUNCH: JobSettings = {
  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  approvalPolicy: 'on-request', approvalsReviewer: 'user',
}
const launched = (cwd: string, turns: FakeState['turns'] = []): FakeState => ({ cwd, status: { type: 'idle' }, turns, settings: { ...LAUNCH, activePermissionProfile: null } })
const turnOf = (id: string, status: string) => ({ ...turnFor(id, status), id: `turn-${id}` })
const modePath = (state: string): string => join(state, 'claude-errands', 'modes', `${SESSION}.json`)
// The record Claude Code's hook writes before each Bash call, here made by hand so its process, mode and age can be set.
const writeMode = (state: string, cwd: string, mode: string, fields: { claudePid?: number; recordedAt?: string } = {}): void => {
  mkdirSync(join(state, 'claude-errands', 'modes'), { recursive: true })
  writeFileSync(modePath(state), JSON.stringify({ sessionId: SESSION, mode, cwd, claudePid: process.pid, recordedAt: new Date().toISOString(), ...fields }))
}
type QueuedRecord = JobRecord & { after?: string }
const jobRecord = (state: string, id: string): QueuedRecord =>
  JSON.parse(readFileSync(join(state, 'claude-errands', 'jobs', `${id}.json`), 'utf8')) as QueuedRecord
const ending = (state: string, id: string) => {
  const { delivery, outcome } = jobRecord(state, id)
  return { delivery, kind: outcome?.kind, error: outcome?.error }
}
const addedIds = (codex: Awaited<ReturnType<typeof startDaemon>>): string[] =>
  codex.calls().filter(call => call.method === 'thread/queue/add').map(call => String(call.params.clientUserMessageId))

// A job sent to THREAD while Claude's mode was default, which leaves the launch settings as they are.
const firstJob = async (t: TestContext) => {
  const { worktree, brief } = repoWithBrief(t)
  const codex = await startDaemon(t, launched(worktree))
  const env = { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temp(t) }
  writeMode(codex.state, worktree, 'default')
  const sent = codex.cliWith(env, 'send', brief, '--target', THREAD)
  assert.equal(sent.status, 0, sent.stderr)
  const queue = (after: string): string => {
    const queued = codex.cliWith(env, 'send', brief, '--after', after)
    assert.deepEqual([queued.status, queued.stderr], [0, ''])
    assert.match(queued.stdout, /^errand-[0-9a-f-]{36}\n$/)
    return queued.stdout.trim()
  }
  // As the mod starts it: not from a Bash command, so with no Claude session in its environment.
  const drainEnv = { CLAUDE_CODE_SESSION_ID: undefined, CLAUDE_CONFIG_DIR: undefined }
  return { codex, env, drainEnv, worktree, brief, first: sent.stdout.trim(), queue, drain: () => codex.cliWith(drainEnv, 'drain') }
}

test('drain settles a job whose turn ended, with no wait running, and sends the job queued behind it in the same run', async t => {
  const { codex, env, worktree, first, queue, drain } = await firstJob(t)
  const next = queue(first)
  assert.deepEqual([jobRecord(codex.state, next).after, ending(codex.state, next)], [first, { delivery: 'queued', kind: undefined, error: undefined }])
  const dropped = queue(next)
  const abandoned = codex.cliWith(env, 'abandon', dropped)
  assert.deepEqual([abandoned.status, abandoned.stdout, abandoned.stderr], [0, `Job ${dropped} abandoned before it was sent.\n`, ''])
  assert.deepEqual(ending(codex.state, dropped), { delivery: 'queued', kind: 'abandoned', error: null })
  const waiting = codex.startCliWith(env, 'wait', next, '--interval', '0.05', '--timeout', '1')
  // An entry whose record cannot be read fails alone: the drain still counts the jobs it holds.
  const orphan = 'errand-00000000-0000-4000-8000-000000000000'
  const orphanEntry = join(codex.state, 'claude-errands', 'queue', orphan)
  writeFileSync(orphanEntry, '')
  const early = drain()
  assert.deepEqual([early.status, early.stdout, early.stderr],
    [0, '{"queued":1,"stopped":[]}\n', `claude-errands: job ${orphan}: no job record ${orphan} in ${join(codex.state, 'claude-errands', 'jobs')}\n`])
  rmSync(orphanEntry)
  assert.deepEqual(addedIds(codex), [first])
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  const drained = drain()
  assert.deepEqual([drained.status, drained.stdout, drained.stderr], [0, '{"queued":0,"stopped":[]}\n', ''])
  assert.deepEqual(ending(codex.state, first), { delivery: 'sent', kind: 'completed', error: null })
  assert.deepEqual(addedIds(codex), [first, next])
  assert.deepEqual(readdirSync(join(codex.state, 'claude-errands', 'queue')), [])
  codex.write(launched(worktree, [turnOf(first, 'completed'), turnOf(next, 'completed')]))
  const waited = await waiting
  assert.deepEqual([waited.status, waited.stderr], [0, ''])
  assert.equal(waited.stdout, `Job ${next} is queued behind job ${first}.\nJob: ${next}\nOutcome: completed\nSettings unchanged. The thread's settings already cover the job.\nFinal answer:\n> Finished.\nCommits:\n  none\nOutside allow-list:\n  none\nModified before this job:\n  none\nUncommitted changes: no\n`)
})

// Each ending does what the agent did in the worktree and gives the status its turn ended with.
for (const [how, end, error] of [
  ['failed', () => 'failed', (first: string) => `predecessor ${first} ended failed`],
  ['completed with a file outside its allow-list', (worktree: string) => {
    writeFileSync(join(worktree, 'outside.txt'), 'outside\n')
    execFileSync('git', ['-C', worktree, 'add', 'outside.txt'])
    execFileSync('git', ['-C', worktree, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'outside'])
    return 'completed'
  }, (first: string) => `predecessor ${first} ended completed with changes outside its allow-list: outside.txt`],
] as const) {
  test(`a job queued behind one that ${how} is settled naming it, the job behind that on the next drain, and send --after refuses to queue behind either`, async t => {
    const { codex, env, worktree, brief, first, queue, drain } = await firstJob(t)
    const second = queue(first)
    const third = queue(second)
    // While the job before has no outcome, a drain stops nothing.
    assert.equal(drain().stdout, '{"queued":2,"stopped":[]}\n')
    codex.write(launched(worktree, [turnOf(first, end(worktree))]))
    assert.deepEqual([drain().stdout, ending(codex.state, second), ending(codex.state, third)], [
      `${JSON.stringify({ queued: 1, stopped: [{ id: second, target: THREAD, after: first, briefPath: brief, kind: 'cancelled', reason: error(first) }] })}\n`,
      { delivery: 'queued', kind: 'abandoned', error: error(first) }, { delivery: 'queued', kind: undefined, error: undefined },
    ])
    // A job queued behind one that has already ended so would never go out: send --after records nothing.
    const stored = () => ['jobs', 'queue'].map(folder => readdirSync(join(codex.state, 'claude-errands', folder)).sort())
    const before = stored()
    for (const [ended, why] of [[first, error(first)], [second, `predecessor ${second} ended abandoned`]] as const) {
      const refused = codex.cliWith(env, 'send', brief, '--after', ended)
      assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', `claude-errands: a job queued behind ${ended} would never go out, so nothing was queued: ${why}\n`])
    }
    assert.deepEqual(stored(), before)
    const cancelled = `predecessor ${second} ended abandoned`
    assert.deepEqual([drain().stdout, ending(codex.state, third)], [
      `${JSON.stringify({ queued: 0, stopped: [{ id: third, target: THREAD, after: second, briefPath: brief, kind: 'cancelled', reason: cancelled }] })}\n`,
      { delivery: 'queued', kind: 'abandoned', error: cancelled },
    ])
    assert.deepEqual(addedIds(codex), [first])
    const waited = codex.cliWith(env, 'wait', second)
    assert.deepEqual([waited.status, waited.stdout, waited.stderr], [0, `Job: ${second}\nOutcome: abandoned\nError: ${error(first)}\nFinal answer: none (the turn had no final answer)\n`, ''])
  })
}

test('two drains racing send a queued job once, after the job before it completed', async t => {
  const { codex, env, drainEnv, worktree, first, queue } = await firstJob(t)
  const next = queue(first)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  // Each drain's first thread read is its check that the thread still works in the worktree, after the worktree check.
  codex.write({ ...launched(worktree, [turnOf(first, 'completed')]), hold: ['thread/read'] })
  const bothHeld = codex.heldCalls(2)
  const drains = [codex.startCliWith(drainEnv, 'drain'), codex.startCliWith(drainEnv, 'drain')]
  await bothHeld
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  codex.release('thread/read')
  codex.release('thread/read')
  const results = await Promise.all(drains)
  assert.deepEqual(results.map(result => [result.status, result.stdout, result.stderr]), [[0, '{"queued":0,"stopped":[]}\n', ''], [0, '{"queued":0,"stopped":[]}\n', '']])
  assert.deepEqual(addedIds(codex), [first, next])
  assert.deepEqual(ending(codex.state, next), { delivery: 'sent', kind: undefined, error: undefined })
})

test('two drains racing list a queued job once: the one whose hand-over failed, with its own error', async t => {
  const { codex, env, drainEnv, worktree, brief, first, queue } = await firstJob(t)
  const next = queue(first)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  codex.write({ ...launched(worktree, [turnOf(first, 'completed')]), hold: ['thread/read'] })
  const bothHeld = codex.heldCalls(2)
  const [one, other] = [codex.startCliWith(drainEnv, 'drain'), codex.startCliWith(drainEnv, 'drain')]
  await bothHeld
  // The drain let go first takes the job and cannot claim its worktree; the other then finds the thread working elsewhere.
  const lock = join(codex.state, 'claude-errands', 'locks', `${createHash('sha256').update(worktree).digest('hex')}.json`)
  writeFileSync(lock, '')
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  codex.release('thread/read')
  const taker = await Promise.race([one.then(result => ({ result, loser: other })), other.then(result => ({ result, loser: one }))])
  const elsewhere = temp(t)
  codex.write(launched(elsewhere, [turnOf(first, 'completed')]))
  codex.release('thread/read')
  const loser = await taker.loser
  const claimError = `could not claim worktree ${worktree}: lock ${lock} does not name a job: ""`
  const threadError = `thread ${THREAD} works in ${elsewhere}, which neither holds nor is inside the brief's worktree ${worktree}; pick a thread with: targets`
  assert.deepEqual([taker.result.status, taker.result.stdout, taker.result.stderr], [0,
    `${JSON.stringify({ queued: 0, stopped: [{ id: next, target: THREAD, after: first, briefPath: brief, kind: 'refused', reason: claimError }] })}\n`,
    `claude-errands: job ${next}: ${claimError}\n`])
  assert.deepEqual([loser.status, loser.stdout, loser.stderr], [0, '{"queued":0,"stopped":[]}\n', `claude-errands: job ${next}: ${threadError}\n`])
  assert.deepEqual([ending(codex.state, next), addedIds(codex)], [{ delivery: 'refused', kind: 'abandoned', error: claimError }, [first]])
})

const OTHER_CLAUDE = spawnSync('/usr/bin/true').pid
const DONT_ASK: JobSettings = { sandbox: LAUNCH.sandbox, approvalPolicy: 'never', approvalsReviewer: 'user' }
for (const [scenario, atQueue, atDrain, expected] of [
  ['no mode was known when the job was queued', { recordedAt: new Date(Date.now() - 120_000).toISOString() }, (state: string, cwd: string) => writeMode(state, cwd, 'dontAsk'),
    (id: string) => ({ kind: 'unchanged', reason: `No Claude permission mode was known when job ${id} was queued.` })],
  ['the mode record is gone', {}, (state: string) => rmSync(modePath(state)),
    () => ({ kind: 'unchanged', reason: `Claude's permission mode record for session ${SESSION} is gone.` })],
  ['the newest mode record is for another Claude process', {}, (state: string, cwd: string) => writeMode(state, cwd, 'dontAsk', { claudePid: OTHER_CLAUDE }),
    (id: string) => ({ kind: 'unchanged', reason: `Claude's newest permission mode record for session ${SESSION} is for process ${OTHER_CLAUDE}, not process ${process.pid}, which queued job ${id}.` })],
  ['the mode changed', {}, (state: string, cwd: string) => writeMode(state, cwd, 'acceptEdits'),
    (id: string) => ({ kind: 'unchanged', reason: `Claude's permission mode changed from dontAsk to acceptEdits after job ${id} was queued.` })],
  ['the same Claude process still records the same mode, an hour on', {}, (state: string, cwd: string) => writeMode(state, cwd, 'dontAsk', { recordedAt: new Date(Date.now() - 3_600_000).toISOString() }),
    () => ({ kind: 'widened', prior: LAUNCH, applied: DONT_ASK, restoredAt: null })],
  ['Claude is in plan mode', {}, (state: string, cwd: string) => writeMode(state, cwd, 'plan'), null],
] as const) {
  test(`when ${scenario}, drain ${expected === null ? 'leaves a queued job queued' : 'sends a queued job with the settings the rule for queued jobs gives'}`, async t => {
    const { codex, env, worktree, first, queue, drain } = await firstJob(t)
    codex.write(launched(worktree, [turnOf(first, 'completed')]))
    assert.equal(codex.cliWith(env, 'wait', first).status, 0)
    writeMode(codex.state, worktree, 'dontAsk', atQueue)
    const next = queue(first)
    atDrain(codex.state, worktree)
    const drained = drain()
    if (expected === null) {
      assert.deepEqual([drained.status, drained.stdout, drained.stderr, ending(codex.state, next), addedIds(codex)], [0, '{"queued":1,"stopped":[]}\n', '', { delivery: 'queued', kind: undefined, error: undefined }, [first]])
      return
    }
    assert.deepEqual([drained.status, drained.stdout, drained.stderr, addedIds(codex)], [0, '{"queued":0,"stopped":[]}\n', '', [first, next]])
    assert.deepEqual(jobRecord(codex.state, next).settings, expected(next))
  })
}

// Claude's mode is read once drain has checked the thread and taken the baseline, so a switch made meanwhile is the one the job goes out under.
for (const [mode, expected] of [
  ['plan', null],
  ['acceptEdits', (id: string) => ({ kind: 'unchanged', reason: `Claude's permission mode changed from dontAsk to acceptEdits after job ${id} was queued.` })],
] as const) {
  test(`a switch to ${mode} while drain checks the thread ${expected === null ? 'keeps the queued job queued' : 'sends the queued job with the settings the new mode gives'}`, async t => {
    const { codex, env, drainEnv, worktree, first, queue } = await firstJob(t)
    codex.write(launched(worktree, [turnOf(first, 'completed')]))
    assert.equal(codex.cliWith(env, 'wait', first).status, 0)
    writeMode(codex.state, worktree, 'dontAsk')
    const next = queue(first)
    codex.write({ ...launched(worktree, [turnOf(first, 'completed')]), hold: ['thread/read'] })
    const held = codex.held()
    const draining = codex.startCliWith(drainEnv, 'drain')
    await held
    writeMode(codex.state, worktree, mode)
    codex.write(launched(worktree, [turnOf(first, 'completed')]))
    codex.release('thread/read')
    const drained = await draining
    if (expected === null) {
      assert.deepEqual([drained.status, drained.stdout, drained.stderr, ending(codex.state, next), addedIds(codex)], [0, '{"queued":1,"stopped":[]}\n', '', { delivery: 'queued', kind: undefined, error: undefined }, [first]])
      return
    }
    assert.deepEqual([drained.status, drained.stdout, drained.stderr, addedIds(codex)], [0, '{"queued":0,"stopped":[]}\n', '', [first, next]])
    assert.deepEqual(jobRecord(codex.state, next).settings, expected(next))
  })
}


test('drain reports unknown delivery when remembering the target fails after the queue call', async t => {
  const { codex, worktree, brief, first, queue, drain } = await firstJob(t)
  const next = queue(first)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  const targets = join(codex.state, 'claude-errands', 'targets')
  rmSync(targets, { recursive: true })
  writeFileSync(targets, '')
  const reason = `EEXIST: file already exists, mkdir '${targets}'`
  const drained = drain()
  assert.deepEqual(ending(codex.state, next), { delivery: 'unknown', kind: undefined, error: undefined })
  assert.deepEqual([drained.status, JSON.parse(drained.stdout), drained.stderr], [0,
    { queued: 0, stopped: [{ id: next, target: THREAD, after: first, briefPath: brief, kind: 'unknown', reason }] } satisfies DrainReport,
    `claude-errands: job ${next}: ${reason}\n`])
  assert.equal(drain().stdout, '{"queued":0,"stopped":[]}\n')
  assert.deepEqual(addedIds(codex), [first, next])
})

test('drain still lists the job when the delivery record cannot be written', async t => {
  const { codex, drainEnv, worktree, brief, first, queue } = await firstJob(t)
  const next = queue(first)
  codex.write({ ...launched(worktree, [turnOf(first, 'completed')]), hold: ['thread/queue/add'] })
  const held = codex.held()
  const draining = codex.startCliWith(drainEnv, 'drain')
  await held
  const lock = join(codex.state, 'claude-errands', 'locks', `job-${createHash('sha256').update(next).digest('hex')}`)
  writeFileSync(join(lock, 'invalid-owner'), '')
  codex.release('thread/queue/add')
  const drained = await draining
  const reason = `job ${next} found invalid record lock invalid-owner`
  const line = `claude-errands: job ${next}: ${reason}\n`
  assert.deepEqual([drained.status, JSON.parse(drained.stdout), drained.stderr], [0,
    { queued: 0, stopped: [{ id: next, target: THREAD, after: first, briefPath: brief, kind: 'unknown', reason }] },
    line + line])
  assert.equal(jobRecord(codex.state, next).delivery, 'sending')
})

test('drain settles a queued job whose worktree it cannot claim, with the error, which wait prints', async t => {
  const { codex, env, worktree, brief, first, queue, drain } = await firstJob(t)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  const next = queue(first)
  const lock = join(codex.state, 'claude-errands', 'locks', `${createHash('sha256').update(worktree).digest('hex')}.json`)
  writeFileSync(lock, '')
  const error = `could not claim worktree ${worktree}: lock ${lock} does not name a job: ""`
  const drained = drain()
  assert.deepEqual([drained.status, drained.stdout, drained.stderr], [0,
    `${JSON.stringify({ queued: 0, stopped: [{ id: next, target: THREAD, after: first, briefPath: brief, kind: 'refused', reason: error }] })}\n`,
    `claude-errands: job ${next}: ${error}\n`])
  assert.deepEqual([ending(codex.state, next), addedIds(codex)], [{ delivery: 'refused', kind: 'abandoned', error }, [first]])
  // Its queue entry stays until the next drain finds the job no longer waits.
  const entry = join(codex.state, 'claude-errands', 'queue', next)
  assert.equal(existsSync(entry), true)
  const again = drain()
  assert.deepEqual([again.status, again.stdout, again.stderr, existsSync(entry)], [0, '{"queued":0,"stopped":[]}\n', '', false])
  const waited = codex.cliWith(env, 'wait', next)
  assert.deepEqual([waited.status, waited.stdout, waited.stderr], [0, `Job: ${next}\nOutcome: abandoned\nError: ${error}\nSettings unchanged. The send has not reached the settings check.\nFinal answer: none (the turn had no final answer)\n`, ''])
})

test('drain leaves a queued job whose Claude process id now names a process that started after the job was queued', async t => {
  const { codex, env, worktree, first, queue, drain } = await firstJob(t)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  const next = queue(first)
  // The test process stands in for Claude; a job queued 3 seconds before it started was queued by an earlier process with its pid.
  const path = join(codex.state, 'claude-errands', 'jobs', `${next}.json`)
  const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  writeFileSync(path, JSON.stringify({ ...record, queuedAt: new Date(Date.now() - process.uptime() * 1000 - 3000).toISOString() }))
  const drained = drain()
  assert.deepEqual([drained.status, drained.stdout, drained.stderr, ending(codex.state, next), addedIds(codex)],
    [0, '{"queued":0,"stopped":[]}\n', '', { delivery: 'queued', kind: undefined, error: undefined }, [first]])
})

test('drain runs ps only for jobs the Claude process that started it queued, and fails once when ps cannot run', async t => {
  const { codex, env, drainEnv, worktree, first, queue } = await firstJob(t)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  const next = queue(first)
  const later = queue(next)
  // Node's permission model allowing only the file system, so ps cannot run.
  const noProcesses = { ...drainEnv, NODE_OPTIONS: '--permission --allow-fs-read=* --allow-fs-write=*' }
  const failed = codex.cliWith(noProcesses, 'drain')
  assert.deepEqual([failed.status, failed.stdout, failed.stderr],
    [1, '', 'claude-errands: Access to this API has been restricted. Use --allow-child-process to manage permissions.\n'])
  for (const id of [next, later]) {
    const path = join(codex.state, 'claude-errands', 'jobs', `${id}.json`)
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, JSON.stringify({ ...record, claudePid: OTHER_CLAUDE }))
  }
  const drained = codex.cliWith(noProcesses, 'drain')
  assert.deepEqual([drained.status, drained.stdout, drained.stderr, ending(codex.state, next), addedIds(codex)],
    [0, '{"queued":0,"stopped":[]}\n', '', { delivery: 'queued', kind: undefined, error: undefined }, [first]])
})

test('a wait started while drain hands a job over prints the outcome abandon stores meanwhile', async t => {
  const { codex, env, drainEnv, worktree, first, queue } = await firstJob(t)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  assert.equal(codex.cliWith(env, 'wait', first).status, 0)
  writeMode(codex.state, worktree, 'dontAsk')
  const next = queue(first)
  // The drain stops inside the hand-over: the job's record reads sending and the thread does not have the job.
  codex.write({ ...launched(worktree, [turnOf(first, 'completed')]), hold: ['thread/settings/update'] })
  const held = codex.held()
  const draining = codex.startCliWith(drainEnv, 'drain')
  await held
  const callsBefore = codex.calls().length
  // Three polls that do not find the job take 2 seconds at this interval.
  const waiting = codex.startCliWith(env, 'wait', next, '--interval', '1', '--timeout', '1')
  // The drain is held, so the next call is the wait's first poll.
  while (codex.calls().length === callsBefore) await pause(20)
  const abandoning = codex.startCliWith(env, 'abandon', next)
  while (ending(codex.state, next).kind === undefined) await pause(20)
  codex.write(launched(worktree, [turnOf(first, 'completed')]))
  codex.release('thread/settings/update')
  const [waited, drained, abandoned] = await Promise.all([waiting, draining, abandoning])
  assert.deepEqual([waited.status, waited.stdout, waited.stderr], [0, `Job: ${next}\nOutcome: abandoned\nSettings widened and restored.\nFinal answer: none (the turn had no final answer)\n`, ''])
  // Claude abandoned the job itself, so the drain whose hand-over it stopped does not list it.
  assert.deepEqual([drained.status, drained.stdout, abandoned.status, addedIds(codex)], [0, '{"queued":0,"stopped":[]}\n', 0, [first]])
})
