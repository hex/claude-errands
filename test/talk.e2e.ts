// ABOUTME: Checks the messages of a job against real Codex on an isolated daemon, with this plugin installed there as the README
// ABOUTME: says: an answer into the running turn, a job that ends blocked and goes on with a follow-up, and a commit through
// ABOUTME: commit_changes while the sandbox keeps .git read-only. Writes a log under test/results/.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Daemon, discoverDaemon } from '../src/daemon.ts'
import { startIsolated, type Isolated } from './harness.ts'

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

// The README's steps, from this repository's committed state in place of GitHub's.
const installInCodex = (home: string): void => {
  const clone = join(dirname(home), 'claude-errands')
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
  log.push('PASS: all three scenarios')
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
