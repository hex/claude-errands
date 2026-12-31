// ABOUTME: Runs the command line against a disposable Codex home with no managed daemon and a disposable state directory.
// ABOUTME: Checks nearby output, exit codes, the refusal to send to pi or omp, and command-specific option validation.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const USAGE = 'claude-errands: usage: cli.ts send <brief> [--target <id> | --after <jobId>] | send <file> --talk --repo <path> [--base <commit> --head <commit>] [--target <id>] | send <file> --answer --repo <path> --target <id> [--timeout <minutes>] | wait <jobId> [--interval <seconds>] [--timeout <minutes>] [--seen <messageId>] | tell <jobId> (<text> | -) [--answers <messageId>[,<messageId>...] | --follow-up] | targets | nearby <dir> (--session <claudeSessionId> | --quiet) | abandon <jobId> | drain | loaded | listen <root> | heard <listenerId> <readerPid> <messageId> | setup-pi\n'
const CLAUDE_SESSION = '0b1c2d3e-0000-4000-8000-000000000001'

const scratch = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-errands-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const cli = (t: TestContext, ...args: string[]) => cliIn(t, scratch(t), ...args)

const cliIn = (t: TestContext, home: string, ...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, CODEX_HOME: home, XDG_STATE_HOME: join(home, 'state'), CLAUDE_CODE_SESSION_ID: 'test-session' }, encoding: 'utf8', timeout: 10_000,
  })

test('loaded records the plugin folder under the parent pid', t => {
  const home = scratch(t)
  const result = cliIn(t, home, 'loaded')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
  const record = join(home, 'state', 'claude-errands', 'loaded', `${process.pid}.json`)
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).folder, join(import.meta.dirname, '..'))
})

test('loaded refuses positional arguments and options', t => {
  for (const args of [['extra'], ['--timeout', '110']]) {
    const result = cli(t, 'loaded', ...args)
    assert.equal(result.status, 1)
    assert.equal(result.stderr, USAGE)
  }
})

test('nearby --quiet exits 2 with no stdout when no managed daemon runs and no pi or omp session listens', t => {
  const result = cli(t, 'nearby', import.meta.dirname, '--quiet')
  assert.equal(result.status, 2, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('nearby prints no sessions and no failed checks when no managed daemon runs and live/ does not exist', t => {
  const result = cli(t, 'nearby', import.meta.dirname, '--session', CLAUDE_SESSION)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '{"sessions":[],"failed":[]}\n')
  assert.equal(result.stderr, '')
})

test('nearby reports the pi/omp check as failed when live/ is readable by other users, and --quiet exits 1', t => {
  const home = scratch(t)
  const live = join(home, 'state', 'claude-errands', 'live')
  mkdirSync(live, { recursive: true, mode: 0o755 })
  const uid = process.getuid?.()
  const result = cliIn(t, home, 'nearby', import.meta.dirname, '--session', CLAUDE_SESSION)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {
    sessions: [], failed: [{ check: 'pi/omp', reason: `${live} must be a directory owned by uid ${uid} with mode 700; it is a directory owned by uid ${uid} with mode 755` }],
  })
  const quiet = cliIn(t, home, 'nearby', import.meta.dirname, '--quiet')
  assert.equal(quiet.status, 1)
  assert.equal(quiet.stdout, '')
})

for (const agent of ['pi', 'omp']) {
  test(`send to a ${agent} session that is not open refuses before it writes a job record`, t => {
    const home = scratch(t)
    const repo = join(home, 'repo')
    mkdirSync(repo)
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-q', '--allow-empty', '-m', 'initial'])
    const brief = join(home, 'brief.md')
    writeFileSync(brief, ['# Job: refused', '## Worktree', repo, 'Branch: main', '', '## Allowed paths', '- src/**', '',
      '## Test command', '`true`', '', '## Rules', '', '## Work', 'Reply.', ''].join('\n'))
    const target = `${agent}:01a1c572-d7a3-74ae-83a7-a81395f4e714`
    const result = cliIn(t, home, 'send', brief, '--target', target)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `claude-errands: session ${target} has closed, so nothing would run this brief; pick a live session with: targets\n`)
    assert.equal(existsSync(join(home, 'state', 'claude-errands', 'jobs')), false)
  })
}

test('nearby --quiet reports a missing directory on stderr and exits 1', t => {
  const missing = join(import.meta.dirname, 'missing-directory')
  const result = cli(t, 'nearby', missing, '--quiet')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `claude-errands: ENOENT: no such file or directory, lstat '${missing}'\n`)
})

for (const args of [['targets'], ['send', 'brief.md'], ['wait', 'job-id'], ['abandon', 'job-id'], ['setup-pi']]) {
  for (const option of [['--quiet'], ['--session', CLAUDE_SESSION]]) {
    test(`${args[0]} rejects ${option[0]} with usage`, t => {
      const result = cli(t, ...args, ...option)
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, USAGE)
    })
  }
}

test('nearby takes exactly one of --session and --quiet, and a --session that is a Claude session id', t => {
  for (const options of [[], ['--quiet', '--session', CLAUDE_SESSION]]) {
    const result = cli(t, 'nearby', import.meta.dirname, ...options)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', USAGE])
  }
  const result = cli(t, 'nearby', import.meta.dirname, '--session', 'test-session')
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', 'claude-errands: --session "test-session" is not a Claude session id\n'])
})

test('settings reports distinguish pending and finished restores from an unchanged job', async () => {
  const { settingsReport } = await import('../src/cli.ts')
  const prior = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } } as const
  const applied = { ...prior, sandbox: { ...prior.sandbox, networkAccess: true } }
  assert.equal(settingsReport({ kind: 'unchanged', reason: 'Thread status is active.' }), 'Settings unchanged. Thread status is active.')
  assert.equal(settingsReport({ kind: 'widened', prior, applied, restoredAt: null }), 'Settings widened and not yet restored.')
  assert.equal(settingsReport({ kind: 'widened', prior, applied, restoredAt: '2026-10-01T00:00:00.000Z' }), 'Settings widened and restored.')
})

const canonical = 'errand-12345678-abcd-4567-89ab-0123456789ab'
const jobFile = (home: string, id: string, stored: string, outcome: object | null = null) => {
  const jobs = join(home, 'state', 'claude-errands', 'jobs')
  mkdirSync(jobs, { recursive: true })
  const file = join(jobs, id + '.json')
  writeFileSync(file, JSON.stringify({ id: stored, transport: 'codex', target: 'thread-a', worktree: '/work', outcome, delivery: 'sent' }))
  return file
}

for (const argument of [`./${canonical}`, canonical.toUpperCase(), canonical.replace('abcd', 'ABCD')]) {
  test(`abandon rejects job alias ${argument} before touching the record`, t => {
    const home = scratch(t)
    const file = jobFile(home, canonical, canonical)
    const bytes = readFileSync(file)
    const result = cliIn(t, home, 'abandon', argument)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: invalid job id "${argument}". Expected errand-<uuid> or relay-<uuid> with lowercase hexadecimal digits in 8-4-4-4-12 form.\n`])
    assert.deepEqual(readFileSync(file), bytes)
    assert.equal(existsSync(join(home, 'state', 'claude-errands', 'locks')), false)
  })
}

test('tell rejects a job id that is a path before reading a record', t => {
  const result = cli(t, 'tell', `../jobs/${canonical}`, 'Use 404.')
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: invalid job id "../jobs/${canonical}". Expected errand-<uuid> or relay-<uuid> with lowercase hexadecimal digits in 8-4-4-4-12 form.\n`])
})

test('wait and send take no text, only wait takes --seen, and only tell takes --answers or --follow-up, not both', t => {
  for (const args of [['wait', canonical, 'text'], ['send', 'brief.md', 'text'], ['abandon', canonical, '--seen', 'm1'], ['send', 'brief.md', '--follow-up'], ['wait', canonical, '--answers', 'm1'], ['tell', canonical, 'Use 404.', '--answers', 'm1', '--follow-up']]) {
    const result = cli(t, ...args)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', USAGE])
  }
})

test('a talk needs a repository, both commits or neither, and nothing to queue behind, an answer a thread and no commits, and only send takes their options', t => {
  const talk = ['send', 'question.md', '--talk']
  const answer = ['send', 'answer.md', '--answer', '--repo', '/work']
  for (const args of [talk, [...talk, '--repo', '/work', '--base', 'main'], [...talk, '--repo', '/work', '--head', 'main'], [...talk, '--repo', '/work', '--after', canonical],
    ['send', 'brief.md', '--repo', '/work'], ['send', 'brief.md', '--base', 'main', '--head', 'side'], ['wait', canonical, '--talk', '--repo', '/work'], ['targets', '--repo', '/work'],
    answer, ['send', 'answer.md', '--answer', '--target', 'thread-a'], ...[['--talk'], ['--base', 'main'], ['--head', 'main'], ['--base', 'main', '--head', 'side']].map(extra => [...answer, '--target', 'thread-a', ...extra]), [...answer, '--after', canonical],
    ['wait', canonical, '--answer', '--repo', '/work', '--target', 'thread-a']]) {
    const result = cli(t, ...args)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', USAGE], args.join(' '))
  }
})

test('listen takes one folder alone, and heard takes exactly a listener id, a process id and a message id', t => {
  for (const args of [['listen'], ['listen', '/work', '/other'], ['listen', '/work', '--quiet'], ['heard', '10-1', '20'], ['heard', '10-1', '20', 'd1', 'd2'], ['heard', '10-1', '20', 'd1', '--timeout', '5'], ['tell', canonical, 'Use 404.', 'd1']]) {
    const result = cli(t, ...args)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', USAGE], args.join(' '))
  }
  for (const [args, error] of [
    [['../jobs', '20', 'd1'], '"../jobs" is not a listener id'],
    [['10-1', '0', 'd1'], '"0" is not a process id'],
    [['10-1', '20', 'm1'], '"m1" is not the id of a message to a listener'],
  ] as const) {
    const result = cli(t, 'heard', ...args)
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: ${error}\n`])
  }
})

test('wait rejects a malformed relay id before reading a record', t => {
  const result = cli(t, 'wait', 'relay-123')
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', 'claude-errands: invalid job id "relay-123". Expected errand-<uuid> or relay-<uuid> with lowercase hexadecimal digits in 8-4-4-4-12 form.\n'])
})

test('wait rejects a relay record whose stored id differs from its filename', t => {
  const home = scratch(t)
  const requested = canonical.replace('errand-', 'relay-')
  jobFile(home, requested, canonical, { kind: 'abandoned', error: null, finalMessage: null, changes: null })
  const result = cliIn(t, home, 'wait', requested)
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `claude-errands: thread thread-a job ${requested} has stored id "${canonical}"\n`])
})
