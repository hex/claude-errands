// ABOUTME: Runs talks through the command line against a stand-in daemon process: what send --talk refuses, what the agent is told,
// ABOUTME: and that wait, tell, abandon and targets treat a talk as a read-only discussion and never as a build.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import type { TalkJob } from '../src/job.ts'
import type { FakeState } from './fake-daemon.ts'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const SERVER = join(import.meta.dirname, '..', 'codex', 'server.ts')
const FAKE = join(import.meta.dirname, 'fake-daemon.ts')
const THREAD = 'thread-a'
const WRITABLE = {
  sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: null,
}

const NARROWED = `Settings narrowed from ${JSON.stringify(WRITABLE)} to {"sandbox":{"type":"readOnly","networkAccess":false},"approvalPolicy":"never","approvalsReviewer":"user"}.`
const READ_ONLY = 'This is a discussion, not a build. Your sandbox is read-only until this turn ends. Change no file with any tool and make no commit.'
// The line that names the git to run, checked to name one that runs.
const gitLine = (message: string | undefined): string => {
  const line = message?.split('\n').find(text => text.startsWith('Run git as ')) ?? ''
  const program = /^Run git as "(.*)"\. The git on your PATH can fail in a read-only sandbox\.$/.exec(line)?.[1] ?? ''
  assert.match(execFileSync(program, ['--version'], { encoding: 'utf8' }), /^git version /)
  // Apple's stand-in for git, which writes a cache file before it starts the real one.
  assert.notEqual(program, '/usr/bin/git')
  return line
}
const TOOL_NOTE = "If you have the message_claude tool, use it while you work to tell Claude a finding that changes its work, an interface between your parts that must change, a decision you need, or a proposal to move work between you. Do not use it for routine progress. If you cannot go on without an answer, send the question with blocked set to true, then end your turn. Claude's answers reach you in this conversation and say that they are from Claude."

type Result = { status: number | string; stdout: string; stderr: string }

const temp = (t: TestContext, prefix = join(tmpdir(), 'claude-errands-talk-job-')): string => {
  const dir = realpathSync(mkdtempSync(prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args], { encoding: 'utf8' }).trim()

// A repository whose main branch holds two commits, and whose branch aside holds one that main does not.
const repository = (t: TestContext) => {
  const repo = temp(t)
  git(repo, 'init', '-q', '-b', 'main')
  const commit = (message: string): string => {
    git(repo, 'commit', '-q', '--allow-empty', '-m', message)
    return git(repo, 'rev-parse', 'HEAD')
  }
  const base = commit('initial')
  git(repo, 'checkout', '-q', '-b', 'aside')
  const aside = commit('aside')
  git(repo, 'checkout', '-q', 'main')
  const head = commit('second')
  return { repo, base, head, aside, commit }
}

// The command line beside a stand-in daemon whose one thread works in the repository, idle and writable until a job is queued.
const session = async (t: TestContext) => {
  const made = repository(t)
  const state = temp(t)
  const home = temp(t)
  const directory = join(home, 'packages', 'app-server-daemon')
  mkdirSync(directory, { recursive: true })
  symlinkSync(process.execPath, join(directory, 'node'))
  const stateFile = join(state, 'state.json')
  const thread = (fields: Partial<FakeState>): void =>
    writeFileSync(stateFile, JSON.stringify({ cwd: made.repo, status: { type: 'idle' }, turns: [], settings: WRITABLE, ...fields }))
  thread({ onAdd: 'start' })
  const socket = join(temp(t, '/private/tmp/codex-daemon-'), 'sock')
  const daemon = spawn(join(directory, 'node'), [FAKE, '--managed-daemon', socket, stateFile], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
  t.after(() => new Promise<void>(resolve => { daemon.once('exit', () => resolve()); daemon.kill('SIGKILL') }))
  await new Promise<void>((resolve, reject) => {
    daemon.stdout?.once('data', () => resolve())
    daemon.once('exit', code => reject(new Error(`fake daemon exited with ${code}`)))
  })
  process.env.XDG_STATE_HOME = state
  const env = { ...process.env, CODEX_HOME: home, XDG_STATE_HOME: state, CLAUDE_CODE_SESSION_ID: 'test-session' }
  const node = (args: string[], input = ''): Promise<Result> => new Promise(resolve => {
    const child = execFile(process.execPath, args, { env, timeout: 30_000 }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code ?? 'terminated' : 0, stdout, stderr }))
    child.stdin?.end(input)
  })
  const cli = (...args: string[]): Promise<Result> => node([CLI, ...args])
  const calls = (method: string): Record<string, unknown>[] => !existsSync(`${stateFile}.calls`) ? []
    : readFileSync(`${stateFile}.calls`, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .flatMap(call => call.method === method ? [call.params] : [])
  const jobs = join(state, 'claude-errands', 'jobs')
  const text = join(temp(t), 'question.md')
  writeFileSync(text, 'Who should own the parser?\n')
  // The turn of the talk id, as the thread shows it.
  const turn = (id: string, status: string, finalMessage = 'I agree.') => ({
    id: 'turn-1', status, error: null,
    items: [{ type: 'userMessage', clientId: id }, ...(status === 'inProgress' ? [] : [{ type: 'agentMessage', phase: 'final_answer', text: finalMessage }])],
  })
  return {
    ...made, state, text, cli, calls, thread, turn,
    running: (id: string, settings: unknown = WRITABLE): void => thread({ status: { type: 'active', activeFlags: [] }, turns: [turn(id, 'inProgress')], settings }),
    ended: (id: string, status = 'completed'): void => thread({ turns: [turn(id, status)] }),
    // What the talk's agent sends with message_claude from its turn, and the tool's answer.
    say: async (callId: string, text: string, blocked: boolean): Promise<unknown> => {
      const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'message_claude', arguments: { text, blocked }, _meta: { threadId: THREAD, callId, 'x-codex-turn-metadata': { turn_id: 'turn-1' } } } }
      const { result } = JSON.parse((await node([SERVER], `${JSON.stringify(call)}\n`)).stdout) as { result: { content: { text: string }[] } }
      return JSON.parse(result.content[0]?.text ?? '')
    },
    send: async (...args: string[]): Promise<string> => {
      const sent = await cli('send', text, '--talk', '--repo', made.repo, '--target', THREAD, ...args)
      assert.equal(sent.status, 0, sent.stderr)
      return sent.stdout.trim()
    },
    talks: (): TalkJob[] => !existsSync(jobs) ? [] : readdirSync(jobs).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(jobs, name), 'utf8')) as TalkJob),
  }
}

test('a talk that names no repository, unknown commits or a range that is no range is refused before anything is recorded or sent', async t => {
  const s = await session(t)
  const outside = temp(t)
  const empty = join(outside, 'empty.md')
  writeFileSync(empty, ' \n\u200e\n')
  const talk = (...args: string[]) => s.cli('send', s.text, '--talk', '--target', THREAD, ...args)
  const refused = async (sent: Promise<Result>, error: string): Promise<void> => assert.deepEqual(await sent, { status: 1, stdout: '', stderr: `claude-errands: ${error}\n` })
  await refused(talk('--repo', outside), `--repo ${outside} is not in the working tree of a git repository`)
  await refused(talk('--repo', s.repo, '--base', 'no-such-branch', '--head', 'main'), `--base "no-such-branch" names no commit in ${s.repo}`)
  await refused(talk('--repo', s.repo, '--base', s.base, '--head=--all'), `--head "--all" names no commit in ${s.repo}`)
  await refused(talk('--repo', s.repo, '--base', 'main', '--head', s.head), `--base and --head are both commit ${s.head}, so there is nothing to review`)
  await refused(talk('--repo', s.repo, '--base', 'aside', '--head', 'main'), `--base ${s.aside} is not an ancestor of --head ${s.head} in ${s.repo}`)
  await refused(s.cli('send', empty, '--talk', '--target', THREAD, '--repo', s.repo), `${empty} says nothing, so nothing was sent`)
  await refused(s.cli('send', s.text, '--talk', '--target', 'pi:a-session', '--repo', s.repo), 'a talk goes only to a Codex thread, and pi:a-session is not one; name one with --target')
  s.thread({ cwd: outside })
  await refused(talk('--repo', s.repo), `thread ${THREAD} works in ${outside}, which neither holds nor is inside the repository ${s.repo}; pick a thread with: targets`)
  assert.deepEqual(s.talks(), [])
  assert.deepEqual(s.calls('thread/queue/add'), [])
})

test('a proposal reaches its thread once, read-only, and the thread gets its settings back when the turn starts', async t => {
  const s = await session(t)
  const sent = await s.cli('send', s.text, '--talk', '--repo', join(s.repo, '.git', '..'), '--target', THREAD)
  const [talk] = s.talks()
  assert.ok(talk)
  assert.deepEqual(sent, { status: 0, stdout: `${talk.id}\n`, stderr: `${NARROWED} Settings restored.\n` })
  assert.deepEqual([talk.kind, talk.purpose, talk.delivery, talk.outcome], ['talk', { kind: 'proposal', repo: s.repo }, 'sent', null])
  assert.equal(readFileSync(talk.briefCopy, 'utf8'), 'Who should own the parser?\n')
  const text = [
    `Claude wants your say before anyone builds. Read ${talk.briefCopy} in full. This is job ${talk.id}.`,
    `The repository is ${s.repo}.`,
    gitLine(talk.message),
    'Answer in your final message: what you agree with, what you would change and why, and what you propose in its place.',
    READ_ONLY,
    TOOL_NOTE,
  ].join('\n')
  assert.deepEqual(s.calls('thread/queue/add'), [{ threadId: THREAD, input: [{ type: 'text', text }], clientUserMessageId: talk.id }])
  assert.deepEqual(s.calls('thread/settings/update').map(({ sandboxPolicy, approvalPolicy }) => [(sandboxPolicy as { type: string }).type, approvalPolicy]), [['readOnly', 'never'], ['workspaceWrite', 'on-request']])
})

test('a review names the full commit ids its branches held when it was sent', async t => {
  const s = await session(t)
  await s.send('--base', 'main~1', '--head', 'main')
  const [talk] = s.talks()
  assert.deepEqual(talk?.purpose, { kind: 'review', repo: s.repo, base: s.base, head: s.head })
  assert.deepEqual(talk?.message.split('\n').slice(0, 4), [
    `Claude asks you to review the other side's work before it is merged. Read ${talk?.briefCopy} in full. This is job ${talk?.id}.`,
    `Review exactly the commits ${s.base}..${s.head} in ${s.repo}, whatever its branches hold by now. Your verdict holds for commit ${s.head} alone.`,
    gitLine(talk?.message),
    'Open your final message with your verdict on that commit, then list each finding with its file, line and evidence.',
  ])
})

test('a talk that was sent is reported as sent when its thread cannot be remembered for the next send', async t => {
  const s = await session(t)
  mkdirSync(join(s.state, 'claude-errands'), { recursive: true })
  writeFileSync(join(s.state, 'claude-errands', 'targets'), 'a file where the folder goes')
  const sent = await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  assert.deepEqual([sent.status, sent.stdout], [0, `${s.talks()[0]?.id}\n`])
  assert.match(sent.stderr, new RegExp(`^Settings narrowed from .* Settings restored\\.\\nclaude-errands: the talk was sent, but ${THREAD} is not remembered as the target of the next send: E[A-Z]+: .*\\n$`))
})

test('a refused talk is settled, never queued, and says when it left its thread read-only', async t => {
  const busy = await session(t)
  busy.thread({ status: { type: 'active', activeFlags: [] } })
  const refused = await busy.cli('send', busy.text, '--talk', '--repo', busy.repo, '--target', THREAD)
  const [first] = busy.talks()
  assert.deepEqual(refused, { status: 1, stdout: '', stderr: `claude-errands: thread ${THREAD} refused talk ${first?.id}: thread status is active\n` })
  assert.deepEqual([first?.delivery, first?.outcome?.kind], ['refused', 'abandoned'])
  assert.deepEqual(busy.calls('thread/queue/add'), [])

  const held = await session(t)
  held.thread({ onAdd: 'otherTurn', updateReply: { index: 2, frame: { id: 2, error: { code: -32000, message: 'no update now' } } } })
  const overtaken = await held.cli('send', held.text, '--talk', '--repo', held.repo, '--target', THREAD)
  const [second] = held.talks()
  assert.deepEqual([overtaken.status, overtaken.stdout], [1, ''])
  assert.match(overtaken.stderr, /^Settings narrowed from .* Restore pending because .*no update now.*\nclaude-errands: another turn started first; removed talk \S+ from thread thread-a\n$/)
  assert.deepEqual([second?.delivery, second?.outcome?.kind], ['refused', 'abandoned'])
})

test('an answer records nothing while its thread runs a turn, goes out once it is idle in the same project, and gives up at its timeout', async t => {
  const s = await session(t)
  const busy = { loaded: [THREAD], status: { type: 'active', activeFlags: [] } }
  const answer = ['send', s.text, '--answer', '--repo', s.repo, '--target', THREAD]
  s.thread(busy)
  assert.deepEqual(await s.cli(...answer, '--timeout', '0.02'), { status: 1, stdout: '', stderr: `claude-errands: thread ${THREAD} is still busy after 0.02 min, so nothing was sent\n` })
  assert.deepEqual([s.talks(), s.calls('thread/queue/add')], [[], []])

  // Sends the answer while the thread is busy, and gives the thread its next state once send has seen that.
  const sendUntil = async (next: Partial<FakeState>): Promise<Result> => {
    s.thread(busy)
    const looks = (): number => s.calls('thread/loaded/list').length
    const before = looks()
    const sending = s.cli(...answer)
    while (looks() === before) await pause(50)
    assert.deepEqual(s.talks(), [])
    s.thread({ loaded: [THREAD], ...next })
    return sending
  }
  const outside = temp(t)
  assert.deepEqual(await sendUntil({ cwd: outside }), { status: 1, stdout: '', stderr: `claude-errands: thread ${THREAD} works in ${outside}, which neither holds nor is inside the repository ${s.repo}; pick a thread with: targets\n` })
  assert.deepEqual([s.talks(), s.calls('thread/queue/add')], [[], []])
  const sent = await sendUntil({ onAdd: 'start' })
  assert.deepEqual([sent.status, sent.stdout], [0, `${s.talks()[0]?.id}\n`], sent.stderr)
  assert.deepEqual(s.calls('thread/queue/add').map(call => call.clientUserMessageId), [s.talks()[0]?.id])
})

test('an answer and its follow-up read to Codex as an answer, and neither changes the thread the next send goes to', async t => {
  const s = await session(t)
  const asking = 'thread-b'
  const over: FakeState['turns'] = []
  // Runs a command that sends a talk, with its turn shown as running once it is queued and then as over.
  const started = async (command: Promise<Result>): Promise<TalkJob> => {
    const before = new Set(s.talks().map(talk => talk.id))
    const added = s.calls('thread/queue/add').length
    while (s.calls('thread/queue/add').length === added && !await Promise.race([command.then(() => true), pause(20, false)]));
    const talk = s.talks().find(({ id }) => !before.has(id))
    s.thread({ status: { type: 'active', activeFlags: [] }, turns: [...over, s.turn(talk?.id ?? '', 'inProgress')], settings: HELD.settings })
    const { status, stderr } = await command
    assert.equal(status, 0, stderr)
    assert.ok(talk)
    over.push(s.turn(talk.id, 'completed'))
    s.thread({ turns: over })
    return talk
  }
  s.thread({})
  await started(s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD))
  const answer = await started(s.cli('send', s.text, '--answer', '--repo', s.repo, '--target', asking))
  assert.equal(answer.message, [
    `Claude is answering your message from this Codex conversation. Read ${answer.briefCopy} in full. This is job ${answer.id}.`,
    `The repository is ${s.repo}.`,
    gitLine(answer.message),
    'Read the answer and address any remaining question in your final message. Do not start implementation work.',
    READ_ONLY,
    TOOL_NOTE,
  ].join('\n'))
  assert.match((await s.cli('wait', answer.id)).stdout, new RegExp(`^Job: ${answer.id}\\nTalk: answer about ${s.repo}\\nOutcome: completed\\n`))

  const next = await started(s.cli('tell', answer.id, 'Yes, for both.', '--follow-up'))
  assert.equal(next.message, [
    FROM_CLAUDE, '', '> Yes, for both.', '',
    `This is job ${next.id}. It goes on from job ${answer.id}. Read ${answer.briefCopy} in full again: it still holds.`,
    `The repository is ${s.repo}.`,
    gitLine(next.message),
    'Read the answer and address any remaining question in your final message. Do not start implementation work.',
    READ_ONLY,
    TOOL_NOTE,
  ].join('\n'))

  await started(s.cli('send', s.text, '--talk', '--repo', s.repo))
  assert.deepEqual(s.calls('thread/queue/add').map(({ threadId }) => threadId), [THREAD, asking, asking, THREAD])
})

test('a talk whose delivery is unknown is not sent again, and wait puts the settings back once its turn shows', async t => {
  const s = await session(t)
  s.thread({ queueAddFails: 'lostReply', queueLost: true })
  const lost = await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  const id = s.talks()[0]?.id ?? ''
  assert.deepEqual([lost.status, lost.stdout], [1, ''])
  assert.match(lost.stderr, new RegExp(`^Settings narrowed from .*\\nclaude-errands: delivery of talk ${id} is unknown; check it with: wait ${id}\\ncaused by: `))
  const unseen = await s.cli('wait', id, '--interval', '1', '--timeout', '0.001')
  assert.deepEqual([unseen.status, unseen.stdout], [0, `Job: ${id}\nstill running\n`])
  assert.match(unseen.stderr, new RegExp(`^claude-errands: thread ${THREAD} may still have the read-only settings of talk ${id}\\. The restore is not confirmed: .*no start or deletion confirmed`))
  s.running(id)
  assert.deepEqual(await s.cli('wait', id, '--interval', '0.01', '--timeout', '0.01'), { status: 0, stdout: `Job: ${id}\nstill running\n`, stderr: '' })
  const [open] = s.talks()
  assert.deepEqual([open?.delivery, open?.outcome, open?.settings.kind === 'narrowed' && open.settings.restoredAt !== null], ['sent', null, true])
  assert.equal(s.calls('thread/queue/add').length, 1)
})

test('wait takes a talk that its thread has not started out of the queue and reports that it never ran', async t => {
  for (const [settings, line] of [
    [WRITABLE, 'Settings narrowed and restored.'],
    [HELD.settings, 'Settings unchanged. Thread already read-only without network or approvals.'],
  ] as const) {
    const s = await session(t)
    s.thread({ queueAddFails: 'lostReply', settings })
    assert.equal((await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)).status, 1)
    const id = s.talks()[0]?.id ?? ''
    assert.deepEqual(await s.cli('wait', id, '--interval', '1', '--timeout', '0.001'), {
      status: 0, stderr: '',
      stdout: `Job: ${id}\nTalk: proposal for ${s.repo}\nOutcome: abandoned\nError: removed talk ${id} from thread ${THREAD} before it started\n${line}\nFinal answer: none (the turn had no final answer)\n`,
    })
    assert.deepEqual([s.talks()[0]?.delivery, s.calls('thread/queue/delete').length], ['refused', 1])
  }
})

test('wait reports a talk by what it is about, with no change report, and stores its outcome once', async t => {
  const s = await session(t)
  const id = await s.send('--base', s.base, '--head', s.head)
  s.ended(id)
  const report = {
    status: 0, stderr: '',
    stdout: `Job: ${id}\nTalk: review of ${s.base}..${s.head} in ${s.repo}\nOutcome: completed\nSettings narrowed and restored.\nFinal answer:\n> I agree.\n`,
  }
  assert.deepEqual(await s.cli('wait', id), report)
  assert.deepEqual(await s.cli('wait', id), report)
  assert.deepEqual(s.talks().map(talk => [talk.outcome?.kind, talk.outcome?.changes]), [['completed', null]])
})

test('wait reports how a talk ended and fails when its thread is still read-only', async t => {
  const s = await session(t)
  s.thread({ queueAddFails: 'accepted' })
  await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  const id = s.talks()[0]?.id ?? ''
  s.thread({ turns: [{ id: 'turn-1', status: 'completed', error: null, items: [{ type: 'userMessage', clientId: id }, { type: 'agentMessage', phase: 'final_answer', text: 'I agree.' }] }], settings: { ...WRITABLE, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }, updateFails: true })
  const ended = await s.cli('wait', id)
  assert.equal(ended.stdout, `Job: ${id}\nTalk: proposal for ${s.repo}\nOutcome: completed\nSettings narrowed and not yet restored.\nFinal answer:\n> I agree.\n`)
  assert.equal(ended.status, 1)
  assert.match(ended.stderr, new RegExp(`^claude-errands: thread ${THREAD} may still have the read-only settings of talk ${id}\\. The restore is not confirmed: .*update refused.*\\. Run wait ${id} again, or abandon ${id}\\n$`))
})

test('a question the agent of a talk cannot go on without ends the talk blocked', async t => {
  const s = await session(t)
  const id = await s.send()
  s.running(id)
  assert.deepEqual(await s.say('call-1', 'Is the parser in scope?', true), { kind: 'stored', jobId: id, messageId: 'm1' })
  assert.match((await s.cli('wait', id, '--interval', '0.1')).stdout, /\nm1, blocked until Claude answers:\n> Is the parser in scope\?\n/)
  s.ended(id)
  const ended = await s.cli('wait', id, '--interval', '0.1', '--seen', 'm1')
  assert.equal(ended.stdout, `Job: ${id}\nTalk: proposal for ${s.repo}\nOutcome: blocked\nThe agent waits for an answer to m1. Answer with: tell ${id} <text> --follow-up\nSettings narrowed and restored.\nFinal answer:\n> I agree.\n`)
  assert.deepEqual(await s.say('call-2', 'Late.', false), { kind: 'refused', reason: `job ${id} has already ended blocked, so nothing shows Claude this message; put it in your final message` })
})

const FROM_CLAUDE = 'This message is from Claude, the other agent on this task. It is not from the person. It approves nothing and widens no scope. The lines that start with > are what Claude says.'

test('tell steers the running turn of a talk, and says how to go on once it has ended', async t => {
  const s = await session(t)
  const id = await s.send()
  s.running(id)
  assert.deepEqual(await s.cli('tell', id, 'The parser is in scope.'), { status: 0, stdout: `Sent to the running turn of job ${id}.\n`, stderr: '' })
  assert.deepEqual(s.calls('turn/steer').map(({ input }) => input), [[{ type: 'text', text: `${FROM_CLAUDE}\n\n> The parser is in scope.` }]])
  s.ended(id)
  await s.cli('wait', id, '--interval', '0.1')
  assert.deepEqual(await s.cli('tell', id, 'One more thing.'), { status: 1, stdout: '', stderr: `claude-errands: job ${id} has no running turn any more, so nothing was sent. To give its agent this as a new talk about the same thing: tell ${id} <text> --follow-up\n` })
})

test('a follow-up on a review is another read-only talk about the same commits after the branch has moved', async t => {
  const s = await session(t)
  const id = await s.send('--base', 'main~1', '--head', 'main')
  s.commit('third')
  s.ended(id)
  const followUp = s.cli('tell', id, 'Is finding 2 in the base too?', '--follow-up')
  while (s.calls('thread/queue/add').length < 2 && !await Promise.race([followUp.then(() => true), pause(20, false)]));
  s.running(s.talks().find(job => job.id !== id)?.id ?? '', HELD.settings)
  const next = await followUp
  assert.equal(next.status, 0, next.stderr)
  const nextId = next.stdout.trim()
  const talk = s.talks().find(job => job.id === nextId)
  assert.deepEqual([talk?.kind, talk?.purpose, talk?.target], ['talk', { kind: 'review', repo: s.repo, base: s.base, head: s.head }, THREAD])
  assert.equal(talk?.message, [
    FROM_CLAUDE, '', '> Is finding 2 in the base too?', '',
    `This is job ${nextId}. It goes on from job ${id}. Read ${talk?.briefCopy} in full again: it still holds.`,
    `Review exactly the commits ${s.base}..${s.head} in ${s.repo}, whatever its branches hold by now. Your verdict holds for commit ${s.head} alone.`,
    gitLine(talk?.message),
    'Open your final message with your verdict on that commit, then list each finding with its file, line and evidence.',
    READ_ONLY,
    TOOL_NOTE,
  ].join('\n'))
  assert.deepEqual(s.calls('thread/settings/update').map(({ sandboxPolicy }) => (sandboxPolicy as { type: string }).type), ['readOnly', 'workspaceWrite', 'readOnly', 'workspaceWrite'])
  assert.equal(next.stderr, `Job ${id} ended completed. For its report: wait ${id}\n${NARROWED} Settings restored.\n`)
})

const HELD = { settings: { ...WRITABLE, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' }, updateFails: true }

test('abandon takes a talk out of the queue, keeps a restore that failed for one more try, and then says what to set by hand', async t => {
  const s = await session(t)
  s.thread({ queueAddFails: 'accepted' })
  await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  const id = s.talks()[0]?.id ?? ''
  s.thread(HELD)
  const first = await s.cli('abandon', id)
  assert.deepEqual([first.status, first.stdout], [1, `Job ${id} abandoned. If its agent has started on it, it was not stopped.\n`])
  assert.match(first.stderr, new RegExp(`^claude-errands: thread ${THREAD} talk ${id} still needs its settings restored because .*update refused`))
  assert.equal(s.calls('thread/queue/delete').length, 1)
  assert.deepEqual([s.talks()[0]?.outcome?.kind, s.talks()[0]?.delivery], ['abandoned', 'unknown'])
  const second = await s.cli('abandon', id)
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, new RegExp(`^Dropped the restore for thread ${THREAD} job ${id} because .*update refused.*\\nSet these settings by hand in thread ${THREAD}.\\n`))
  assert.deepEqual(JSON.parse(second.stdout.trim().split('\n').at(-1) ?? ''), WRITABLE)
  assert.deepEqual(await s.cli('abandon', id), { status: 1, stdout: '', stderr: `claude-errands: job ${id} already has outcome abandoned\n` })
})

test('abandon says when it could not take a talk out of the queue of a thread it left as it was, and another abandon does', async t => {
  const s = await session(t)
  s.thread({ queueAddFails: 'lostReply', settings: HELD.settings })
  await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  const id = s.talks()[0]?.id ?? ''
  s.thread({ settings: HELD.settings, queueDeleteFails: true })
  const first = await s.cli('abandon', id)
  assert.deepEqual([first.status, first.stdout], [1, `Job ${id} abandoned. If its agent has started on it, it was not stopped.\n`])
  assert.match(first.stderr, new RegExp(`^claude-errands: thread ${THREAD}: could not confirm deletion of submission submission-0\\. Retry abandon ${id}\\. .*queue delete failed`))
  assert.equal((await s.cli('abandon', id)).status, 1)
  s.thread({ settings: HELD.settings })
  assert.deepEqual(await s.cli('abandon', id), { status: 0, stdout: `Job ${id} is not in the queue of thread ${THREAD}.\n`, stderr: '' })
  assert.deepEqual([s.talks()[0]?.outcome?.kind, s.calls('thread/queue/delete').length], ['abandoned', 3])
})

test('targets puts back the settings of a talk whose turn has started, and names one that still holds them', async t => {
  const s = await session(t)
  s.thread({ queueAddFails: 'lostReply', queueLost: true })
  await s.cli('send', s.text, '--talk', '--repo', s.repo, '--target', THREAD)
  const id = s.talks()[0]?.id ?? ''
  const unseen = await s.cli('targets')
  assert.equal(unseen.status, 1)
  assert.match(unseen.stderr, new RegExp(`^claude-errands: thread ${THREAD} may still have the read-only settings of talk ${id}\\. The restore is not confirmed: `))
  s.running(id)
  assert.deepEqual(await s.cli('targets'), { status: 0, stdout: '', stderr: '' })
  assert.match((await s.cli('wait', id, '--interval', '0.1', '--timeout', '0.001')).stdout, /still running/)
  const settings = s.talks()[0]?.settings
  assert.equal(settings?.kind === 'narrowed' && settings.restoredAt !== null, true)
})
