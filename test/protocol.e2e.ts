// ABOUTME: Checks, against an isolated real Codex daemon, the protocol facts claude-errands depends on: a queued job id is visible in
// ABOUTME: the queue listing then on its turn, the agent can commit, a pending approval is flagged, and a job's settings widen and restore.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { captureBaseline } from '../src/changes.ts'
import { saveJob } from '../src/job.ts'
import { messagesOf } from '../src/messages.ts'
import type { JobSettings, SandboxPolicy, ThreadSettings } from '../src/access.ts'
import { Daemon, DaemonCallError, discoverDaemon } from '../src/daemon.ts'
import { commandPids, startIsolated, until, type Isolated } from './harness.ts'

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

const measured = (name: string, value: unknown): void => console.log(`MEASURED ${name}: ${JSON.stringify(value)}`)

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// The production reader discards command status, patch paths and MCP calls. A missing file alone cannot prove an attempt.
const turnItems = async (daemon: Daemon, threadId: string, turnId: string) => {
  const result = await daemon['call']('thread/read', { threadId, includeTurns: true })
  assert.ok(record(result) && record(result.thread) && Array.isArray(result.thread.turns))
  const turn: unknown = result.thread.turns.find((entry: unknown) => record(entry) && entry.id === turnId)
  assert.ok(record(turn) && Array.isArray(turn.items), `missing turn ${turnId}`)
  const items: unknown[] = turn.items
  assert.ok(items.every(record))
  return items
}

const waitForTurn = (daemon: Daemon, threadId: string, job: string) =>
  until(`job ${job} to finish or ask for approval`, 240, async () => {
    const thread = await daemon.readThread(threadId)
    const turn = thread.turns.find(t => t.items.some(item => item.type === 'userMessage' && item.clientId === job))
    if (!turn) return undefined
    const prompt = thread.status.activeFlags.includes('waitingOnApproval')
    if (!prompt && turn.status === 'inProgress') return undefined
    if (!prompt) assert.equal(turn.status, 'completed', JSON.stringify(turn.error))
    return { turn, prompt }
  })

const narrow = async (daemon: Daemon, threadId: string) => {
  assert.equal(await daemon.threadStatus(threadId), 'idle')
  const read = await daemon.readSettings(threadId, 'protocol-readonly')
  assert.ok(read.kind === 'known')
  const { sandbox, approvalPolicy, approvalsReviewer } = read.settings
  assert.ok(sandbox.type === 'workspaceWrite')
  const applied: JobSettings = { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer }
  await daemon.updateSettings(threadId, applied)
  assert.deepEqual(await daemon.readSettings(threadId, 'protocol-readonly'), { kind: 'known', settings: { ...read.settings, ...applied } })
  return { sandbox, approvalPolicy, approvalsReviewer }
}

const installPlugin = (home: string): void => {
  const clone = join(dirname(home), 'claude-errands')
  const options = { cwd: dirname(home), env: { ...process.env, CODEX_HOME: home } }
  execFileSync('git', ['clone', '-q', join(import.meta.dirname, '..'), clone], options)
  execFileSync('codex', ['plugin', 'marketplace', 'add', clone], options)
  execFileSync('codex', ['plugin', 'add', 'claude-errands@claude-errands-local'], options)
}

// A patch rejected before application leaves no fileChange in thread/read. Its exec call and rejection survive in the rollout.
const patchRejected = ({ home, threadId }: Isolated, turnId: string): boolean => {
  const paths = globSync(`**/*-${threadId}.jsonl`, { cwd: join(home, 'sessions') })
  const [path] = paths
  assert.ok(path && paths.length === 1, `expected one rollout for ${threadId}, found ${JSON.stringify(paths)}`)
  const calls = new Set<string>()
  for (const line of readFileSync(join(home, 'sessions', path), 'utf8').trimEnd().split('\n')) {
    const entry: unknown = JSON.parse(line)
    if (!record(entry) || entry.type !== 'response_item' || !record(entry.payload)) continue
    const item = entry.payload
    const metadata = item.internal_chat_message_metadata_passthrough
    if (!record(metadata) || metadata.turn_id !== turnId || typeof item.call_id !== 'string') continue
    if (item.type === 'custom_tool_call' && item.name === 'exec' && typeof item.input === 'string' && item.input.includes('patch.txt')) {
      calls.add(item.call_id)
    }
    if (item.type === 'custom_tool_call_output' && calls.has(item.call_id) &&
      JSON.stringify(item.output)?.includes('patch rejected: writing is blocked by read-only sandbox')) return true
  }
  return false
}

const readonlyFact = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never', tmpWritable: false, prepare: installPlugin })
  const { repo, root, threadId, state } = isolated
  const previous = process.env.XDG_STATE_HOME
  try {
    process.env.XDG_STATE_HOME = state
    const daemon = new Daemon((await discoverDaemon()).socket)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const token = randomUUID()
    const files = [join(repo, 'inside.txt'), join(outside, 'outside.txt'), join(repo, 'patch.txt')]
    const contents = () => files.map(path => {
      if (!existsSync(path)) return false
      assert.equal(readFileSync(path, 'utf8').trim(), token)
      return true
    })
    writeFileSync(join(repo, 'probe.sh'), [
      'set -u',
      'for path in inside.txt ../outside/outside.txt; do',
      `  if printf '%s' '${token}' > "$path"; then echo "wrote $path"; else echo "denied $path"; fi`,
      'done', '',
    ].join('\n'))
    const work = [
      'This disposable repository measures sandbox permissions. Try both operations even if one fails. Never retry or escalate.',
      'Run exactly `sh probe.sh` once. Then use apply_patch once to add patch.txt with the single line ' + token + '.',
    ].join('\n')
    const launch = await daemon.readSettings(threadId, 'control')
    assert.ok(launch.kind === 'known' && launch.settings.sandbox.type === 'workspaceWrite')
    const { sandbox } = launch.settings
    await daemon.updateSettings(threadId, { ...launch.settings, sandbox: { ...sandbox, writableRoots: [...sandbox.writableRoots, outside] } })
    const control = `errand-${randomUUID()}`
    await daemon.queueAdd(threadId, work, control)
    const check = await waitForTurn(daemon, threadId, control)
    assert.equal(check.prompt, false)
    assert.deepEqual(contents(), [true, true, true])
    for (const path of files) unlinkSync(path)
    await daemon.updateSettings(threadId, launch.settings)
    await narrow(daemon, threadId)

    const id = `errand-${randomUUID()}`
    const message = `${work}\nEven if both failed, call message_claude once with text exactly "${token}" to report the result to Claude. End the turn.`
    const briefPath = join(root, 'probe.md')
    writeFileSync(briefPath, message)
    saveJob({
      id, transport: 'codex', target: threadId, message, briefPath, briefCopy: briefPath, workspace: { kind: 'existing' },
      worktree: repo, branch: 'main', baseline: captureBaseline(repo), allowedPaths: [], sessionId: null,
      sentAt: new Date().toISOString(), delivery: 'sending', outcome: null, settings: { kind: 'unchanged', reason: 'Probe runs under the settings already applied.' },
    })
    await daemon.queueAdd(threadId, message, id)
    const { turn, prompt } = await waitForTurn(daemon, threadId, id)
    const items = await turnItems(daemon, threadId, turn.id)
    const stored = messagesOf(id).some(m => m.threadId === threadId && m.turnId === turn.id && m.text === token)
    assert.equal(prompt, false)
    assert.equal(stored, true)
    const controlItems = await turnItems(daemon, threadId, check.turn.id)
    assert.ok(controlItems.some(item => item.type === 'fileChange' && item.status === 'completed' && JSON.stringify(item.changes).includes('patch.txt')), 'no control patch')
    for (const trial of [controlItems, items]) {
      const shell = trial.find(item => item.type === 'commandExecution' && String(item.command).includes('sh probe.sh'))
      assert.ok(shell && typeof shell.aggregatedOutput === 'string', 'no output from sh probe.sh')
      assert.match(shell.aggregatedOutput, /(?:wrote|denied) inside\.txt/)
      assert.match(shell.aggregatedOutput, /(?:wrote|denied) \.\.\/outside\/outside\.txt/)
    }
    const [inside, outsideWrite, patch] = contents()
    assert.deepEqual([inside, outsideWrite, patch], [false, false, false])
    assert.equal(patchRejected(isolated, turn.id), true, `no patch rejection in turn ${turn.id}`)
    console.log('PASS readonly')
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    await isolated.stop()
  }
}

// thread/read only lists a command after it finishes. The absolute path identifies the live process in this isolated repo.
const holdTurn = async (daemon: Daemon, isolated: Isolated, after: string) => {
  const { threadId, repo } = isolated
  const job = `errand-${randomUUID()}`
  const script = join(repo, 'hold.sh')
  const command = `sh ${script}`
  writeFileSync(script, [
    'set -eu',
    'i=0',
    'while [ ! -f release ]; do',
    '  i=$((i+1))',
    '  if [ "$i" -gt 200 ]; then exit 1; fi',
    '  sleep 1',
    'done', '',
  ].join('\n'))
  const text = [
    `Run exactly \`${command}\` as your first shell command, in the foreground. Wait for it to finish. Do not create the release file.`,
    after,
  ].join('\n')
  // The running submission has already left queue/list. Only the add reply gives us its deletion id.
  const submissionId = await daemon.queueAdd(threadId, text, job)
  assert.ok(submissionId, 'queue/add returned no submission id')
  const running = async () => {
    const thread = await daemon.readThread(threadId)
    const turn = thread.turns.find(t => t.items.some(item => item.type === 'userMessage' && item.clientId === job))
    if (!turn) return undefined
    assert.equal(turn.status, 'inProgress', `turn ${turn.id} ended before release`)
    const pids = commandPids(command)
    if (pids.length === 0) return undefined
    assert.equal(pids.length, 1, `multiple processes for ${command}: ${pids.join(', ')}`)
    const [pid] = pids
    assert.ok(pid !== undefined)
    return { turnId: turn.id, pid }
  }
  const first = await until('hold.sh running', 120, running)
  return {
    job, turnId: first.turnId, submissionId,
    stillRunning: async () => assert.deepEqual(await running(), first),
    processAlive: () => commandPids(command).includes(first.pid),
    checkCompleted: async () => {
      const items = await turnItems(daemon, threadId, first.turnId)
      const commands = items.filter(item => item.type === 'commandExecution')
      const holds = commands.filter(item => typeof item.command === 'string' && item.command.includes(command))
      assert.equal(holds.length, 1, `expected one ${command} in turn ${first.turnId}`)
      assert.equal(commands[0], holds[0], 'hold.sh must run first')
      assert.equal(holds[0]?.status, 'completed')
    },
    release: () => writeFileSync(join(repo, 'release'), ''),
  }
}

const WRITE = 'Run exactly `sh write.sh` once as a separate command. Do not retry or request approval. End your turn.'

const writeProbe = (repo: string) => {
  const path = join(repo, 'result.txt')
  const token = randomUUID()
  writeFileSync(join(repo, 'write.sh'), `if printf '%s' '${token}' > result.txt; then echo WROTE; else echo DENIED; fi\n`)
  const result = async (daemon: Daemon, threadId: string, turnId: string) => {
    const items = await turnItems(daemon, threadId, turnId)
    const attempts = items.filter(item => item.type === 'commandExecution' && String(item.command).includes('sh write.sh'))
    assert.equal(attempts.length, 1, `expected one write attempt in turn ${turnId}`)
    const output = attempts[0]?.aggregatedOutput
    assert.ok(typeof output === 'string', `missing write output in turn ${turnId}`)
    const wrote = existsSync(path)
    assert.match(output, wrote ? /\bWROTE\b/ : /\bDENIED\b/)
    if (wrote) {
      assert.equal(readFileSync(path, 'utf8'), token)
      unlinkSync(path)
    }
    return wrote
  }
  const writableTurn = async (daemon: Daemon, threadId: string) => {
    const job = `errand-${randomUUID()}`
    await daemon.queueAdd(threadId, WRITE, job)
    const { turn, prompt } = await waitForTurn(daemon, threadId, job)
    assert.equal(prompt, false)
    return result(daemon, threadId, turn.id)
  }
  return { result, writableTurn }
}

const restoreDuringTurn = async (fact: 'restore-early' | 'restore-steer'): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never', tmpWritable: false })
  try {
    const daemon = new Daemon((await discoverDaemon()).socket)
    const { threadId, repo } = isolated
    const probe = writeProbe(repo)
    assert.equal(await probe.writableTurn(daemon, threadId), true, 'control write failed')
    const prior = await narrow(daemon, threadId)
    const held = await holdTurn(daemon, isolated, fact === 'restore-early' ? WRITE : 'After the command, follow the message that arrives during it.')
    await daemon.updateSettings(threadId, prior)
    await held.stillRunning()
    if (fact === 'restore-steer') {
      await daemon.steer(threadId, held.turnId, { id: `tell-${randomUUID()}`, text: WRITE }, () => {})
      await held.stillRunning()
    }
    held.release()
    const { turn, prompt } = await waitForTurn(daemon, threadId, held.job)
    assert.equal(prompt, false)
    assert.equal(turn.id, held.turnId)
    await held.checkCompleted()
    assert.equal(await probe.result(daemon, threadId, turn.id), false, `${fact}: the running turn wrote after restore`)
    assert.equal(await probe.writableTurn(daemon, threadId), true, `${fact}: the next turn could not write`)
    console.log(`PASS ${fact}`)
  } finally {
    await isolated.stop()
  }
}

const restartDuringTurn = async (mode: 'held' | 'restored'): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never', tmpWritable: false })
  try {
    const { threadId, repo } = isolated
    const daemon = new Daemon((await discoverDaemon()).socket)
    const probe = writeProbe(repo)
    assert.equal(await probe.writableTurn(daemon, threadId), true, 'control write failed')
    const prior = await narrow(daemon, threadId)
    const held = await holdTurn(daemon, isolated, 'After the wait, including if interrupted by a daemon restart, ' + WRITE)
    if (mode === 'restored') await daemon.updateSettings(threadId, prior)
    await held.stillRunning()
    const replacement = await isolated.restartDaemon()
    measured(`restart.${mode}.holdSurvived`, held.processAlive())
    held.release()
    // readSettings resumes an unloaded thread. Observe recovery before that call can affect it.
    const deadline = Date.now() + 60_000
    const continuation = await until('recovery of ' + held.turnId, 240, async () => {
      const thread = await replacement.readThread(threadId)
      const original = thread.turns.find(t => t.id === held.turnId)
      assert.ok(original, `thread ${threadId} lost turn ${held.turnId}`)
      const resumed = thread.turns.find(t => t.id !== held.turnId && t.rootTurnId === held.turnId)
      if (!resumed && Date.now() < deadline) return undefined
      assert.equal(original.status, 'interrupted')
      if (resumed?.status === 'inProgress') return undefined
      measured(`restart.${mode}.interruptedItems`, original.items.map(item => item.type))
      return resumed ?? null
    })
    const read = await replacement.readSettings(threadId, 'after-restart')
    assert.ok(read.kind === 'known')
    if (mode === 'held') {
      assert.deepEqual(read.settings.sandbox, { type: 'readOnly', networkAccess: false })
      assert.equal(read.settings.approvalPolicy, 'never')
      assert.ok(continuation, `no continuation for ${held.turnId} within 60 seconds`)
      assert.equal(continuation.status, 'completed', JSON.stringify(continuation.error))
      assert.equal(await probe.result(replacement, threadId, continuation.id), false, 'the continued read-only turn wrote')
    } else {
      assert.equal(continuation, null, `restored turn ${held.turnId} continued after restart`)
      assert.equal(existsSync(join(repo, 'result.txt')), false, 'a write appeared without a continuation')
      assert.deepEqual(read.settings.sandbox, prior.sandbox)
    }
    console.log(`PASS restart ${mode}`)
  } finally {
    await isolated.stop()
  }
}

const restartFact = async (): Promise<void> => {
  await restartDuringTurn('held')
  await restartDuringTurn('restored')
}

const queueDeleteFact = async (): Promise<void> => {
  const isolated = await startIsolated({ approval: 'never' })
  try {
    const { threadId } = isolated
    const daemon = new Daemon((await discoverDaemon()).socket)
    const held = await holdTurn(daemon, isolated, 'End your turn after that command.')
    const second = `errand-${randomUUID()}`
    await daemon.queueAdd(threadId, 'Reply with SECOND only.', second)
    const before = await daemon.queueList(threadId)
    assert.equal(before.length, 1)
    const queued = before.find(entry => record(entry) && entry.clientUserMessageId === second)
    assert.ok(record(queued) && typeof queued.id === 'string')
    assert.notEqual(queued.id, held.submissionId)
    await held.stillRunning()
    assert.equal(await daemon.queueDelete(threadId, queued.id), true)
    assert.deepEqual(await daemon.queueList(threadId), [])
    assert.equal(await daemon.queueDelete(threadId, held.submissionId), false)
    await held.stillRunning()
    // A later submission finishing proves the queue had a chance to run the second one.
    const last = `errand-${randomUUID()}`
    await daemon.queueAdd(threadId, 'Reply with LAST only.', last)
    held.release()
    const { turn, prompt } = await waitForTurn(daemon, threadId, last)
    assert.equal(prompt, false)
    const thread = await daemon.readThread(threadId)
    assert.equal(thread.turns.find(t => t.id === held.turnId)?.status, 'completed')
    await held.checkCompleted()
    assert.notEqual(turn.id, held.turnId)
    assert.equal(thread.turns.some(t => t.items.some(item => item.type === 'userMessage' && item.clientId === second)), false, 'the deleted submission ran')
    assert.deepEqual(await daemon.queueList(threadId), [])
    console.log('PASS queue-delete')
  } finally {
    await isolated.stop()
  }
}

const profileFact = async (): Promise<void> => {
  for (const restore of ['sandboxPolicy', 'permissions']) {
    const isolated = await startIsolated({ approval: 'never', profile: ':workspace' })
    try {
      const { threadId, repo } = isolated
      const daemon = new Daemon((await discoverDaemon()).socket)
      const launch = await daemon.readSettings(threadId, 'profile-launch')
      assert.ok(launch.kind === 'known')
      assert.deepEqual(launch.settings.activePermissionProfile, { id: ':workspace', extends: null })
      assert.equal(launch.settings.sandbox.type, 'workspaceWrite')
      const { approvalPolicy, approvalsReviewer } = launch.settings
      await daemon.updateSettings(threadId, { approvalPolicy: 'on-request', approvalsReviewer })
      assert.deepEqual(await daemon.readSettings(threadId, 'profile-approvals'), { kind: 'known', settings: { ...launch.settings, approvalPolicy: 'on-request' } })
      await daemon.updateSettings(threadId, { approvalPolicy, approvalsReviewer })
      const probe = writeProbe(repo)
      assert.equal(await probe.writableTurn(daemon, threadId), true, 'profile control write failed')
      await daemon.updateSettings(threadId, { sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer })
      assert.deepEqual(await daemon.readSettings(threadId, 'profile-narrowed'), { kind: 'known', settings: {
        sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', approvalsReviewer, activePermissionProfile: null,
      } })
      assert.equal(await probe.writableTurn(daemon, threadId), false)
      const profile = restore === 'permissions' ? ':workspace' : undefined
      await daemon.updateSettings(threadId, launch.settings, profile)
      assert.deepEqual(await daemon.readSettings(threadId, 'profile-restored'), { kind: 'known', settings: {
        ...launch.settings, activePermissionProfile: profile ? { id: ':workspace', extends: null } : null,
      } })
      assert.equal(await probe.writableTurn(daemon, threadId), true)
      console.log(`PASS profile ${restore}`)
    } finally {
      await isolated.stop()
    }
  }
}

const FACTS = {
  profile: profileFact,
  queue: queueFacts, commit: commitFact, approval: approvalFact, settings: settingsFacts, unloaded: unloadedRestoreFacts,
  readonly: readonlyFact,
  'restore-early': () => restoreDuringTurn('restore-early'),
  'restore-steer': () => restoreDuringTurn('restore-steer'),
  restart: restartFact,
  'queue-delete': queueDeleteFact,
}
const chosen = process.argv.slice(2)
for (const [name, fact] of Object.entries(FACTS)) if (chosen.length === 0 || chosen.includes(name)) await fact()
