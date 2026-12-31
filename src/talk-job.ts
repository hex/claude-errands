// ABOUTME: A talk: a read-only discussion with a Codex session, about a proposal, a review of exact commits or Claude's answer to it.
// ABOUTME: Resolves what a talk is about and words what its agent reads.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { git, gitResult } from './git.ts'
import type { TalkJob, TalkPurpose } from './job.ts'

// The full id of the commit an option names. git reads the value as a revision even when it starts with a dash.
const commitId = (repo: string, option: '--base' | '--head', given: string): string => {
  const found = gitResult(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${given}^{commit}`])
  if (found.status !== 0) throw new Error(`${option} ${JSON.stringify(given)} names no commit in ${repo}`)
  return found.stdout.trim()
}

// A talk as the command line asks for it: a review names its commits as Claude typed them, and without a target a proposal or a
// review goes to the thread remembered for the Claude session. An answer names its thread, and waits up to timeoutMinutes for that
// thread's turn to end.
export type TalkRequest =
  | { kind: 'proposal'; target: string | undefined }
  | { kind: 'review'; target: string | undefined; base: string; head: string }
  | { kind: 'answer'; target: string; timeoutMinutes: number }

// What a talk is about: the repository path lies in, and for a review the full ids of its commits, so that a branch that moves
// later moves no review.
export const resolvePurpose = (path: string, request: TalkRequest): TalkPurpose => {
  const top = gitResult(path, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) throw new Error(`--repo ${path} is not in the working tree of a git repository`)
  const repo = top.stdout.replace(/\n$/, '')
  if (request.kind !== 'review') return { kind: request.kind, repo }
  const base = commitId(repo, '--base', request.base)
  const head = commitId(repo, '--head', request.head)
  if (base === head) throw new Error(`--base and --head are both commit ${head}, so there is nothing to review`)
  const ancestry = gitResult(repo, ['merge-base', '--is-ancestor', base, head])
  if (ancestry.status === 1) throw new Error(`--base ${base} is not an ancestor of --head ${head} in ${repo}`)
  if (ancestry.status !== 0) throw new Error(`git could not compare ${base} with ${head} in ${repo}: ${ancestry.stderr.trim()}`)
  return { kind: 'review', repo, base, head }
}

// The sandbox stops shell writes and patches. A tool of another MCP server runs outside it, so the agent is told as well.
const READ_ONLY = 'This is a discussion, not a build. Your sandbox is read-only until this turn ends. Change no file with any tool and make no commit.'

const aboutPurpose = (purpose: TalkPurpose): string => {
  switch (purpose.kind) {
    case 'proposal':
    case 'answer': return `The repository is ${purpose.repo}.`
    case 'review': return `Review exactly the commits ${purpose.base}..${purpose.head} in ${purpose.repo}, whatever its branches hold by now. Your verdict holds for commit ${purpose.head} alone.`
  }
}

// On a Mac /usr/bin/git writes a cache file before it starts the real git. A read-only sandbox refuses that write, and the error
// reads to an agent as a block it must stop on. The program git keeps with its own commands is the real one.
const whichGit = (repo: string): string => {
  const program = join(git(repo, '--exec-path').trim(), 'git')
  if (!existsSync(program)) throw new Error(`git keeps no program at ${program}, so a read-only session cannot be told which git to run`)
  return `Run git as "${program}". The git on your PATH can fail in a read-only sandbox.`
}

const OPENING: Record<TalkPurpose['kind'], string> = {
  proposal: 'Claude wants your say before anyone builds.',
  review: "Claude asks you to review the other side's work before it is merged.",
  answer: 'Claude is answering your message from this Codex conversation.',
}
const CLOSING: Record<TalkPurpose['kind'], string> = {
  proposal: 'Answer in your final message: what you agree with, what you would change and why, and what you propose in its place.',
  review: 'Open your final message with your verdict on that commit, then list each finding with its file, line and evidence.',
  answer: 'Read the answer and address any remaining question in your final message. Do not start implementation work.',
}

// What the agent of a talk reads first.
export const talkMessage = (id: string, briefCopy: string, purpose: TalkPurpose): string => [
  `${OPENING[purpose.kind]} Read ${briefCopy} in full. This is job ${id}.`,
  aboutPurpose(purpose),
  whichGit(purpose.repo),
  CLOSING[purpose.kind],
  READ_ONLY,
].join('\n')

// What the agent reads after Claude's words when a talk goes on from one that has ended.
export const nextTalkMessage = (id: string, ended: Pick<TalkJob, 'id' | 'briefCopy' | 'purpose'>): string => [
  `This is job ${id}. It goes on from job ${ended.id}. Read ${ended.briefCopy} in full again: it still holds.`,
  aboutPurpose(ended.purpose),
  whichGit(ended.purpose.repo),
  CLOSING[ended.purpose.kind],
  READ_ONLY,
].join('\n')

export const purposeLine = (purpose: TalkPurpose): string => {
  switch (purpose.kind) {
    case 'proposal': return `Talk: proposal for ${purpose.repo}`
    case 'review': return `Talk: review of ${purpose.base}..${purpose.head} in ${purpose.repo}`
    case 'answer': return `Talk: answer about ${purpose.repo}`
  }
}
