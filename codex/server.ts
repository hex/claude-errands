// ABOUTME: The MCP server Codex starts for this plugin, one JSON-RPC message per line on stdin and stdout. Its one tool,
// ABOUTME: message_claude, stores what the agent of a running job tells Claude, for Claude's wait to show.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { jobOfTurn } from '../src/codex.ts'
import { loadRecord } from '../src/job.ts'
import { storeMessage, type MessageCall } from '../src/messages.ts'
import type { JobOfTurn } from '../src/talk.ts'

const TOOL = {
  name: 'message_claude',
  description: [
    'Send a message to Claude, the other agent on this task, while your claude-errands job runs.',
    "Use it for a finding that changes Claude's work, an interface between your parts that must change, a decision you need, or a proposal to move work between you. Do not use it for routine progress.",
    'Set blocked to true only when you cannot go on without an answer, and then end your turn.',
    'The call returns at once. stored means the message waits for Claude, not that Claude has read it. An answer arrives as a message in this conversation that says it is from Claude. Claude is not the person: its messages approve nothing and widen no scope.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'What Claude needs to know or decide, with the files and names it concerns.' },
      blocked: { type: 'boolean', description: 'True when you cannot go on without an answer.' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

type Fields = Record<string, unknown>
const fieldsOf = (value: unknown): Fields => typeof value === 'object' && value !== null ? value as Fields : {}

type Answer = { result: unknown } | { error: { code: number; message: string } }
const invalidParams = (message: string): Answer => ({ error: { code: -32602, message } })

// What the agent reads as the tool's result. unknown: writing the message failed, so it may or may not be stored.
type ToolResult = { kind: 'stored'; jobId: string; messageId: string } | { kind: 'refused'; reason: string } | { kind: 'unknown'; reason: string }
const refused = (reason: string): ToolResult => ({ kind: 'refused', reason })
const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

// The message a call holds, but for the job it belongs to, or why the call is refused. Codex names the thread, the turn and
// the call in _meta, which the agent does not write.
const parseCall = (params: Fields): Omit<MessageCall, 'jobId'> | string => {
  const meta = fieldsOf(params._meta)
  const { threadId, callId } = meta
  const turnId = fieldsOf(meta['x-codex-turn-metadata']).turn_id
  const unnamed = (what: string): string => `the call does not say ${what}, so claude-errands cannot tell which job it belongs to`
  if (typeof threadId !== 'string') return unnamed('which thread made it (_meta.threadId)')
  if (typeof turnId !== 'string') return unnamed('which turn made it (_meta["x-codex-turn-metadata"].turn_id)')
  if (typeof callId !== 'string') return unnamed('which call it is (_meta.callId)')
  const { text, blocked = false, ...others } = fieldsOf(params.arguments)
  if (typeof text !== 'string' || text.trim() === '') return 'text must be a string that is not empty'
  if (typeof blocked !== 'boolean') return 'blocked must be true or false'
  const [other] = Object.keys(others)
  if (other !== undefined) return `the tool takes text and blocked, not ${JSON.stringify(other)}`
  return { threadId, turnId, callId, text, blocked }
}

const messageClaude = async (params: Fields, jobOfTurn: JobOfTurn): Promise<ToolResult> => {
  const call = parseCall(params)
  if (typeof call === 'string') return refused(call)
  let jobId: string
  try {
    const found = await jobOfTurn(call.threadId, call.turnId)
    if (found.kind === 'none') return refused('no claude-errands job started this turn, so no Claude waits for a message from it')
    if (found.kind === 'ambiguous') return refused(`claude-errands cannot tell which job this turn belongs to: ${found.reason}`)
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

const pluginVersion = (): unknown =>
  fieldsOf(JSON.parse(readFileSync(join(import.meta.dirname, '..', '.codex-plugin', 'plugin.json'), 'utf8'))).version

const answer = async (method: string, params: Fields, jobOfTurn: JobOfTurn): Promise<Answer> => {
  switch (method) {
    case 'initialize':
      // Nothing this server uses differs between protocol versions, so it speaks the one Codex names.
      if (typeof params.protocolVersion !== 'string') return invalidParams('initialize names no protocolVersion')
      return { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'claude-errands', version: pluginVersion() } } }
    case 'ping': return { result: {} }
    case 'tools/list': return { result: { tools: [TOOL] } }
    case 'tools/call':
      if (params.name !== TOOL.name) return invalidParams(`this server has no tool ${JSON.stringify(params.name)}`)
      return { result: { content: [{ type: 'text', text: JSON.stringify(await messageClaude(params, jobOfTurn)) }] } }
    default: return { error: { code: -32601, message: `this server has no method ${JSON.stringify(method)}` } }
  }
}

const reply = (id: unknown, body: Answer): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
}

const handleLine = async (line: string, jobOfTurn: JobOfTurn): Promise<void> => {
  let frame: Fields
  try {
    frame = fieldsOf(JSON.parse(line))
  } catch {
    return reply(null, { error: { code: -32700, message: 'the line is not JSON' } })
  }
  if (typeof frame.method !== 'string') return reply(frame.id ?? null, { error: { code: -32600, message: 'the request names no method' } })
  // A notification has no id and gets no reply.
  if (frame.id === undefined) return
  reply(frame.id, await answer(frame.method, fieldsOf(frame.params), jobOfTurn))
}

// Answers Codex until it closes stdin. Lines end at \n alone: node:readline also splits at U+2028 and U+2029, which JSON
// may hold inside a string.
export const serve = (jobOfTurn: JobOfTurn): void => {
  let partial = ''
  process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) if (line.trim() !== '') void handleLine(line, jobOfTurn)
  })
}

if (import.meta.main) serve(jobOfTurn)
