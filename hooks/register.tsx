// ABOUTME: Polls `cli.ts nearby` for live Codex, pi and omp sessions working in or below this session's directory,
// ABOUTME: shows them at the right of the prompt footer, notifies when one waits for approval, asks Claude to plan the split, and
// ABOUTME: after Claude edits a project file asks it to send an idle session with no job from it a part an approved split has left.
// ABOUTME: It runs `cli.ts drain`, and tells Claude and the footer of each queued job drain took out of the queue without sending it.
// ABOUTME: It holds `cli.ts listen` as a child and hands Claude, as a prompt of the plugin's own, each message Codex sends from its pane.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, ProcessRunResult, Register, ToolCallResult } from 'claude-code'

import type { Agent, AgentSession, AgentsNearby, Check, CheckResult, DirectPrompt, DrainReport, LineSegment, NearbySession, StoppedJob, StoppedJobToTell } from '../types'
import { AGENTS, drawLine } from './line'

// The shape names what changed last: idle sessions carry this Claude session's jobs to them.
const nearby = atom({ plugin: 'claude-errands', key: 'agentsNearby' } as const, { kind: 'unpolled' }, { shape: 'jobs-from-claude' })
const told = atom({ plugin: 'claude-errands', key: 'agentsTold' } as const, null)
const reminded = atom({ plugin: 'claude-errands', key: 'reminded' } as const, {})
// The shape names what changed last: each job carries the agent its target id names.
const stopped = atom({ plugin: 'claude-errands', key: 'stoppedJobs' } as const, [], { shape: 'with-agent' })

// The footer's order of agents, and the send target each lists its sessions under: pi and omp ids carry a prefix.
const AGENT_ORDER: readonly Agent[] = ['codex', 'pi', 'omp']
const TARGET_ID: Record<Agent, { prefix: string; pattern: RegExp }> = {
  codex: { prefix: '', pattern: /^[0-9A-Za-z-]+$/ },
  // Each host's own session id rule, as src/agents.ts checks it.
  pi: { prefix: 'pi:', pattern: /^pi:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/ },
  omp: { prefix: 'omp:', pattern: /^omp:[A-Za-z0-9_-]{1,128}$/ },
}
// A failed check, 'all' when cli.ts nearby itself failed, which leaves every check's sessions unknown.
type Failure = { check: Check | 'all'; reason: string }
// What each failure is called: leading the footer's warning, within a sentence, and the sessions it leaves unknown.
const FAILURE_NAMES: Record<Failure['check'], { lead: string; name: string; sessions: string }> = {
  codex: { lead: 'Codex', name: 'Codex', sessions: 'Codex sessions' },
  'pi/omp': { lead: 'pi/omp', name: 'pi/omp', sessions: 'pi and omp sessions' },
  all: { lead: 'Agent', name: 'agent', sessions: 'sessions' },
}

const SEARCH_MS = 15_000
// A Codex session once found leaves the list only when Codex unloads its thread, minutes after it closes, so a faster check gains it nothing.
const FOUND_MS = 60_000
// While a session is busy the footer's status and elapsed time follow its turn closely.
const BUSY_MS = 5_000
const RUN_TIMEOUT_MS = 20_000
// The check before a reminder holds back the result of Claude's edit, so it is cut off sooner than the watch loop's.
const REMIND_TIMEOUT_MS = 8_000
// A drain may settle the job before a queued one, then take a baseline of the worktree before it sends that one: over 10 s in a
// large folder.
const DRAIN_TIMEOUT_MS = 120_000
const LISTEN_AGAIN_MS = 15_000
const HEARD_AGAIN_MS = 15_000
// A listener that ran this long was working before it failed.
const LISTEN_WORKED_MS = 60_000
// Characters that end a line or draw nothing: controls (C0, DEL, C1), format characters, U+2028 and U+2029.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const LABEL_MAX = 40
const REASON_MAX = 200
// A warning's text, a failed check's `<check> check failed: ` or the count of queued jobs drain stopped, then a reason, is at most one row
// of an 80-column terminal.
const FOOTER_FAILURE_MAX = 80

export const register: Register = on => {
  const submitted: Submitted = new Map()
  on('session.start', async ($, e, next) => {
    void recordLoaded($)
    void watch($)
    // Codex would find a claude -p or SDK session beside the one the person talks to, and ask the person which one it means.
    if (e.isInteractive) void listen($, submitted)

    return next(e)
  })

  // The agents line, each failed check, the queued jobs drain stopped that Claude has not been told of, and the button at the right
  // end of the prompt footer, before the footer the engine and other mods drew: a mod that anchors keys at that footer's right end
  // keeps them at the row's right end.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const state = await read($, nearby)
    const sessions = openSessions(state)
    const failures = failedChecks(state)
    const stoppedRow = stoppedWarning(await read($, stopped))
    if (sessions.length === 0 && failures.length === 0 && stoppedRow === null) return next(e)

    const footer = await next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const warnings = [
      ...failures.map(({ check, reason }) => {
        const lead = `${FAILURE_NAMES[check].lead} check failed: `
        return <Text key={`failed-${check}`} color="warning">{`${lead}${displayable(reason, FOOTER_FAILURE_MAX - lead.length)}`}</Text>
      }),
      ...(stoppedRow === null ? [] : [<Text key="stopped-jobs" color="warning">{stoppedRow}</Text>]),
    ]
    if (sessions.length === 0) {
      return (
        <Box flexDirection="row" justifyContent="flex-end" gap={2}>
          {warnings}
          {footer}
        </Box>
      )
    }

    const button = handOffButton(sessions)
    const segments = lineSegments(sessions)
    const now = await $.clock.now()
    // The terminal and the desktop, the only surfaces that raise SessionMode, both draw a Client.
    const line = segments.some(segment => segment.kind === 'spinner' || segment.kind === 'elapsed')
      ? h('Client', { key: 'sessions', module: './sessions.tsx', props: { segments, now } })
      : drawLine(Text, segments, null, now)

    return (
      <Box flexDirection="row" justifyContent="flex-end" gap={2}>
        {line}
        {warnings}
        <Button key="hand-off" label={button.label} onPress={() => handOff($, button.name, sessions)}>
          <Text color={button.color}>{button.label}</Text>
        </Button>
        {footer}
      </Box>
    )
  })

  // The task skips whyNotSendable, as it reaches Claude as this command's prompt and never as the person's own, so a leading / or ! runs nothing.
  on('skill.prompt', { skill: 'claude-errands:work-with-codex' }, async ($, e) => ({ text: commandPrompt(await read($, nearby), e.text.trim()) }))

  // Claude learns of agent sessions beside a prompt, and only when they change: a system-prompt section
  // would change the cached prefix of the whole conversation each time a session opened or closed. The queued jobs drain stopped
  // that Claude has not been told of go beside the note, as drain runs while Claude is idle and the next event is often a prompt. A
  // slash command leaves the note and the jobs for a later prompt, and the jobs for a tool call too: it may run without reaching Claude.
  // The jobs are claimed before the prompt goes in, so a tool call of a running turn that ends meanwhile does not tell them too.
  on('prompt.submit', async ($, e, next) => {
    const change = e.command === undefined ? await changeForClaude($) : null
    const untold = e.command === undefined ? await claimStopped($) : []
    const lines = [...(change === null ? [] : [change.note]), ...untold.map(stoppedLine)]
    if (lines.length === 0) return next(e)
    const result = await next({ ...e, context: [...(e.context ?? []), ...lines] }).catch(async (error: unknown) => {
      await returnStopped($, untold)
      throw error
    })
    // A prompt that did not enter told Claude nothing, so the note and the jobs go with the next one.
    if (result.drop === undefined) {
      if (change !== null) await update($, told, () => change.told)
    } else await returnStopped($, untold)
    return result
  })

  // Claude learns of each queued job drain stopped from a line after the result of its next tool call. A matcher-less hook never
  // hears Code Mode's own REPL call, only every other tool and each call a script makes, so both hooks carry the lines. Under Code
  // Mode Claude calls every other tool from a script, and Claude Code drops the hook messages of one script's calls past its cap, so
  // once the REPL hook has heard Claude's call the lines go after a REPL call's result alone. It hears the call before the script runs.
  let isCodeMode = false
  on('tool.call', { tool: 'REPL' }, async ($, e, next) => {
    const isClaudes = e.agentId === undefined && next.origin.plugin === 'engine'
    if (isClaudes) isCodeMode = true
    return tellStopped($, await next(e), isClaudes)
  })
  on('tool.call', async ($, e, next) => tellStopped($, await next(e), e.agentId === undefined && next.origin.plugin === 'engine' && !isCodeMode))

  // After Claude's own edit of a project file, a line after the edit's result asks it to send each idle session with no job from
  // it the part a split the person approved has left for it, if any. The edit runs whatever comes of this. An edit by a subagent,
  // which cannot send, another plugin's own call of the tool, whose added lines Claude never reads, and one that was refused or
  // failed bring no reminder.
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || next.origin.plugin !== 'engine' || ran.deny !== undefined || ran.isError === true) return ran
    if (!isProjectFile(await $.session.root(), e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path)) return ran
    const reminders = await remind($)
    return reminders.length === 0 ? ran : { ...ran, context: [...(ran.context ?? []), ...reminders] }
  })

  // After /clear or a compaction of the main conversation Claude no longer has the note, so it is given again. After /clear it
  // no longer has its reminders either.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, told, () => null)
      await update($, reminded, () => ({}))
    }
    return next(e)
  })
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && !('skip' in result && result.skip !== undefined)) await update($, told, () => null)
    return result
  })
}

// Runs cli.ts loaded, which records this plugin folder's version and git commit under Claude's pid, so a shell can tell which copy
// of the mod a running Claude Code loaded. A failure is logged; the footer works without the record.
async function recordLoaded($: EngineInterface) {
  const failed = await runToRecord($, ['loaded'])
  if (failed !== null) $.ui.log(`could not record the loaded copy: ${failed}`)
}

// Runs a cli.ts command that records something and prints nothing. Returns why it failed, or null.
function runToRecord($: EngineInterface, args: readonly [command: string, ...rest: string[]]): Promise<string | null> {
  return $.process.run(['node', `${$.plugin.root}/src/cli.ts`, ...args], { cwd: $.plugin.root, timeoutMs: RUN_TIMEOUT_MS }).then(
    (ran: ProcessRunResult) => {
      if (ran.exitCode === 0) return null
      const firstLine = ran.stderr.split('\n')[0]?.trim()
      return firstLine ? withoutPrefix(firstLine) : `cli.ts ${args[0]} exited ${ran.exitCode} with nothing on stderr`
    },
    (error: unknown) => withoutPrefix(message(error)),
  )
}

// A message from a Codex pane this load has submitted. readerPid: the listener process that printed it last, the only one that can mark
// it heard. stage: entering until the submit has settled, and for good when the message was dropped; marking while cli.ts heard runs or
// waits to run again; marked once it has worked.
type SubmittedMessage = { listener: string; id: string; readerPid: number; stage: 'entering' | 'marking' | 'marked' }
// By listener and message id.
type Submitted = Map<string, SubmittedMessage>

// Holds cli.ts listen for the session's life and starts it again after it failed. It is not started again once it ended by itself:
// another took its place, this Claude is a teammate in a pane of its own, or Claude Code is ending. reported is the failure the one
// before it logged, null when that one worked: a listener that keeps failing the same way is logged once.
async function listen($: EngineInterface, submitted: Submitted, reported: string | null = null) {
  const startedAt = await $.clock.now()
  const { failed, hasPrinted } = await runListener($, submitted)
  if (failed === null) return
  const hasWorked = hasPrinted || (await $.clock.now()) - startedAt >= LISTEN_WORKED_MS
  if (hasWorked || failed !== reported) $.ui.log(`the listener for messages from Codex panes stopped: ${failed}`)
  $.clock.after(LISTEN_AGAIN_MS, () => void listen($, submitted, failed))
}

// Runs cli.ts listen to its end and submits each message it prints. Returns why it failed, null when it exited 0, and whether it
// printed a message.
async function runListener($: EngineInterface, submitted: Submitted): Promise<{ failed: string | null; hasPrinted: boolean }> {
  const partial = { stdout: '', stderr: '' }
  let lastError = ''
  let hasPrinted = false
  try {
    const child = $.process.spawn({ argv: ['node', `${$.plugin.root}/src/cli.ts`, 'listen', await $.session.root()], cwd: $.plugin.root })
    for await (const { stream, text } of child) {
      // A piece ends where the child's write did, so a line is whole only at its line break.
      const lines = (partial[stream] + text).split('\n')
      partial[stream] = lines.pop() ?? ''
      for (const line of lines) {
        if (stream === 'stderr') {
          lastError = line.trim() || lastError
          continue
        }
        const printed = parseDirectPrompt(line)
        if (typeof printed === 'string') $.ui.log(`cli.ts listen printed ${printed}`)
        else {
          hasPrinted = true
          void submitDirect($, submitted, printed)
        }
      }
    }
    const { code, signal } = await child.result
    if (code === 0) return { failed: null, hasPrinted }
    const reason = withoutPrefix(partial.stderr.trim() || lastError)
    return { failed: reason || (signal === null ? `cli.ts listen exited ${code} with nothing on stderr` : `${signal} ended cli.ts listen`), hasPrinted }
  } catch (error) {
    return { failed: withoutPrefix(message(error)), hasPrinted }
  }
}

const DIRECT_KEYS = ['listener', 'readerPid', 'id', 'prompt']

// One line of cli.ts listen: exactly its four keys, each of its own form, or what it printed in place of that.
function parseDirectPrompt(line: string): DirectPrompt | string {
  let item: unknown
  try {
    item = JSON.parse(line)
  } catch {
    return `something other than JSON: ${JSON.stringify(line.slice(0, 80))}`
  }
  const noMessage = 'a line that is no message:'
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return `${noMessage} ${JSON.stringify(item)} is not an object`
  const keys = Object.keys(item)
  if (keys.length !== DIRECT_KEYS.length || !DIRECT_KEYS.every(key => keys.includes(key))) return `${noMessage} keys ${JSON.stringify(keys)} are not listener, readerPid, id and prompt`
  const listener = 'listener' in item ? item.listener : undefined
  const readerPid = 'readerPid' in item ? item.readerPid : undefined
  const id = 'id' in item ? item.id : undefined
  const prompt = 'prompt' in item ? item.prompt : undefined
  // These three go back to cli.ts as arguments.
  if (typeof listener !== 'string' || !/^[1-9]\d*-\d+$/.test(listener)) return `${noMessage} listener ${JSON.stringify(listener)} is no listener id`
  if (typeof readerPid !== 'number' || !Number.isSafeInteger(readerPid) || readerPid <= 0) return `${noMessage} readerPid ${JSON.stringify(readerPid)} is no process id`
  if (typeof id !== 'string' || !/^d[1-9]\d*$/.test(id)) return `${noMessage} id ${JSON.stringify(id)} is no message id`
  if (typeof prompt !== 'string' || prompt === '') return `${noMessage} prompt ${JSON.stringify(prompt)} is no text`
  return { listener, readerPid, id, prompt }
}

// Submits a message from a Codex pane as the plugin's own words, never the person's, into the running turn or as a turn of its own, and
// marks it heard once it has entered. One that did not enter stays unheard, so the next load is given it again. A listener started
// again prints each unheard message once more: one this load has submitted is not submitted again, only marked for the new listener.
async function submitDirect($: EngineInterface, submitted: Submitted, { listener, readerPid, id, prompt }: DirectPrompt) {
  const key = `${listener} ${id}`
  const known = submitted.get(key)
  if (known !== undefined) {
    known.readerPid = readerPid
    if (known.stage === 'marked') await markHeard($, known)
    return
  }
  const entry: SubmittedMessage = { listener, id, readerPid, stage: 'entering' }
  submitted.set(key, entry)
  const refused = await $.prompt.submit({ text: prompt, wait: false }).then(
    result => result.drop ?? null,
    (error: unknown) => withoutPrefix(message(error)),
  )
  if (refused !== null) {
    $.ui.log(`message ${id} from a Codex pane did not reach Claude: ${refused}`)
    return
  }
  await markHeard($, entry)
}

// Runs cli.ts heard for a message that has entered, and again every 15 s until it works. Until then a reload hands Claude the message
// a second time. reported is the failure the run before it logged, null for none: the same one is logged once.
async function markHeard($: EngineInterface, entry: SubmittedMessage, reported: string | null = null) {
  entry.stage = 'marking'
  const { listener, id, readerPid } = entry
  const failed = await runToRecord($, ['heard', listener, String(readerPid), id])
  if (failed !== null) {
    if (failed !== reported) $.ui.log(`message ${id} from a Codex pane reached Claude, but could not be marked heard: ${failed}`)
    $.clock.after(HEARD_AGAIN_MS, () => void markHeard($, entry, failed))
    return
  }
  // cli.ts heard exits 0 and marks nothing for a listener that another has replaced meanwhile.
  if (entry.readerPid !== readerPid) return markHeard($, entry)
  entry.stage = 'marked'
}

// reported is the failure the drain before this one logged, null when it worked: a drain that keeps failing the same way is logged
// once, not at every check.
async function watch($: EngineInterface, reported: string | null = null) {
  const found = await poll($)
  const drained = await drain($, reported)
  $.clock.after(nextCheckMs(found, drained.queued), () => void watch($, drained.failed))
}

function nextCheckMs(found: AgentsNearby, queued: number): number {
  // A queued job goes out within one short check of the job before it ending.
  if (queued > 0) return BUSY_MS
  const sessions = openSessions(found)
  if (sessions.some(session => session.status !== 'idle')) return BUSY_MS
  if (found.kind === 'checked' && sessions.length === 0 && failedChecks(found).length === 0) return SEARCH_MS
  return FOUND_MS
}

async function poll($: EngineInterface): Promise<AgentsNearby> {
  const found = await check($, RUN_TIMEOUT_MS).catch((error: unknown): Found => ({ kind: 'failed', reason: withoutPrefix(message(error)) }))
  const now = await $.clock.now()
  return (await record($, found, now)) ?? afterCheck(found, { kind: 'unpolled' }, now)
}

// The state after a check that found `found`. A busy session keeps from previous, the state before, when a check first saw it busy.
function afterCheck(found: Found, previous: AgentsNearby, now: number): AgentsNearby {
  return found.kind === 'failed'
    ? found
    : {
        kind: 'checked',
        codex: tracked(found.codex, previous.kind === 'checked' ? previous.codex : null, now),
        piOmp: tracked(found.piOmp, previous.kind === 'checked' ? previous.piOmp : null, now),
      }
}

// Records what a check found and notifies of the sessions that started waiting for approval; null when it could not be recorded.
async function record($: EngineInterface, found: Found, now: number): Promise<AgentsNearby | null> {
  // Compared with the value this write replaces, as update hands it to the change on every try.
  let waiting: Labelled[] = []
  const recorded = await update($, nearby, previous => {
    const next = afterCheck(found, previous, now)
    waiting = newlyWaiting(previous, next)
    return next
  }).catch((error: unknown) => {
    $.ui.log(`could not record the agent check: ${withoutPrefix(message(error))}`)
    return null
  })
  if (recorded === null) return null
  for (const agent of AGENT_ORDER) {
    const own = waiting.filter(({ session }) => session.agent === agent)
    if (own.length > 0) await notifyWaiting($, agent, own)
  }
  return recorded
}

// The sessions of next that wait for approval and, in previous, were absent or had another status, with the
// footer's labels. A check that names no sessions (unpolled, failed) has every one of its sessions absent.
function newlyWaiting(previous: AgentsNearby, next: AgentsNearby): Labelled[] {
  const before = new Map(openSessions(previous).map(session => [session.id, session.status]))
  return groups(openSessions(next))
    .flatMap(({ sessions }) => labelled(sessions))
    .filter(({ session }) => session.status === 'needsApproval' && before.get(session.id) !== 'needsApproval')
}

// One notification for the sessions of one agent that started waiting in the same check.
async function notifyWaiting($: EngineInterface, agent: Agent, waiting: Labelled[]) {
  const title = `${AGENTS[agent].name} needs approval`
  const body = waiting.map(({ session, label }) => `${label} (${displayable(session.relativeCwd, LABEL_MAX)})`).join(', ')
  const sent = await $.ui.notify(body, { title }).catch((error: unknown) => {
    $.ui.log(`could not notify that ${title}: ${withoutPrefix(message(error))}`)
    return null
  })
  // With notifications off, no terminal to show them, or a notification that failed, the person still learns it in the app.
  if (sent === null || !sent.isSent) $.ui.toast(`claude-errands: ${title}: ${body}`)
}

// Runs cli.ts drain, which sends each of this Claude's queued jobs once the job before it ends completed and clean, and returns
// how many it still holds. The jobs it took out of the queue without sending join the ones Claude has not been told of, in one
// update; a job already there stays once. A failed drain counts none, so the checks keep their pace, and is logged unless its
// reason is reported, the one the drain before it logged. Returns the queued count and the reason this drain failed, if it did.
async function drain($: EngineInterface, reported: string | null): Promise<{ queued: number; failed: string | null }> {
  const drained = await $.process
    .run(['node', `${$.plugin.root}/src/cli.ts`, 'drain'], { cwd: $.plugin.root, timeoutMs: DRAIN_TIMEOUT_MS })
    .then(parseDrain, (error: unknown) => ({ failed: withoutPrefix(message(error)) }))
  if ('failed' in drained) {
    if (drained.failed !== reported) $.ui.log(`drain failed: ${drained.failed}`)
    return { queued: 0, failed: drained.failed }
  }
  if (drained.stopped.length > 0) {
    await update($, stopped, previous => drained.stopped.reduce((untold, job) => (untold.some(known => known.id === job.id) ? untold : [...untold, job]), previous)).catch(
      (error: unknown) => $.ui.log(`could not record the queued jobs drain stopped: ${withoutPrefix(message(error))}`),
    )
  }
  return { queued: drained.queued, failed: null }
}

// cli.ts drain's report as the mod keeps it: each stopped job with the agent its target id names.
type Drained = Omit<DrainReport, 'stopped'> & { stopped: StoppedJobToTell[] }

// cli.ts drain's `{"queued": <count>, "stopped": [<job>, ...]}`, or why it printed something else. A report holding one job that is
// not as drain prints it fails whole, so none of its jobs is kept.
function parseDrain(ran: ProcessRunResult): Drained | { failed: string } {
  if (ran.exitCode !== 0) {
    const firstLine = ran.stderr.split('\n')[0]?.trim()
    return { failed: firstLine ? withoutPrefix(firstLine) : `cli.ts drain exited ${ran.exitCode} with nothing on stderr` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(ran.stdout)
  } catch {
    return { failed: `cli.ts drain printed something other than JSON: ${JSON.stringify(ran.stdout.slice(0, 80))}` }
  }
  const notReport = { failed: `cli.ts drain printed ${JSON.stringify(ran.stdout.trim().slice(0, 80))}, not {"queued": <count>, "stopped": [<job>, ...]}` }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 2) return notReport
  const queued = 'queued' in parsed ? parsed.queued : undefined
  const listed = 'stopped' in parsed ? parsed.stopped : undefined
  if (typeof queued !== 'number' || !Number.isSafeInteger(queued) || queued < 0 || !Array.isArray(listed)) return notReport
  const jobs: StoppedJobToTell[] = []
  for (const [index, item] of listed.entries()) {
    const job = parseStoppedJob(item)
    if (typeof job === 'string') return { failed: `cli.ts drain stopped job ${index}: ${job}` }
    jobs.push(job)
  }
  return { queued, stopped: jobs }
}

const STOPPED_KEYS = ['id', 'target', 'after', 'briefPath', 'kind', 'reason']
// A job id as cli.ts checks it: errand- or relay- and a lowercase UUID.
const JOB_ID = /^(?:errand|relay)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// One job of drain's report: exactly its six keys, each a string, of one of the three kinds, with a job id, to a target id of an
// agent's form, with the agent that form names.
function parseStoppedJob(item: unknown): StoppedJobToTell | string {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return `${JSON.stringify(item)} is not an object`
  const keys = Object.keys(item)
  if (keys.length !== STOPPED_KEYS.length || !STOPPED_KEYS.every(key => keys.includes(key))) return `keys ${JSON.stringify(keys)} are not id, target, after, briefPath, kind and reason`
  const id = 'id' in item ? item.id : undefined
  const target = 'target' in item ? item.target : undefined
  const after = 'after' in item ? item.after : undefined
  const briefPath = 'briefPath' in item ? item.briefPath : undefined
  const kind = 'kind' in item ? item.kind : undefined
  const reason = 'reason' in item ? item.reason : undefined
  // The id and target reach Claude's line unquoted.
  if (typeof id !== 'string' || !JOB_ID.test(id)) return `id ${JSON.stringify(id)} is no job id`
  // The target names the agent the line gives.
  const agent = typeof target === 'string' ? agentOf(target) : undefined
  if (typeof target !== 'string' || agent === undefined) return `target ${JSON.stringify(target)} is no agent's target id`
  if (typeof after !== 'string') return `after ${JSON.stringify(after)} is not a string`
  if (typeof briefPath !== 'string') return `briefPath ${JSON.stringify(briefPath)} is not a string`
  if (kind !== 'cancelled' && kind !== 'refused' && kind !== 'unknown') return `kind ${JSON.stringify(kind)} is not cancelled, refused or unknown`
  if (typeof reason !== 'string') return `reason ${JSON.stringify(reason)} is not a string`
  const job: StoppedJob = { id, target, after, briefPath, kind, reason }
  return { ...job, agent }
}

// A tool call's result with a line after it for each queued job drain stopped, when the call is Claude's own: in the main
// conversation and raised by the engine. A subagent's call, another plugin's own call, whose added lines Claude never reads, and a
// refused one leave the jobs for the next call; a call that failed still reaches Claude, so it carries them. The jobs are claimed in
// one update that empties the list, so two calls that end together tell each job once.
async function tellStopped<R extends ToolCallResult>($: EngineInterface, ran: R, isClaudes: boolean): Promise<R> {
  if (!isClaudes || ran.deny !== undefined) return ran
  const claimed = await claimStopped($)
  if (claimed.length === 0) return ran
  return { ...ran, context: [...(ran.context ?? []), ...claimed.map(stoppedLine)] }
}

// Takes every queued job drain stopped that Claude has not been told of, in one update that empties the list, so of two hooks that
// claim at once only one gets them. A failed update is logged and takes none.
async function claimStopped($: EngineInterface): Promise<StoppedJobToTell[]> {
  if ((await read($, stopped)).length === 0) return []
  // Taken from the value this write replaces, as update hands it to the change on every try.
  let claimed: StoppedJobToTell[] = []
  return update($, stopped, previous => {
    claimed = previous
    return []
  }).then(
    () => claimed,
    (error: unknown) => {
      $.ui.log(`could not take the queued jobs drain stopped to tell Claude: ${withoutPrefix(message(error))}`)
      return []
    },
  )
}

// Puts back the jobs a prompt claimed and did not tell, ahead of any a drain stopped meanwhile.
async function returnStopped($: EngineInterface, jobs: readonly StoppedJobToTell[]): Promise<void> {
  if (jobs.length === 0) return
  await update($, stopped, previous => [...jobs, ...previous.filter(job => !jobs.some(back => back.id === job.id))])
}

// What Claude reads of a queued job drain stopped. The reason is another agent's text, so it is cut to one line and quoted; the
// brief path is quoted, as a file name may hold any character.
function stoppedLine(job: StoppedJobToTell): string {
  const lead = `Queued job ${job.id} to ${AGENTS[job.agent].name} session ${job.target}`
  const reason = quoted(displayable(job.reason, REASON_MAX))
  const sendAgain = `Fix the cause and send its brief ${quoted(job.briefPath)} again with the claude-errands:send skill, or tell the user in one line why not.`
  switch (job.kind) {
    case 'cancelled':
      return `${lead} was cancelled, not sent: ${reason}. Jobs queued behind it are cancelled in turn. ${sendAgain}`
    case 'refused':
      return `${lead} could not be sent: ${reason}. ${sendAgain}`
    case 'unknown':
      return `${lead} may not have reached it: ${reason}. Check it with wait before you send its brief again.`
  }
}

// The footer's warning for the queued jobs drain stopped that Claude has not been told of: how many, and the oldest one's reason;
// null for none.
function stoppedWarning(jobs: readonly StoppedJob[]): string | null {
  const [oldest] = jobs
  if (oldest === undefined) return null
  const lead = jobs.length === 1 ? '1 queued job stopped: ' : `${jobs.length} queued jobs stopped: `
  return `${lead}${displayable(oldest.reason, FOOTER_FAILURE_MAX - lead.length)}`
}

// A file Claude builds the project in: under the project root, with no folder or file name below it that starts with a dot, as
// .cs/, .claude/ and .git/ do. The file tools take absolute paths.
function isProjectFile(root: string, path: string): boolean {
  const prefix = root.endsWith('/') ? root : `${root}/`
  return path.startsWith(prefix) && path.slice(prefix.length).split('/').every(part => !part.startsWith('.'))
}

type IdleSession = Extract<NearbySession, { status: 'idle' }>

// The open sessions a reminder is due for: idle, with no open job from this Claude session, and not reminded at their newest one.
function dueSessions(state: AgentsNearby, given: Record<string, string | null>): IdleSession[] {
  return openSessions(state).filter((session): session is IdleSession =>
    session.status === 'idle' && session.jobs.open === 0 && !(Object.hasOwn(given, session.id) && given[session.id] === session.jobs.last))
}

// The reminders to give beside an edit, one line per due session. A fresh check confirms the sessions due and is recorded as
// poll records one, a check that failed for one agent included: only the other agent's sessions can then be due. The sessions
// are claimed in one update, so of edits made at once only one reminds of each. A fresh run of cli.ts nearby that fails
// reminds of nothing and leaves the footer and Claude's note as they were.
async function remind($: EngineInterface): Promise<string[]> {
  if (dueSessions(await read($, nearby), await read($, reminded)).length === 0) return []
  const found = await check($, REMIND_TIMEOUT_MS).catch((error: unknown): Found => ({ kind: 'failed', reason: withoutPrefix(message(error)) }))
  if (found.kind === 'failed') {
    $.ui.log(`no reminder to send an idle session its next part, as the agent check failed: ${found.reason}`)
    return []
  }
  const recorded = await record($, found, await $.clock.now())
  if (recorded === null) return []
  // Compared with the value this write replaces, as update hands it to the change on every try.
  let claimed: IdleSession[] = []
  const isClaimed = await update($, reminded, previous => {
    claimed = dueSessions(recorded, previous)
    return { ...previous, ...Object.fromEntries(claimed.map(session => [session.id, session.jobs.last])) }
  }).then(
    () => true,
    (error: unknown) => {
      $.ui.log(`could not record a reminder: ${withoutPrefix(message(error))}`)
      return false
    },
  )
  if (!isClaimed) return []
  return claimed.map(
    session => `${AGENTS[session.agent].name} session ${session.id} in ${quoted(session.cwd)} is idle with no job from you. If the split the person approved has a part left for it, send that part with the claude-errands:send skill. If not, say so in one line and go on: invent no part, and share nothing the person has not approved.`,
  )
}

// What one cli.ts nearby run found, before the mod tracks when each busy session's turn began.
type CheckFound<A extends Agent> = { kind: 'listed'; sessions: AgentSession<A>[] } | { kind: 'failed'; reason: string }
type Found = { kind: 'checked'; codex: CheckFound<'codex'>; piOmp: CheckFound<'pi' | 'omp'> } | { kind: 'failed'; reason: string }

async function check($: EngineInterface, timeoutMs: number): Promise<Found> {
  // The project root, not the shell's directory: a `cd` into a subfolder must not hide sessions here.
  const root = await $.session.root()
  // From the plugin's folder, as the engine's default is wherever Claude's shell stands, a directory that may have been removed.
  const ran = await $.process.run(['node', `${$.plugin.root}/src/cli.ts`, 'nearby', root, '--session', await $.session.id()], { cwd: $.plugin.root, timeoutMs })
  if (ran.exitCode !== 0) {
    const firstLine = ran.stderr.split('\n')[0]?.trim()
    return { kind: 'failed', reason: firstLine ? withoutPrefix(firstLine) : `cli.ts nearby exited ${ran.exitCode} with nothing on stderr` }
  }

  return parseNearby(ran.stdout)
}

// cli.ts nearby's `{ sessions, failed }`: each session goes to the check that lists its agent, and a check
// named in failed lists none, as its sessions are unknown.
function parseNearby(stdout: string): Found {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { kind: 'failed', reason: `cli.ts nearby printed something other than JSON: ${JSON.stringify(stdout.slice(0, 80))}` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'failed', reason: `cli.ts nearby printed JSON that is not an object: ${stdout.slice(0, 80)}` }
  const listedSessions = 'sessions' in parsed ? parsed.sessions : undefined
  const listedFailed = 'failed' in parsed ? parsed.failed : undefined
  if (!Array.isArray(listedSessions)) return { kind: 'failed', reason: `cli.ts nearby printed sessions ${JSON.stringify(listedSessions)?.slice(0, 80)}, not an array` }
  if (!Array.isArray(listedFailed)) return { kind: 'failed', reason: `cli.ts nearby printed failed ${JSON.stringify(listedFailed)?.slice(0, 80)}, not an array` }

  const failed = new Map<Check, string>()
  for (const [index, item] of listedFailed.entries()) {
    const failure = parseFailure(item)
    if (typeof failure === 'string') return { kind: 'failed', reason: `cli.ts nearby failed ${index}: ${failure}` }
    if (failed.has(failure.check)) return { kind: 'failed', reason: `cli.ts nearby failed ${index}: check ${JSON.stringify(failure.check)} is listed twice` }
    failed.set(failure.check, failure.reason)
  }

  const codex: AgentSession<'codex'>[] = []
  const piOmp: AgentSession<'pi' | 'omp'>[] = []
  const ids = new Set<string>()
  for (const [index, item] of listedSessions.entries()) {
    const session = parseSession(item)
    if (typeof session === 'string') return { kind: 'failed', reason: `cli.ts nearby session ${index}: ${session}` }
    if (ids.has(session.id)) return { kind: 'failed', reason: `cli.ts nearby session ${index}: id ${JSON.stringify(session.id)} is listed twice` }
    ids.add(session.id)
    const check = checkOf(session.agent)
    if (failed.has(check)) return { kind: 'failed', reason: `cli.ts nearby session ${index}: its ${check} check is listed as failed` }
    const agent = session.agent
    if (agent === 'codex') codex.push({ ...session, agent })
    else piOmp.push({ ...session, agent })
  }

  const result = <A extends Agent>(check: Check, sessions: AgentSession<A>[]): CheckFound<A> => {
    const reason = failed.get(check)
    return reason === undefined ? { kind: 'listed', sessions } : { kind: 'failed', reason }
  }
  return { kind: 'checked', codex: result('codex', codex), piOmp: result('pi/omp', piOmp) }
}

function parseFailure(item: unknown): { check: Check; reason: string } | string {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return `${JSON.stringify(item)} is not an object`
  const check = 'check' in item ? item.check : undefined
  const reason = 'reason' in item ? item.reason : undefined
  if (check !== 'codex' && check !== 'pi/omp') return `check ${JSON.stringify(check)} is not codex or pi/omp`
  if (typeof reason !== 'string') return `reason ${JSON.stringify(reason)} is not a string`
  return { check, reason }
}

// One check's sessions as the mod keeps them, sorted by id, each busy one with when its turn began: its
// turnStartedAt, else when a check first saw it busy, which holds until a check sees it idle.
function tracked<A extends Agent>(found: CheckFound<A>, previous: CheckResult<A> | null, now: number): CheckResult<A> {
  if (found.kind === 'failed') return found
  const seen = new Map((previous?.kind === 'listed' ? previous.sessions : []).flatMap(session => (session.status === 'idle' ? [] : [[session.id, session.busySince] as const])))

  return {
    kind: 'listed',
    sessions: found.sessions
      .map((session): NearbySession<A> => {
        const { agent, id, name, cwd, relativeCwd } = session
        return session.status === 'idle'
          ? { agent, id, name, cwd, relativeCwd, status: session.status, jobs: session.jobs }
          : { agent, id, name, cwd, relativeCwd, status: session.status, busySince: session.turnStartedAt === null ? (seen.get(id) ?? now) : Date.parse(session.turnStartedAt) }
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }
}

function parseSession(item: unknown): AgentSession | string {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return `${JSON.stringify(item)} is not an object`
  const agent = 'agent' in item ? item.agent : undefined
  const id = 'id' in item ? item.id : undefined
  const name = 'name' in item ? item.name : undefined
  const cwd = 'cwd' in item ? item.cwd : undefined
  const relativeCwd = 'relativeCwd' in item ? item.relativeCwd : undefined
  if (agent !== 'codex' && agent !== 'pi' && agent !== 'omp') return `agent ${JSON.stringify(agent)} is not codex, pi or omp`
  // The id reaches Claude's note and the planning prompt unquoted, so it must be a target id of this agent's form.
  if (typeof id !== 'string' || !TARGET_ID[agent].pattern.test(id)) return `id ${JSON.stringify(id)} is not a target id for ${agent}`
  if (name !== null && typeof name !== 'string') return `name ${JSON.stringify(name)} is neither a string nor null`
  if (typeof cwd !== 'string') return `cwd ${JSON.stringify(cwd)} is not a string`
  if (typeof relativeCwd !== 'string') return `relativeCwd ${JSON.stringify(relativeCwd)} is not a string`
  const status = 'status' in item ? item.status : undefined
  const turnStartedAt = 'turnStartedAt' in item ? item.turnStartedAt : undefined
  if (status !== 'idle' && status !== 'working' && status !== 'needsApproval') return `status ${JSON.stringify(status)} is not idle, working or needsApproval`
  if (turnStartedAt !== null && !isIsoTime(turnStartedAt)) return `turnStartedAt ${JSON.stringify(turnStartedAt)} is neither an ISO 8601 time nor null`
  if (status === 'idle' && turnStartedAt !== null) return `turnStartedAt ${JSON.stringify(turnStartedAt)} is set, but the session is idle`
  const jobs = 'jobs' in item ? item.jobs : undefined
  if (status !== 'idle') {
    if (jobs !== null) return `jobs ${JSON.stringify(jobs)} is not null, but the session is ${status}`
    return { agent, id, name, cwd, relativeCwd, status, turnStartedAt }
  }
  if (typeof jobs !== 'object' || jobs === null || Array.isArray(jobs)) return `jobs ${JSON.stringify(jobs)} is not an object, but the session is idle`
  const open = 'open' in jobs ? jobs.open : undefined
  const last = 'last' in jobs ? jobs.last : undefined
  if (typeof open !== 'number' || !Number.isSafeInteger(open) || open < 0) return `jobs.open ${JSON.stringify(open)} is not a count`
  if (last !== null && typeof last !== 'string') return `jobs.last ${JSON.stringify(last)} is neither a string nor null`

  return { agent, id, name, cwd, relativeCwd, status, turnStartedAt: null, jobs: { open, last } }
}

function checkOf(agent: Agent): Check {
  return agent === 'codex' ? 'codex' : 'pi/omp'
}

// The sessions every check listed, in the footer's order: by agent, then by id.
function openSessions(state: AgentsNearby): NearbySession[] {
  if (state.kind !== 'checked') return []
  const sessions: NearbySession[] = [...(state.codex.kind === 'listed' ? state.codex.sessions : []), ...(state.piOmp.kind === 'listed' ? state.piOmp.sessions : [])]
  return groups(sessions).flatMap(group => group.sessions)
}

// Each failed check; cli.ts nearby failing whole is one failure for all of them.
function failedChecks(state: AgentsNearby): Failure[] {
  if (state.kind === 'failed') return [{ check: 'all', reason: state.reason }]
  return checkResults(state).flatMap(([check, result]) => (result.kind === 'failed' ? [{ check, reason: result.reason }] : []))
}

// Each check's own result, none before the first check or when cli.ts nearby itself failed.
function checkResults(state: AgentsNearby): [Check, CheckResult<Agent>][] {
  return state.kind === 'checked' ? [['codex', state.codex], ['pi/omp', state.piOmp]] : []
}

// The sessions of each agent that has any, in the footer's order of agents.
function groups(sessions: NearbySession[]): { agent: Agent; sessions: NearbySession[] }[] {
  return AGENT_ORDER.flatMap(agent => {
    const own = sessions.filter(session => session.agent === agent).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return own.length === 0 ? [] : [{ agent, sessions: own }]
  })
}

// A date and time with its offset: without one, Date.parse would read it in this machine's zone.
function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value))
}

type Labelled = { session: NearbySession; label: string }

// Each session of one agent with the label the footer shows: its name, or the start of its id after the agent's
// prefix when it has none. Labels that come out equal get the end of the id, so two sessions never read the same.
function labelled(sessions: NearbySession[]): Labelled[] {
  const based = sessions.map(session => ({
    session,
    base: (session.name === null ? '' : displayable(session.name, LABEL_MAX)) || session.id.slice(TARGET_ID[session.agent].prefix.length).slice(0, 8),
  }))
  return based.map(({ session, base }) => ({
    session,
    label: based.filter(other => other.base === base).length > 1 ? `${base} ${session.id.slice(-8)}` : base,
  }))
}

// The footer's agents line: for each agent, its name, then each session's label, folder and status, a spinner
// and the elapsed time for a working one.
function lineSegments(sessions: NearbySession[]): LineSegment[] {
  return groups(sessions).flatMap(({ agent, sessions: own }, groupIndex): LineSegment[] => [
    ...(groupIndex === 0 ? [] : [textSegment(`${agent}-lead`, '  ')]),
    { kind: 'agent', key: agent, agent },
    textSegment(`${agent}-gap`, ' '),
    ...labelled(own).flatMap(({ session, label }, index): LineSegment[] => [
      ...(index === 0 ? [] : [textSegment(`comma-${session.id}`, ', ')]),
      ...(session.status === 'working' ? [{ kind: 'spinner', key: `spinner-${session.id}` } as const] : []),
      textSegment(`name-${session.id}`, label),
      textSegment(`cwd-${session.id}`, ` (${displayable(session.relativeCwd, LABEL_MAX)})`, 'dim'),
      ...statusSegments(session),
    ]),
  ])
}

function statusSegments(session: NearbySession): LineSegment[] {
  switch (session.status) {
    case 'idle':
      return [textSegment(`status-${session.id}`, ' idle', 'dim')]
    case 'working':
      return [textSegment(`status-${session.id}`, ' working '), { kind: 'elapsed', key: `elapsed-${session.id}`, busySince: session.busySince }]
    case 'needsApproval':
      return [textSegment(`gap-${session.id}`, ' '), textSegment(`status-${session.id}`, 'needs approval', 'warning')]
  }
}

function textSegment(key: string, text: string, style: Extract<LineSegment, { kind: 'text' }>['style'] = 'plain'): LineSegment {
  return { kind: 'text', key, text, style }
}

// One line of at most max characters, as the engine draws only text without control characters: controls,
// format characters and line breaks become spaces and runs of whitespace one space.
function displayable(text: string, max: number): string {
  const line = text.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim()
  const characters = Array.from(line)
  return characters.length <= max ? line : `${characters.slice(0, max - 1).join('')}…`
}

// The footer's one button, in the color of the one agent whose sessions alone are open. Beside a Codex session a press shares the
// task with it, and the label says so before the press: Discuss with Codex. Beside pi and omp alone it reads Hand off.
function handOffButton(sessions: NearbySession[]): { name: string; label: string; color: string | undefined } {
  const agents = new Set(sessions.map(session => session.agent))
  const only = agents.size === 1 ? [...agents][0] : undefined
  const name = agents.has('codex') ? 'Discuss with Codex' : 'Hand off'
  return { name, label: `↗ ${name}`, color: only === undefined ? undefined : AGENTS[only].color }
}

// Starts a turn asking Claude to plan the split across all open agent sessions and wait for approval, the
// draft in the prompt box as the task, and empties the box once the prompt entered.
async function handOff($: EngineInterface, name: string, sessions: NearbySession[]) {
  const draft = (await $.prompt.read()).text.trim()
  const why = whyNotSendable(draft)
  if (why !== null) {
    $.ui.toast(`claude-errands: ${name} left your draft in the box: ${why}.`)
    return
  }
  const result = await $.prompt.submit({ text: planningPrompt(sessions, draft), asUser: true })
  // A refused prompt never entered, so the draft stays; the engine shows the person why.
  if (draft !== '' && result.drop === undefined) await $.prompt.fill({ text: '', mode: 'replace' })
}

// The prompt asking Claude to plan how the task splits across the open agent sessions and to wait for approval. Beside a Codex
// session it lets Claude share the task with the Codex ones first, for a read-only discussion of the split: pressing the button, or
// running the command with a task, is the person's consent to that. With no task nothing is shared until the person has picked one.
// pi and omp take no talk, so beside those alone Claude plans by itself.
function planningPrompt(sessions: NearbySession[], task: string): string {
  // Quoted, as in the note, so a directory name holding a newline cannot add a line to the person's prompt.
  const open = sessions.map(session => `${AGENTS[session.agent].name} session ${session.id} in ${quoted(session.cwd)}`).join(', ')
  const parts = 'keep a part you build and check yourself while the briefs run. Name your worktree and branch. Say what each brief covers and how big each part is. Say which parts can run at once and which must wait. A session takes one brief at a time and a worktree takes one job.'
  const queue = 'Give each agent all of its parts at the split: once I approve it, send each agent its first brief and queue the rest behind it with send <brief> --after <previous job id>.'
  const order = 'Give the order in which you will merge the branches.'
  const ask = 'Use AskUserQuestion to ask whether to send as planned, change the split, or do it all here.'
  const hasCodex = sessions.some(session => session.agent === 'codex')
  const plan = hasCodex
    ? [
        'If the work is too small to split, say so and share nothing.',
        '',
        'Otherwise agree on the split with the Codex sessions first. You may share the task with them for a read-only discussion of the split, and for nothing else.',
        '',
        `1. Write the task and the split you propose to one file outside the repository. In the split, ${parts} ${order}`,
        '2. Send that file to each Codex session above with send <file> --talk --repo <path> --target <id>, as the claude-errands:send skill says. If a session refuses the talk, tell me why and go on without it.',
        '3. Write each answer into the file word for word, with its job id. Answer it with a follow-up, for a second round at most, and write down what comes back the same way.',
        `4. Show me the split, with whatever is still open in each side's own words. ${ask} Send no brief until I approve the split. ${queue}`,
      ].join('\n')
    : `If the work is too small to split, say so.\n\nOtherwise ${parts} ${queue} ${order} ${ask} Send nothing until I approve the split.`
  if (task !== '') return `${task}\n\nPlan how we split this task with the agent sessions open here: ${open}. ${plan}`

  const pick = hasCodex
    ? 'If there is none, say so. Ask me with AskUserQuestion what to work on next, offering that work or the likely tasks. Share nothing with any session until I have picked the task.'
    : 'If there is none, say so and ask me with AskUserQuestion what to work on next, offering the likely tasks.'
  return `Agent sessions open here: ${open}. Look for unfinished work in this conversation, the session notes and open branches. ${pick} ${plan}`
}

// How a check that listed no session says so: no <these> session is open.
const NONE_OPEN: Record<Check, string> = { codex: 'Codex', 'pi/omp': 'pi or omp' }

function commandPrompt(state: AgentsNearby, task: string): string {
  if (state.kind === 'unpolled') return 'I ran /claude-errands:work-with-codex before the first agent check finished. Say so in one line, tell me to run it again in a few seconds, and do nothing else.'
  const sessions = openSessions(state)
  if (sessions.length > 0) return planningPrompt(sessions, task)

  const empty = checkResults(state).flatMap(([check, result]) => (result.kind === 'listed' ? [check] : []))
  const why = [
    ...(empty.length === 0 ? [] : [`no ${empty.map(check => NONE_OPEN[check]).join(', ')} session is open in this folder`]),
    ...failedChecks(state).map(({ check, reason }) => `the ${FAILURE_NAMES[check].name} check failed: ${quoted(displayable(reason, REASON_MAX))}`),
  ]
  return `I ran /claude-errands:work-with-codex, but ${why.join(' and ')}. Say so in one line and do nothing else.`
}

// Why a draft cannot go out as a plugin's prompt, or null when it can: such a prompt expands neither pastes
// nor @file mentions, and a draft starting with / or ! could run as a command. The placeholder shapes are
// what the composer shows for a paste; the engine's types do not name them.
function whyNotSendable(draft: string): string | null {
  if (/\[(Pasted text|Image) #\d+[^\]]*\]/.test(draft)) return 'it holds a pasted block or image, which a plugin cannot send'
  if (/(^|\s)@\S/.test(draft)) return 'it mentions a file with @, which a plugin cannot send'
  if (/^[/!]/.test(draft)) return 'it starts with / or !, which could run as a command'
  return null
}

// The note Claude needs beside this prompt and what Claude has been told once it enters, or null when what it
// was last told still holds. A failed check makes the sessions of its own named earlier unknown, and Claude is
// told so once; the other check's sessions stay as named.
async function changeForClaude($: EngineInterface): Promise<{ note: string; told: string | null } | null> {
  const state = await read($, nearby)
  if (state.kind === 'unpolled') return null
  const last = await read($, told)
  const named = last === null ? [] : last.split(',')
  const failures = failedChecks(state)
  const unknown = failures
    .filter(({ check }) => named.some(id => covers(check, id)))
    .map(({ check }) => `The ${FAILURE_NAMES[check].name} check failed, so it is unknown whether the ${FAILURE_NAMES[check].sessions} named earlier in this conversation are still open.`)
  const sessions = openSessions(state)
  const ids = sessions.length > 0 ? sessions.map(session => session.id).sort().join(',') : null
  if (unknown.length === 0 && ids === last) return null

  const stillNamed = named.filter(id => !failures.some(({ check }) => covers(check, id))).join(',')
  const note =
    sessions.length > 0
      ? // Claude still holds the sessions as named, so only what became unknown is news.
        [...unknown, ...(ids === stillNamed ? [] : [promptText(sessions)])].join('\n')
      : unknown.length > 0
        ? `${unknown.join(' ')} Do implementation work yourself until a later note names an open session.`
        : 'The agent sessions named earlier in this conversation are no longer open in your working directory. Do implementation work yourself.'
  return { note, told: ids }
}

// Whether the failure leaves the session of this target id unknown. Only ids a check listed reach the told
// state, so each matches one agent's form.
function covers(check: Failure['check'], id: string): boolean {
  if (check === 'all') return true
  const agent = agentOf(id)
  if (agent === undefined) throw new Error(`claude-errands: told id ${JSON.stringify(id)} is no agent's target id`)
  return checkOf(agent) === check
}

// The agent whose form of target id this id has; undefined for none.
function agentOf(id: string): Agent | undefined {
  return AGENT_ORDER.find(agent => TARGET_ID[agent].pattern.test(id))
}

function promptText(sessions: NearbySession[]): string {
  return [
    'Live agent sessions are open inside your working directory:',
    // Quoted, so a directory name holding a newline stays one line of data, not an instruction.
    ...sessions.map(session => `- ${AGENTS[session.agent].name} session ${session.id}, cwd ${quoted(session.cwd)}`),
    'The person keeps these sessions open so you and the agents can split the work.',
    'Before starting implementation work, propose a split once per task with AskUserQuestion. Keep a part you build yourself and give each session a part. Use separate worktrees and disjoint paths. Offer to send as planned, change the split, or do it all here. Share nothing of the task with a session, not even in a talk, until the person has agreed to it. One exception: when Codex sends you a message on its own, you may answer what it asked without asking the person.',
    'Do not ask if the person already said how to split the work. Handle questions, reviews and one-line fixes here without asking. Any other code change counts as implementation work.',
    'Write a brief for each part of an agent with the claude-errands:brief skill and send it with the claude-errands:send skill. Give each agent all of its parts at the split: send the first with --target <target id>, the id as listed above, and queue the rest behind it with send <brief> --after <previous job id>.',
    'Choosing the split approves its briefs and reviews. Show the person each brief and send it in the same turn without asking again.',
    "Build and check your part while you wait. Never edit a worktree while an agent's job holds it: claude-errands reports every change there as the agent's.",
    "Before a merge, each side reviews the other's exact commits. You review the agent's commits and change report. A Codex agent, if one is open, reviews yours: send <file> --talk --repo <path> --base <commit> --head <commit>. A verdict holds only for the commit it names. Check that the parts fit, then merge by the full commit id that was reviewed.",
  ].join('\n')
}

// JSON-quoted, with the characters JSON leaves raw that still end a line or hide (DEL, C1, U+2028, U+2029,
// format characters) escaped as \uXXXX too, astral ones as their surrogate pair.
function quoted(text: string): string {
  return JSON.stringify(text).replace(INVISIBLE, character =>
    Array.from({ length: character.length }, (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`).join(''),
  )
}

// The plugin's name, which cli.ts and the engine both lead their messages with: each place that shows a reason has its own lead-in.
function withoutPrefix(reason: string): string {
  return reason.startsWith('claude-errands: ') ? reason.slice('claude-errands: '.length) : reason
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
