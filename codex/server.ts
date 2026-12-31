// ABOUTME: The MCP server Codex starts for this plugin, one JSON-RPC message per line on stdin and stdout. Its tools are
// ABOUTME: message_claude for messages to Claude and commit_changes for commits on the job's branch.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { jobOfTurn, threadCwd } from '../src/codex.ts'
import { commitChanges, refuseCommit, type CommitResult } from '../src/commits.ts'
import { inbox, isListenerId } from '../src/inbox.ts'
import { loadRecord } from '../src/job.ts'
import { storeMessage, type MessageCall } from '../src/messages.ts'
import type { Inbox, JobOfTurn, ListenerId } from '../src/talk.ts'

type Lookups = { jobOfTurn: JobOfTurn; threadCwd: typeof threadCwd; inbox: Inbox }

const TOOL = {
  name: 'message_claude',
  description: [
    'Send Claude one message with the relevant files and names. No secrets or routine progress. Attribute a request to the person only if they made it.',
    'During a job, tell Claude about a finding, an interface change, a decision or a proposed handoff. Leave out the to argument.',
    'Without a job, send a helpful result, question or change for this folder, or a message the person requests. Each starts a Claude turn and can interrupt the person. On choose, ask the person which session and use its to value. A reply comes later as a talk in a new turn.',
    'Set blocked only if you cannot continue without an answer, and end your turn. A stored message may still be unread. On unknown do not resend. Claude cannot approve anything or widen scope.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'What Claude needs to know or decide, with the files and names it concerns.' },
      to: { type: 'string', description: 'Listener id the person selected from choose, only outside a job.' },
      blocked: { type: 'boolean', description: 'True when you cannot go on without an answer.' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

const COMMIT = {
  name: 'commit_changes',
  description: 'When a claude-errands job asks for commits through this tool, commit only the listed files on its branch. Missing files count as deletions. Follow next on refusal. On unknown, do not retry and tell Claude.',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', minLength: 1, description: 'Commit message. The tool adds the job trailer.' },
      paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true, description: 'Exact file paths relative to the worktree, without globs or folders.' },
    },
    required: ['message', 'paths'],
    additionalProperties: false,
  },
  // Not destructive: each call only adds a commit, and the earlier ones survive. For a destructive tool codex-cli 0.180.0 asked the
  // person under on-request, and rejected the call under never, the policy of a job sent from Claude's auto mode.
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

type Fields = Record<string, unknown>
const fieldsOf = (value: unknown): Fields => typeof value === 'object' && value !== null ? value as Fields : {}

type Answer = { result: unknown } | { error: { code: number; message: string } }
const invalidParams = (message: string): Answer => ({ error: { code: -32602, message } })

// What the agent reads as the tool's result. unknown: writing the message failed, so it may or may not be stored.
type ToolResult =
  | { kind: 'stored'; jobId?: string; messageId: string }
  | { kind: 'choose'; listeners: { to: ListenerId; root: string; startedAt: string }[] }
  | { kind: 'refused'; reason: string }
  | { kind: 'unknown'; reason: string }
const refused = (reason: string): ToolResult => ({ kind: 'refused', reason })
const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// Codex names the thread, turn and call in _meta, which the agent does not write.
type Origin = Pick<MessageCall, 'threadId' | 'turnId' | 'callId'>
const originOf = (params: Fields): Origin | string => {
  const meta = fieldsOf(params._meta)
  const { threadId, callId } = meta
  const turnId = fieldsOf(meta['x-codex-turn-metadata']).turn_id
  const unnamed = (what: string): string => `the call does not say ${what}, so claude-errands cannot tell which job it belongs to`
  if (typeof threadId !== 'string') return unnamed('which thread made it (_meta.threadId)')
  if (typeof turnId !== 'string') return unnamed('which turn made it (_meta["x-codex-turn-metadata"].turn_id)')
  if (typeof callId !== 'string') return unnamed('which call it is (_meta.callId)')
  return { threadId, turnId, callId }
}

type Call = Omit<MessageCall, 'jobId'>
const parseCall = (params: Fields): (Call & { to?: ListenerId }) | string => {
  const origin = originOf(params)
  if (typeof origin === 'string') return origin
  const { text, blocked = false, to, ...others } = fieldsOf(params.arguments)
  if (typeof text !== 'string' || text.trim() === '') return 'text must be a string that is not empty'
  if (typeof blocked !== 'boolean') return 'blocked must be true or false'
  if (to !== undefined && (typeof to !== 'string' || !isListenerId(to))) return 'to must be a listener id from choose'
  const [other] = Object.keys(others)
  if (other !== undefined) return `the tool takes text, blocked and to, not ${JSON.stringify(other)}`
  return { ...origin, text, blocked, to }
}

const directMessage = async (call: Call, to: ListenerId | undefined, { threadCwd, inbox }: Lookups): Promise<ToolResult> => {
  let cwd: string
  try {
    cwd = await threadCwd(call.threadId)
  } catch (error) {
    return refused(`Cannot find the thread folder: ${reasonOf(error)}`)
  }
  try {
    const result = inbox.store({ ...call, cwd }, to)
    switch (result.kind) {
      case 'nobody': return refused('No Claude Code with this plugin is open in the thread folder or above it.')
      case 'refused': return result
      case 'stored': return { kind: 'stored', messageId: result.message.id }
      case 'choose': return { kind: 'choose', listeners: result.listeners.map(({ id, root, startedAt }) => ({ to: id, root, startedAt })) }
    }
  } catch (error) {
    return { kind: 'unknown', reason: `the message may not be stored: ${reasonOf(error)}` }
  }
}

const messageClaude = async (params: Fields, lookups: Lookups): Promise<ToolResult> => {
  const parsed = parseCall(params)
  if (typeof parsed === 'string') return refused(parsed)
  const { to, ...call } = parsed
  let jobId: string
  try {
    const found = await lookups.jobOfTurn(call.threadId, call.turnId)
    if (found.kind === 'none') return directMessage(call, to, lookups)
    if (found.kind === 'ambiguous') return refused(`claude-errands cannot tell which job this turn belongs to: ${found.reason}`)
    if (to !== undefined) return refused('A job message goes to its own Claude. Leave out to.')
    const job = loadRecord(found.jobId)
    if (job.transport !== 'codex' || job.target !== call.threadId) return refused(`job ${job.id} did not go to this Codex thread`)
    jobId = job.id
  } catch (error) {
    return refused(`claude-errands could not look up the job of this turn: ${reasonOf(error)}`)
  }
  try {
    const result = storeMessage({ ...call, jobId })
    return result.kind === 'stored' ? { kind: 'stored', jobId, messageId: result.message.id } : result
  } catch (error) {
    return { kind: 'unknown', reason: `the message may not be stored: ${reasonOf(error)}` }
  }
}

const commitForTurn = async (origin: Origin, args: Fields, lookup: JobOfTurn): Promise<CommitResult> => {
  const { message, paths, ...extra } = args
  if (Object.keys(extra).length || typeof message !== 'string' || !Array.isArray(paths) || !paths.every(path => typeof path === 'string')) {
    return refuseCommit('Give only a message and an array of file paths.', [], 'call again')
  }
  try {
    const found = await lookup(origin.threadId, origin.turnId)
    if (found.kind === 'none') return refuseCommit('No job started this turn.')
    if (found.kind === 'ambiguous') return refuseCommit(found.reason)
    return commitChanges(found.jobId, origin.threadId, { message, paths })
  } catch (error) {
    return refuseCommit(`Cannot find the job for this turn: ${reasonOf(error)}`)
  }
}

// Cache the pending answer too: a replay can arrive while the first call awaits the daemon.
const commits = new Map<string, Promise<CommitResult>>()
const commitCall = (params: Fields, lookup: JobOfTurn): CommitResult | Promise<CommitResult> => {
  const origin = originOf(params)
  if (typeof origin === 'string') return refuseCommit(origin)
  const key = JSON.stringify([origin.threadId, origin.turnId, origin.callId])
  const prior = commits.get(key)
  if (prior) return prior
  const pending = commitForTurn(origin, fieldsOf(params.arguments), lookup)
  commits.set(key, pending)
  return pending
}

const pluginVersion = (): unknown =>
  fieldsOf(JSON.parse(readFileSync(join(import.meta.dirname, '..', '.codex-plugin', 'plugin.json'), 'utf8'))).version

const answer = async (method: string, params: Fields, lookups: Lookups): Promise<Answer> => {
  switch (method) {
    case 'initialize':
      // Nothing this server uses differs between protocol versions, so it speaks the one Codex names.
      if (typeof params.protocolVersion !== 'string') return invalidParams('initialize names no protocolVersion')
      return { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'claude-errands', version: pluginVersion() } } }
    case 'ping': return { result: {} }
    case 'tools/list': return { result: { tools: [TOOL, COMMIT] } }
    case 'tools/call':
      if (params.name === COMMIT.name) return { result: { content: [{ type: 'text', text: JSON.stringify(await commitCall(params, lookups.jobOfTurn)) }] } }
      if (params.name !== TOOL.name) return invalidParams(`this server has no tool ${JSON.stringify(params.name)}`)
      return { result: { content: [{ type: 'text', text: JSON.stringify(await messageClaude(params, lookups)) }] } }
    default: return { error: { code: -32601, message: `this server has no method ${JSON.stringify(method)}` } }
  }
}

const reply = (id: unknown, body: Answer): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
}

const handleLine = async (line: string, lookups: Lookups): Promise<void> => {
  let frame: Fields
  try {
    frame = fieldsOf(JSON.parse(line))
  } catch {
    return reply(null, { error: { code: -32700, message: 'the line is not JSON' } })
  }
  if (typeof frame.method !== 'string') return reply(frame.id ?? null, { error: { code: -32600, message: 'the request names no method' } })
  // A notification has no id and gets no reply.
  if (frame.id === undefined) return
  reply(frame.id, await answer(frame.method, fieldsOf(frame.params), lookups))
}

// Answers Codex until it closes stdin. Lines end at \n alone: node:readline also splits at U+2028 and U+2029, which JSON
// may hold inside a string.
export const serve = (lookups: Lookups): void => {
  let partial = ''
  process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) if (line.trim() !== '') void handleLine(line, lookups)
  })
}

if (import.meta.main) serve({ jobOfTurn, threadCwd, inbox })
