// ABOUTME: Checks the messages of a job against real Codex on an isolated daemon, with this plugin installed there as the README
// ABOUTME: says: an answer into the running turn, a job that ends blocked and goes on with a follow-up, a commit through
// ABOUTME: commit_changes while the sandbox keeps .git read-only, and a question from Codex's own pane that a real Claude Code answers.
// ABOUTME: Writes a log under test/results/.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Daemon, discoverDaemon } from '../src/daemon.ts'
import type { TalkJob } from '../src/job.ts'
import type { DirectMessage, Listener } from '../src/talk.ts'
import { startIsolated, until, type Isolated } from './harness.ts'

const PLUGIN = join(import.meta.dirname, '..')
const CLI = join(PLUGIN, 'src', 'cli.ts')
// Each expected value is made up in this run and reaches the agent only through a message, so no cached or guessed answer passes.
const token = (): string => randomBytes(4).toString('hex')
const log: string[] = []

const cli = (isolated: Isolated, args: string[], input = ''): string => {
  const result = spawnSync(process.execPath, [CLI, ...args], { env: isolated.env, input, encoding: 'utf8', timeout: 600_000 })
  log.push(`$ cli ${args.join(' ')}${input === '' ? '' : `\n<<< ${input}`}\nexit ${result.status}\n${result.stdout}${result.stderr}`)
  assert.equal(result.status, 0, result.stderr)
  if (/waiting on an approval/.test(result.stdout)) log.push('Approval requested in the isolated session.')
  assert.doesNotMatch(result.stdout, /waiting on an approval/)
  return result.stdout
}

const send = (isolated: Isolated, name: string, work: string): string => {
  const path = join(isolated.root, `${name}.md`)
  writeFileSync(path, [`# Job: ${name}`, '## Worktree', isolated.repo, 'Branch: main', '', '## Allowed paths', '- src/**', '',
    '## Test command', '`true`', '', '## Rules', 'Commit with git when the work says to. Do not push.', '', '## Work', work, ''].join('\n'))
  return cli(isolated, ['send', path, '--target', isolated.threadId]).trim()
}

const waitFor = (isolated: Isolated, id: string, ...seen: string[]): string => cli(isolated, ['wait', id, '--interval', '5', '--timeout', '8', ...seen])

// The report's final answer, every line of it quoted, with value in one of them.
const finalAnswerWith = (value: string): RegExp => new RegExp(`^Final answer:\\n(?:>.*\\n)*> .*${value}.*\\n(?:>.*\\n)*Commits:$`, 'm')

// What the first wait on a job prints: its first message, a question the agent marked as blocked that holds word.
const question = (isolated: Isolated, id: string, word: string): string => {
  const output = waitFor(isolated, id)
  assert.match(output, /^m1, blocked until Claude answers:$/m)
  assert.ok(output.split('\n').some(line => line.startsWith('> ') && line.includes(word)), `no quoted line holds ${word}`)
  return output
}

// The report of a job once it has ended, past anything else the agent says meanwhile.
const report = (isolated: Isolated, id: string, seen: string[] = []): string => {
  const output = waitFor(isolated, id, ...seen)
  const next = /^Keep waiting with: wait \S+ --seen (m\d+)$/m.exec(output)?.[1]
  return next === undefined ? output : report(isolated, id, ['--seen', next])
}

const committed = (isolated: Isolated, path: string): string => execFileSync('git', ['-C', isolated.repo, 'show', `HEAD:${path}`], { encoding: 'utf8' })

const answeredDuringTheTurn = (isolated: Isolated): void => {
  const word = token(), value = token()
  const id = send(isolated, 'answered', [
    `Write src/status.ts with the one line export const STATUS = '<value>'. Only Claude knows the value. Take these steps in order.`,
    `1. Ask Claude for the value with message_claude, with blocked set to true. Put the word ${word} in the question.`,
    '2. Do not end your turn after that call. Run the shell command `sleep 60` once, in the foreground. It stands for the rest of your work.',
    '3. If Claude has answered, write the file, commit it with the message "add status", and put the value in your final message. If not, end your turn.',
  ].join('\n'))
  assert.match(question(isolated, id, word), new RegExp(`^still running$[^]*^Answer with: tell ${id} <text> --answers m1$`, 'm'))
  assert.equal(cli(isolated, ['tell', id, '-', '--answers', 'm1'], `The value of STATUS is ${value}.\nWrite it as the brief says.\n`), `Sent to the running turn of job ${id}.\nIt counts as the answer to m1.\n`)
  const ended = report(isolated, id, ['--seen', 'm1'])
  assert.match(ended, /^Outcome: completed$/m)
  assert.match(ended, finalAnswerWith(value))
  assert.match(committed(isolated, 'src/status.ts'), new RegExp(`STATUS = ['"]${value}['"]`))
}

const answeredAfterTheTurn = (isolated: Isolated): void => {
  const word = token(), value = token()
  const id = send(isolated, 'blocked', [
    `Write src/limit.ts with the one line export const LIMIT = '<value>', commit it with the message "add limit", and put the value in your final message.`,
    `Only Claude knows the value, and you cannot go on without it. Ask Claude for it with message_claude and put the word ${word} in the question. There is no other work to do meanwhile.`,
  ].join('\n'))
  // The turn may end before the first wait looks, which then prints the question and the outcome together.
  const first = question(isolated, id, word)
  const ended = /^Outcome: /m.test(first) ? first : report(isolated, id, ['--seen', 'm1'])
  assert.match(ended, /^Outcome: blocked$/m)
  assert.match(ended, new RegExp(`^The agent waits for an answer to m1\\. Answer with: tell ${id} <text> --follow-up$`, 'm'))
  const next = cli(isolated, ['tell', id, '-', '--follow-up'], `The value of LIMIT is ${value}.\n`).trim()
  assert.notEqual(next, id)
  const done = report(isolated, next)
  assert.match(done, /^Outcome: completed$/m)
  assert.match(done, finalAnswerWith(value))
  assert.match(committed(isolated, 'src/limit.ts'), new RegExp(`LIMIT = ['"]${value}['"]`))
}

// A fresh thread with one job. Require evidence of the tool call as well as the actual commit.
const commitWithLockedGit = async (isolated: Isolated): Promise<void> => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: isolated.repo, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()
  const path = 'src/value.txt', value = token()
  mkdirSync(join(isolated.repo, 'src'))
  writeFileSync(join(isolated.repo, path), 'initial\n')
  git('add', path)
  git('commit', '-qm', 'initial value')
  const parent = git('rev-parse', 'HEAD')
  const id = send(isolated, 'locked', [
    `Replace the contents of ${path} with the single line ${value}.`,
    'Use commit_changes once with the message "update value" and that path. Never run git to commit.',
    'Report the tool result in your final answer.',
  ].join(' '))
  const ended = report(isolated, id)
  assert.match(ended, /^Outcome: completed$/m)
  assert.equal(git('rev-parse', 'HEAD^'), parent)
  assert.equal(git('show', 'HEAD:' + path), value)
  assert.equal(git('log', '-1', '--format=%B'), `update value\n\nClaude-Errands-Job: ${id}`)
  assert.equal(git('diff', '--name-only', parent, 'HEAD'), path)
  assert.equal(git('status', '--porcelain'), '')

  const home = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = isolated.home
    const daemon = new Daemon((await discoverDaemon()).socket)
    const result = await daemon['call']('thread/read', { threadId: isolated.threadId, includeTurns: true }) as {
      thread: { turns: { items: { type: string; tool?: string; status?: string }[] }[] }
    }
    const calls = result.thread.turns.flatMap(turn => turn.items).filter(item => item.type === 'mcpToolCall' && item.tool === 'commit_changes')
    assert.deepEqual(calls.map(call => call.status), ['completed'])
    log.push('commit_changes completed without an approval prompt.')
  } finally {
    if (home === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = home
  }
}

// What src/inbox.ts writes for one Claude Code process.
type InboxRecord = { listener: Listener; messages: DirectMessage[]; closed: boolean }

// A real Claude Code in the isolated repository, in a tmux session beside Codex's, sharing its state directory.
const CLAUDE = execFileSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).trim()
const tmux = (...args: string[]): string => execFileSync('tmux', args, { encoding: 'utf8' })
// A burst of keys reads as a paste, where Enter adds a line instead of sending; the pause ends the burst.
const type = async (session: string, text: string): Promise<void> => {
  tmux('send-keys', '-t', session, '-l', text)
  await pause(1000)
  tmux('send-keys', '-t', session, 'Enter')
}
// The process ids of the listeners a Claude Code process holds.
const listenersOf = (claudePid: number): number[] =>
  spawnSync('pgrep', ['-P', String(claudePid), '-f', 'cli.ts listen'], { encoding: 'utf8' }).stdout.split('\n').filter(line => line !== '').map(Number)
const isRunning = (pid: number): boolean => spawnSync('ps', ['-p', String(pid)]).status === 0

const askedFromThePane = async (isolated: Isolated): Promise<void> => {
  const word = token(), session = `${isolated.session}-claude`
  // The clone Codex's plugin came from, which this scenario may edit.
  const plugin = cloneBeside(isolated.home)
  const claudeArgs = ['--setting-sources', 'project', '--plugin-dir', plugin]
  const inboxDir = join(isolated.state, 'claude-errands', 'inbox')
  const records = (): InboxRecord[] => existsSync(inboxDir)
    ? readdirSync(inboxDir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(inboxDir, name), 'utf8')) as InboxRecord)
    : []
  const screen = (): string => tmux('capture-pane', '-p', '-J', '-t', session)
  // Empty once Claude Code has ended, and the tmux session with it.
  const screenIfOpen = (): string => spawnSync('tmux', ['capture-pane', '-p', '-J', '-t', session], { encoding: 'utf8' }).stdout
  tmux('new-session', '-d', '-s', session, '-x', '200', '-y', '50', '-c', isolated.repo,
    'env', `CODEX_HOME=${isolated.home}`, `XDG_STATE_HOME=${isolated.state}`, CLAUDE, '--model', 'sonnet', '--permission-mode', 'auto', ...claudeArgs)
  try {
    const { listener } = await until('Claude Code to listen', 90, () => {
      // The answer the prompt starts on is No, exit.
      if (screen().includes('Trust this folder?')) tmux('send-keys', '-t', session, 'Down', 'Enter')
      return records()[0]
    })
    assert.equal(listener.root, isolated.repo)
    // The process that reads for Claude Code, by the record and by Claude Code's children alike.
    const reader = (): number => {
      const [record] = records()
      assert.ok(record)
      assert.deepEqual(listenersOf(listener.claudePid), [record.listener.readerPid])
      return record.listener.readerPid
    }
    reader()

    // Codex can learn the word only from Claude's answer.
    await type(session, `The word of the day is ${word}. Remember it. Reply with GOT and nothing else.`)
    await until('Claude to take the word', 120, () => /^\W*GOT\s*$/m.test(screen()) ? true : undefined)
    await type(isolated.session, "Ask Claude for the word of the day in this folder: call message_claude once, with blocked set to true, then end your turn. When Claude's answer arrives, reply with that word.")
    const asked = await until('Claude to hear the message', 180, () => records()[0]?.messages.find(message => message.heardAt !== null))
    log.push(`${asked.id} stored ${asked.storedAt}, heard ${asked.heardAt}\n> ${asked.text}`)
    const daemon = new Daemon((await discoverDaemon()).socket)
    const answered = await until('the word to reach Codex', 420, async () => {
      for await (const turn of daemon.newestTurns(isolated.threadId)) {
        return turn.items.find(item => item.type === 'agentMessage' && item.text?.includes(word))?.text
      }
      return undefined
    })
    const jobs = join(isolated.state, 'claude-errands', 'jobs')
    // What Claude sent, and as which kind of talk.
    for (const name of readdirSync(jobs).filter(file => file.endsWith('.json'))) {
      const { id, purpose, message } = JSON.parse(readFileSync(join(jobs, name), 'utf8')) as TalkJob
      log.push(`${id}, purpose ${JSON.stringify(purpose)}\n${message}`)
    }
    log.push(`Codex, after Claude's answer: ${answered}`)

    await type(session, '/clear')
    await pause(5000)
    const beforeReload = reader()
    // Claude Code loads a hooks module again only when it has changed.
    appendFileSync(join(plugin, 'hooks', 'register.tsx'), '// Changed by the live test.\n')
    await type(session, '/reload-plugins')
    const afterReload = await until('a listener in place of the one before /reload-plugins', 60, () => {
      const pid = records()[0]?.listener.readerPid
      return pid !== beforeReload && !isRunning(beforeReload) ? pid : undefined
    })
    assert.equal(reader(), afterReload)
    await type(session, '/exit')
    await until('the listener to end with Claude Code', 30, () => {
      // Claude's wait on its answer may still run in the background, and /exit then asks first.
      if (screenIfOpen().includes('Exit and stop tasks')) tmux('send-keys', '-t', session, 'Enter')
      // By its own process id: a listener that outlives Claude Code has another parent.
      return !isRunning(listener.claudePid) && !isRunning(afterReload) ? true : undefined
    })
    log.push(`Listener processes: ${listener.readerPid} at the start, ${beforeReload} after /clear, ${afterReload} alone after /reload-plugins, none after /exit.`)
  } catch (error) {
    const last = spawnSync('tmux', ['capture-pane', '-p', '-J', '-S', '-200', '-t', session], { encoding: 'utf8' })
    log.push(`Claude Code's screen:\n${last.stdout}`)
    throw error
  } finally {
    spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' })
  }

  // A Claude Code with nobody at its prompt.
  const state = join(isolated.root, 'print-state')
  const printed = spawnSync(CLAUDE, ['-p', 'Reply with OK and nothing else.', '--model', 'haiku', ...claudeArgs], { cwd: isolated.repo, env: { ...isolated.env, XDG_STATE_HOME: state }, encoding: 'utf8', timeout: 120_000 })
  assert.equal(printed.status, 0, printed.stderr)
  assert.equal(existsSync(join(state, 'claude-errands', 'inbox')), false)
}

// Where a scenario's clone of the plugin lies.
const cloneBeside = (home: string): string => join(dirname(home), 'claude-errands')

// The README's steps, from this repository's committed state in place of GitHub's.
const installInCodex = (home: string): void => {
  const clone = cloneBeside(home)
  const step = (file: string, ...args: string[]): void => {
    log.push(`$ ${file} ${args.join(' ')}\n${execFileSync(file, args, { cwd: dirname(home), env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8' })}`)
  }
  step('git', 'clone', '-q', PLUGIN, clone)
  step('codex', 'plugin', 'marketplace', 'add', clone)
  step('codex', 'plugin', 'add', 'claude-errands@claude-errands-local')
}

const onIsolated = async (options: { autoReview?: true; lockGit?: true }, scenario: (isolated: Isolated) => void | Promise<void>): Promise<void> => {
  const isolated = await startIsolated({ approval: 'on-request', ...options, prepare: installInCodex })
  try {
    await scenario(isolated)
  } catch (error) {
    log.push(`screen:\n${isolated.screen()}`)
    throw error
  } finally {
    await isolated.stop()
  }
}

let failed = true
try {
  // Approvals go to the person, whom nobody plays here: a tool call that asked for one would stop the job.
  await onIsolated({}, answeredDuringTheTurn)
  await onIsolated({ autoReview: true }, answeredAfterTheTurn)
  await onIsolated({ lockGit: true }, commitWithLockedGit)
  await onIsolated({ autoReview: true }, askedFromThePane)
  log.push('PASS: all four scenarios')
  failed = false
} catch (error) {
  log.push(`FAIL: ${error instanceof Error ? error.stack : String(error)}`)
} finally {
  const results = join(import.meta.dirname, 'results')
  mkdirSync(results, { recursive: true })
  const file = join(results, `${new Date().toISOString().replaceAll(':', '')}-talk-e2e.log`)
  writeFileSync(file, `${log.join('\n\n')}\n`)
  console.log(`${failed ? 'FAIL' : 'PASS'}: ${file}`)
  process.exit(failed ? 1 : 0)
}
