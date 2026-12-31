# claude-errands: architecture

First written 2026-10-01; sections added later carry their own date.

## Purpose

Claude and a coding agent split a task. Each builds and checks a part in a separate worktree. Their paths do not overlap. The claude-errands plugin sends the agent a written brief in its live, visible session. It wakes Claude when the turn ends and reports how it ended. Claude checks the commits and change report, checks that the parts fit and merges them.

Version 1 drives Codex. The design keeps the Codex-specific part behind one small interface so a second agent (Google's `agy`) can be added without touching the rest.

## Success criteria

1. One command queues a brief to a named live Codex thread and returns a job id.
2. A second command, run as a background Bash task, ends when the job's turn ends and prints the job's outcome with the agent's final answer, quoted.
3. The outcome reports how the turn ended. Claude reads the final answer to tell finished work from a question or a refusal. Claude checks the commits and change report before merging.
4. Files the agent changed outside the brief's allow-list are listed in the outcome.
5. A brief missing its allow-list or test command is rejected before anything is queued.

## Out of scope

- Headless one-shot Codex runs. The installed `codex` plugin (1.0.6) already does these.
- Status posts to chat tools. If the agent should post one, the brief says so.
- The `agy` transport. Its shape is recorded under "Second transport" so the interface is designed against two real agents, but no `agy` code ships.
- Answering the agent's questions automatically, merging, pushing, or reverting anything.

## Facts measured before design

Codex 0.159.2, managed daemon, read-only probes on 2026-10-01:

- `thread/read` with `includeTurns` returns every turn with `status`, `error`, and `items`.
- A turn's `userMessage` item carries the `clientId` given to `thread/queue/add`.
- `agentMessage` items carry `text` and `phase`. Observed phases: `commentary` and `final_answer`.
- Observed turn statuses: `completed` and `inProgress`.
- No item type marks a question to the user. A question is prose in the final message.
- The thread object has a `status` field. Observed value: `{"type":"idle"}`. Other values are not yet observed.
- Node 25.1.0 runs `.ts` files directly.
- `CLAUDE_CODE_SESSION_ID` is present in the environment of Claude's Bash tool.
- Claude's Bash tool stops a background command after 30 minutes by default and after two hours at most (`timeout: 7200000`); the `send` skill passes that maximum.

## Architecture

One repository, one plugin for Claude Code and for Codex. A command-line program does the work. Two skills teach Claude to use it, and Codex gets two skills of its own and an MCP server with two tools.

```
claude-errands/
  .claude-plugin/plugin.json what Claude Code loads
  .codex-plugin/plugin.json  what Codex loads: codex/mcp.json and codex/skills/
  codex/server.ts            the MCP server with the message_claude and commit_changes tools
  codex/skills/message-claude/SKILL.md  when the agent messages Claude, and what a message from Claude means
  codex/skills/commit-changes/SKILL.md  when the agent commits through the tool, and what to do after each answer
  skills/brief/SKILL.md      how to write a brief, with the template
  skills/send/SKILL.md       how to send, wait, act on each outcome, answer a message, hold a talk, review commits and hand a part over
  src/cli.ts                 argument parsing, subcommands: send, wait, tell, targets, nearby, abandon, drain, loaded, listen, heard, setup-pi
  src/brief.ts               parse a brief file into a Brief, or reject it
  src/transport.ts           the Transport and TalkTransport interfaces and the TurnState type
  src/codex.ts               Codex implementation of Transport
  src/daemon.ts              client for the Codex daemon socket
  src/agents.ts              pi and omp implementation of Transport, through their extension sockets and agent-jobs/
  pi/claude-errands.ts       extension pi and omp load: answers hello and send on a socket in live/, runs queued jobs
  src/job.ts                 job records, the queue of jobs sent with --after, and the remembered target
  src/messages.ts            the messages a job's agent sends Claude, and how they are printed
  src/inbox.ts               the messages Codex sends with no job, one file per Claude Code process, and which Claude Code gets each
  src/listen.ts              the child the footer mod holds, which prints those messages for one Claude Code, and heard, which records the ones Claude has
  src/talk.ts                the types cli.ts, codex/server.ts, codex.ts and inbox.ts share for messages
  src/talk-job.ts            what a talk is about and what its agent reads
  src/queue.ts               what a queued job does next, and the settings it goes out with
  src/outcome.ts             turn state plus git facts to an Outcome
  src/changes.ts             files changed since the job's base commit, checked against the allow-list
  src/git.ts                 runs every git command, with the programs a repository can name turned off
  src/git-setup.ts           the git settings and hooks of a job's repository at the send, what changed since, and what git commit would run
  src/commits.ts             commits the named files for a job's agent, without reading the worktree through git
  test/e2e.ts                end-to-end run against a real daemon
  test/agents.e2e.ts         end-to-end run against the real pi and omp TUIs
  README.md
```

Dependency direction: `cli` depends on everything; `outcome` depends on `transport` types and `changes`; nothing depends on `cli`. Only `codex.ts`, `daemon.ts` and `codex/server.ts` know how Codex talks, and only `agents.ts` and the extension know pi and omp exist. `pi/claude-errands.ts` imports nothing from `src/`: pi and omp load it alone, through a symlink, with two different loaders (pi on Node, omp on Bun), so it repeats `stateDir()`'s two-line rule.

The one runtime dependency is `ws`, already used by the code this is derived from.

### Transport interface

```ts
type TurnState =
  | { kind: 'queued' }
  | { kind: 'queuedBehindBackgroundJob' }
  | { kind: 'running' }
  | { kind: 'waitingOnApproval' }
  | { kind: 'lost' }
  | { kind: 'closed'; reason: string }
  | { kind: 'dropped'; reason: string }
  | { kind: 'notAdmitted'; dispatchedAt: string }
  | { kind: 'ended'; status: 'completed' | 'failed'; finalMessage: string | null; error: string | null; userIntervened?: true }

type Transport = {
  send(target: string, jobId: string, text: string): Promise<void>
  poll(target: string, jobId: string): Promise<TurnState>
  targets(): Promise<Target[]>
  liveCwd(target: string): Promise<string>
  abandon(target: string, jobId: string): Promise<void>
}
```

Two implementations: `codex.ts` and `agents.ts`. `send` picks one from the target: `pi:<session id>` and `omp:<session id>` go to `agents.ts`, a bare thread id to Codex. The job record stores `transport` (`codex`, `pi` or `omp`), and `wait` and `abandon` pick the implementation from it. A `closed` state carries the sentence `wait` prints after "has not started and", since what would still run the job differs per agent. Only `agents.ts` returns `dropped`, a job its session let go before it started, and `notAdmitted`, a brief its session holds and has not shown while reporting nothing going (see "Poll" under "pi and omp sessions"), and `queuedBehindBackgroundJob`, a job queued in an omp session whose run waits on a background job. `abandon` is called after the job's outcome is settled; Codex's does nothing, so an abandoned brief that has not started stays in the thread's queue. A talk has operations of its own (see "Talks").

### Codex transport

- **Daemon discovery.** The Codex home is `$CODEX_HOME` when set, otherwise `~/.codex`. Find the one process under `<Codex home>/packages/app-server-daemon/` started with `--managed-daemon`, then the one `codex-daemon-` unix socket it holds. Zero or several of either is an error naming what was found.
- **liveCwd.** `thread/read` for the thread's `cwd`, throwing `TargetClosedError` when the thread's status is `notLoaded`. `send` makes this check before it records a job, and refuses a thread whose `cwd` is not the brief's worktree or inside it: a brief for one repository must not reach a session working on another. For a brief that creates its worktree, a Codex thread's check waits for its settings read (see "A worktree Codex creates" below).
- **send.** `thread/read` first, so an unreadable or unloaded (`notLoaded`) thread fails before anything is queued. Then `thread/queue/add` with the text and `clientUserMessageId` set to the job id.
- **poll.** Read `thread/queue/list` first, then `thread/read`. A job only moves from the queue to the turns, so reading in that order cannot miss a job that started between the two calls.
  - The thread's status is `notLoaded`, no turn has the job and the job is in the queue: `closed`. Nothing runs it unless the thread is resumed.
  - The job is in the queue: `queued`.
  - Not in the queue, and no turn has a `userMessage.clientId` equal to the job id: `lost`, on a `notLoaded` thread too, since resuming it would not run the job.
  - Turn status `inProgress`: `running`.
  - Turn status `completed`: `ended` with `status: 'completed'`.
  - Any other turn status: `ended` with `status: 'failed'` and the turn's `error` serialized.
  - `finalMessage` is the text of the last `agentMessage` with phase `final_answer` in that turn, or `null` when the turn has none. Commentary is never used in its place.
- **targets.** `thread/loaded/list`, then `thread/read` per thread for `name`, `cwd`, and `preview`.
- **waitingOnApproval.** The Codex transport returns it only if the first implementation task finds a thread or turn status value that marks a pending approval. That task triggers an approval prompt on a throwaway thread and records the `thread.status` and turn values seen. If no value marks it, the Codex transport never returns `waitingOnApproval` and the README says so.

`daemon.ts` is a small client for the managed daemon's protocol, about 150 lines, with no dependency beyond `ws`.

### Brief

A brief is a Markdown file with fixed headings. `brief.ts` parses it into a `Brief` value or throws with the heading at fault. No other code reads the file.

```markdown
# Job: <one line>

## Worktree
<absolute path>
Branch: <branch name>

## Allowed paths
- src/relay/**
- test/relay/**

## Test command
`set -o pipefail; npm test 2>&1 | tail -40`

## Rules
<free text: commit granularity, no push, paths that are off limits, and so on>

## Work
<free text: numbered findings or tasks>
```

Rejected before sending, each with a message naming the problem:

- a missing or empty `Job`, `Worktree`, `Allowed paths`, `Test command`, or `Work` section;
- a worktree path with a `.` or `..` part or a doubled `/` (a trailing `/` is accepted). Below its nearest existing parent a new worktree path is not resolved through the filesystem, and a `..` there could step back through a symlink that was never followed;
- a worktree path that does not exist, is not inside a git work tree, is not that repository's root (git reports paths from the root, so the brief's globs must be relative to it), or is on a different branch than the brief states;
- an allow-list entry that is absolute or contains `..`.

`Rules` may be empty.

A worktree with uncommitted changes is accepted, because a follow-up brief after a question in the final answer often starts from the agent's unfinished work. For each path that is modified or untracked at send time, the job record stores the state of the working tree and of the index. For a regular file that is its `git hash-object` hash. For a symlink, broken or not, it is a tagged SHA-256 hash of the link's own text, never of what it points to. For a nested repository or a changed submodule it is the commit that `HEAD` names, read through the repository's own `.git` directory, file or symlink. Separate markers tell a repository with no commit, one that git cannot read, an ordinary directory and a deleted path apart.

### A worktree Codex creates

Ruled 2026-10-19. A Codex session started in a folder that holds several repositories (a cs session root with a nested `repo/`) can take a brief for any of them. The agent creates a fresh git worktree for the job and works there. A brief that names an existing worktree keeps working as above.

Measured on codex-cli 0.163.0 with `codex exec -s workspace-write -C <session root>`, where the session root is a git repository and `repo/` is a nested one: `git -C repo worktree add ../worktrees/job1 -b job1`, then a write, `git add` and `git commit` inside `worktrees/job1`, all exit 0. The workspace sandbox keeps the `.git` of the folder Codex runs in read-only, not the `.git` of a repository nested below it.

A brief asks for a new worktree with two more lines in `## Worktree`:

```markdown
## Worktree
<absolute path of the worktree the agent creates>
Branch: <new branch the agent creates there>
Repo: <absolute path of the repository's root>
Base: <commit, branch or tag the branch starts from>
```

`Repo:` and `Base:` come together or not at all. The parsed brief holds a union, so code that needs the repository cannot run on a brief that has none:

```ts
type Workspace =
  | { kind: 'existing'; worktree: string; branch: string }
  | { kind: 'create'; repo: string; base: string; worktree: string; branch: string }
```

`send` checks a `create` brief before anything is queued, and refuses with the value at fault when:

- `Repo:` has a `.` or `..` part or a doubled `/`, does not exist, is not inside a git work tree, or is not that repository's root;
- `Base:` does not name a commit in the repository (`git rev-parse --verify <base>^{commit}`); otherwise the commit id is recorded as the job's base commit, so a branch that moves after the send changes nothing;
- `Branch:` is not a valid branch name (`git check-ref-format --branch`) or already exists in the repository;
- the worktree path exists, a symlink whose target is missing included, or one of its parts is such a broken symlink, which would send `git worktree add` somewhere else. The error names the symlink;
- the worktree path lies inside a git work tree where it is not ignored. A new worktree there would show up as untracked files in that repository. The check runs `git check-ignore` on the path with a trailing `/`, because the worktree will be a directory and a pattern such as `!dir/*/` treats a directory and a file differently; exit 1 is "not ignored", and any exit other than 0 or 1 is an error. The error names the repository and the line to add to its `.gitignore` or `.git/info/exclude`. claude-errands writes nothing into the user's repository;
- the target thread's directory does not hold the repository and the worktree path. This keeps a brief for one project from reaching a session on another, whatever its sandbox can write;
- the target thread's directory does not hold the repository's common git directory (`git rev-parse --git-common-dir`), and the thread's sandbox cannot write it elsewhere. The sandbox lets the agent write at or below its own folder and its extra writable roots, and `git worktree add` writes the branch and the worktree's registration into the common git directory. A repository that is itself a linked worktree can keep that directory somewhere else;
- the common git directory is the `.git` directory directly inside the thread's directory, or lies inside it, as a submodule's does (`.git/modules/<name>`), and the thread's writable roots do not cover it. The sandbox keeps that directory read-only (measured 2026-10-01 with Codex started inside the repository). The submodule case follows from that and was not measured.

For the common git directory `threadRefusal` uses the predicate `gitAccess` uses for the commit paragraph: a path is writable in a root that holds it outside that root's own `.git`, and every path is writable under `dangerFullAccess`. For a Codex create job, `deliver` calls it from `messageForSandbox`, which `prepare` calls with the sandbox it read before it changes any setting, so the refusal and the paragraph come from one settings read and a refused job leaves the thread's settings as they were; a refusal there throws `SendRefusedError` and settles the job `refused`. When `prepare` cannot read the settings, `send` builds the message after it, with no sandbox. `liveSessionCwd` checks pi and omp jobs and existing worktrees before `send` records the job, and counts only the folder. Measured: Codex 0.178.0 started with `--add-dir <repo>/.git` in the repository reports that path in `writableRoots` and its agent commits (`test/protocol.e2e.ts`, settings and commit facts, 2026-12-17); on 0.179.0 a permission profile that extends `:workspace` with `"<repo>/.git" = "write"` lets `git commit` and `git worktree add` through the seatbelt, and the same profile without that entry does not (`codex sandbox -P`, 2026-12-19).

A path that does not exist yet is made canonical through its nearest existing parent, so a symlink or a trailing slash still leads to one lock.

For an `existing` brief the thread check is relaxed the same way: the thread's directory may be inside the worktree, as before, or hold it. A follow-up brief for a worktree Codex created is an `existing` brief, sent to the same thread in the folder above.

The job record gets a `workspace` field: `{ kind: 'existing' }` or `{ kind: 'create', repo }`. A `create` job's baseline is the base commit with no modified paths, because a fresh worktree has none. The lock and the one-open-job rule use the worktree path for both kinds.

The message for every job names the worktree, because a thread above it starts in the wrong repository:

```
Work only in <worktree>; run every command and git command there.
```

A `create` job's message starts with the exact command, built by claude-errands from the validated fields:

```
First create the job's worktree: git -C <repo> worktree add -b <branch> <worktree> <base commit>
```

Every argument in it is quoted for a POSIX shell (wrapped in `'`, each `'` inside written as `'\''`). A path with spaces stays one argument, and a branch name git accepts, such as `job;printf`, is not run as a command.

When the turn ends, `wait` checks a `create` job's worktree before it reports changes. Each check that fails is named in the error:

- the path exists and is the root of a git work tree;
- that work tree belongs to the job's repository (`git rev-parse --git-common-dir` resolves to the repository's);
- it is on the job's branch;
- the base commit is an ancestor of its `HEAD`.

If any check fails, a turn that failed is reported `failed` with its error and the failed checks, and a turn that completed is reported `no-worktree` with the failed checks as the error; either way the final answer is kept verbatim and there is no change report. Otherwise the outcome is classified as for any job and changes are reported against the base commit.

Not covered: two open `create` jobs that name the same new branch at different paths. The second `git worktree add` fails, and that job ends `no-worktree`.

Not covered: another process that creates the same path and branch between the send and the agent's `git worktree add`. The agent's command then fails, yet the worktree passes every check, and the other process's commits are reported as the job's. This is the trust model claude-errands already has for an existing worktree, where edits by anyone else during a job cannot be told apart from the agent's. The agent's final answer would say the command failed.

`send` copies the validated brief to `jobs/<jobId>.brief.md` and the agent is pointed at that copy. The job record is built from the same copy, so the brief the agent reads is the brief that was validated, even if the author edits or deletes the original afterwards.

### What the agent is told

`send` points the agent to the brief copy with this message. For a `create` job, the worktree command comes first.

```
Claude handed you this part of the task and is building another part in parallel. Read <absolute path of the job's brief copy> in full. This is your share of the work. Build and check it. If anything in the brief is wrong or blocks your work, say so in your final message. This is job <jobId>.
Work only in <worktree>; run every command and git command there.
```

A Codex job's message ends with a paragraph on the `message_claude` tool, for an agent that has it: what to send Claude, not to report routine progress, and that a question the agent cannot go on without goes out with `blocked` set to true before it ends its turn.

A talk's message names no worktree and gives no commit rule. This is the one for a proposal, before the same paragraph on the tool:

```
Claude wants your say before anyone builds. Read <absolute path of the job's copy of the file> in full. This is job <jobId>.
The repository is <repo>.
Answer in your final message: what you agree with, what you would change and why, and what you propose in its place.
This is a discussion, not a build. Your sandbox is read-only until this turn ends. Change no file with any tool and make no commit.
```

A review's message has these lines in place of the first three:

```
Claude asks you to review the other side's work before it is merged. Read <absolute path of the job's copy of the file> in full. This is job <jobId>.
Review exactly the commits <base>..<head> in <repo>, whatever its branches hold by now. Your verdict holds for commit <head> alone.
Open your final message with your verdict on that commit, then list each finding with its file, line and evidence.
```

An answer to a message with no job has a proposal's lines, except the first and the third:

```
Claude is answering your message from this Codex conversation. Read <absolute path of the job's copy of the file> in full. This is job <jobId>.
Read the answer and address any remaining question in your final message. Do not start implementation work.
```

### Jobs and the remembered target

State lives under `${XDG_STATE_HOME:-~/.local/state}/claude-errands/`.

- `jobs/<jobId>.json`, mode 600: job id, transport, target, the exact message the agent is sent, original brief path, worktree, branch, base commit, hashes of paths already modified at send time, the branches ahead of the base commit at send time and the commits they pointed to, allow-list, Claude session id, time sent, delivery state, and the outcome once captured.
- `jobs/<jobId>.brief.md`: the brief copy the agent reads.
- `messages/<jobId>/<messageId>.json`: one message from the job's agent, described under "Messages during a job".
- `inbox/<Claude pid>-<start second>.json`: the messages Codex sent one Claude Code process with no job, described under "A message with no job".
- `targets/<CLAUDE_CODE_SESSION_ID>.json`: the default target for this Claude session. Refused sends, answers and follow-ups to answers leave it unchanged.

The record is written with delivery state `sending` before the transport's `send` is called, and becomes `sent` when it returns. A job refused before the queue call is settled with delivery state `refused`.

A failed `send` does not prove the daemon rejected the job: the response can be lost after the daemon accepted it. So the record is never deleted on failure. `send` polls once for the job id. If the job is in a live thread's queue or has a turn, delivery state becomes `sent` and `send` succeeds. Otherwise, including when the job is parked on a closed thread or that poll itself fails, it becomes `unknown`, and `send` exits non-zero printing the job id and the error. claude-errands never sends a job twice; `wait <jobId>` on an `unknown` job reports what the daemon shows. Whether Codex deduplicates on `clientUserMessageId` is not assumed.

A thread found closed (status `notLoaded`) is a refusal, not an unknown delivery: `thread/queue/add` accepts a job for a closed thread, so the `send` path has to look at the status itself. Found before the job is recorded, nothing is written. Found by the transport's read just before the queue call, the job is settled as `abandoned` with delivery state `refused`, which frees its worktree, and `send` exits non-zero with no job id. `notLoaded` is the only status refused: after its TUI exits, codex-cli 0.167.0 keeps the thread loaded and `idle` for about a minute (measured 2026-11-09 on threads with no turns, three runs, 49 to 63 s, the same after `/quit` and `kill -9`), and a job sent to it in that time runs with no pane to answer an approval. The daemon does not report whether a client has the thread open, and a TUI's command line and working directory do not identify its thread (`codex -C <dir>` keeps the launch folder as its process directory), so `send` does not try to tell. `wait`'s approval stop is what surfaces such a job. The status check and `thread/queue/add` are separate calls, so a thread that closes between them still gets a job id; `wait` reports that job as parked at its first poll.

One job per worktree at a time. `send` refuses when another job record for the same canonical worktree path has no captured outcome, naming that job. Two jobs editing one worktree cannot be told apart by git, so claude-errands does not allow it. Claims of one worktree take turns under a `locks/worktree-<hash>/` directory lock, so of two or more sends that find the holder's job settled, one takes the worktree and the rest find it held. `abandon <jobId>` marks a job's outcome as abandoned so the worktree can be used again; it does not stop the agent.

Job ids are `errand-<uuid>`.

### Messages during a job

Added 2026-12-29. Claude and a Codex agent can each send the other a message while a job runs, without a brief. pi and omp jobs have none.

**The agent's tool.** A tool call replaces marker lines in the agent's text: it says which words are for Claude, and Codex puts the thread, the turn and the call id in the call's `_meta`, where the agent does not write them. `codex/server.ts` maps the turn to a job with `jobOfTurn` in `codex.ts`, checks that the job went to the calling thread, and stores the message. The job comes from the turn, not from the newest open job of the thread, because the person can type in the same thread between two jobs. The server is written against JSON-RPC lines directly, with no MCP library. It splits its input at `\n` alone: `node:readline` also splits at U+2028 and U+2029, which JSON may hold inside a string.

**The store.** One file per message, under the job's folder. `storeMessage` numbers and writes a message under the job's record lock, the lock `settleJob` takes, so a message is stored either before the outcome or not at all, and two calls at once get two numbers. The call id makes a repeated call give back the message its first run stored. `requireJobId` checks the job id before it becomes a path, and a message id that Claude types only selects among the stored messages.

**Waking Claude.** `wait` runs as a background command, and its end is what wakes Claude. For that reason it ends on a message, and Claude starts it again. Printing a message does not prove that Claude read it, since someone can stop the command after it printed. The message comes back until `--seen` acknowledges it. A `wait` that ends on a message writes its poll counts and the time of its last poll to `polls.json`, and the next one goes on from them. Each `wait` polls before it looks for messages when its poll is due, so messages cannot keep the approval stop from being reached. Each look for messages also reads the job record, so `wait` reports an outcome that `abandon`, a drain or another `wait` stored within a second, not `still running`.

**Untrusted text.** The agent's text can quote a web page or a file. `shownMessages` prints every line of it after `> `, without escape sequences, control characters, text direction controls or tag characters, cuts it at 4,000 characters, and says that it is the agent's and approves nothing. The other way, each message of `tell` opens by saying that it is from Claude and not from the person, and `quoted` prints Claude's text in the same form, uncut: a follow-up job's message has lines of claude-errands before and after it.

**`tell`.** `steerJob` in `codex.ts` adds the message to the running turn and reports one of six results. Only `sent` marks messages as answered, and only those `--answers` names: Claude also tells the agent things that answer nothing, and a question cleared by accident would let the queued job go out. `tell` prints that the message went out before it records the answers, so a failed write does not read as a failed send. `unknown` is never sent again. A turn that has ended is not followed up by itself: `--follow-up` makes a new job through `send`'s own steps, under the old job's brief.

**`blocked`.** A turn that completes on a question looks finished, and the job queued behind it would go out. When a message marked as blocked has no answer, `storeOutcome` records `blocked` in place of `completed`, with the ids of those messages. It reads them under the job's record lock, after the change report, so it misses none stored meanwhile. Then `nextStep` cancels the queued job as it does for any end but `completed`.

### A message with no job

Added 2026-12-31. Codex can also message Claude in a turn that the person started. `docs/REFERENCE.md` has the tool's answers, the text Claude reads and the limits.

**Which Claude Code.** `jobOfTurn` separates a turn that no job started (`none`) from one whose job it cannot find (`ambiguous`), and only `none` goes on. `threadCwd` reads the thread's folder from the daemon. `store` in `inbox.ts` compares it with the project folder of each Claude Code that listens, with symlinks resolved, and takes the nearest one at or above it. When more than one has that folder it stores nothing and returns them, so that the person picks.

**The store.** `inbox/` holds one file per Claude Code process, named after its pid and the second it started, so a later process with the same pid is another listener. Picking a listener and finding a repeated call read every file, so one lock covers them all. `store` runs `ps` once. It removes the file of each Claude Code that has ended, and passes over a listener whose reader process has gone.

**Why a held child.** `wait` cannot wake Claude here, because there is no job to wait on. The mod's watch loop could look at the inbox, but it does not run while a tool call runs (measured on Claude Code 2.1.352, 2026-12-18), and it looks only every 5 to 60 seconds. For that reason the mod holds `cli.ts listen` with `$.process.spawn` from `session.start` on, and the child looks once a second. The mod heard such a child during a running Bash call (measured on Claude Code 2.1.358, 2026-12-31).

**From the child to Claude.** The child prints each message with the finished prompt, because the mod cannot import `src/`. The mod gives that prompt to `$.prompt.submit` with `wait: false`, and with neither `asUser` nor `consent`, so it counts as the plugin's words and not as the person's. With Claude idle, a turn started after 67 ms. With Claude busy, the prompt entered the running turn after the tool call (both measured on Claude Code 2.1.358). The transcript names the plugin on that row.

**Twice rather than never.** Printing a message does not prove that Claude has it. The mod runs `cli.ts heard` only when `$.prompt.submit` has settled without a drop, and again every 15 seconds while that run fails. Until one works the message counts as unheard, and a child that starts again prints it again. The mod remembers the messages it has submitted since it loaded, so one load submits none of them twice. The next load does not know them: a reload before the submit has settled, or before `heard` has worked, can hand Claude a message a second time. Marking the message before the submit would lose it when the submit fails. Only the newest child can mark a message, so when that child prints one the mod has submitted, the mod runs `heard` again with its pid. A dropped message waits for the next load.

**How the child ends.** The mod's loop over the child's output keeps it alive, so unloading the module kills it. That is how a reload replaces it. The listener's record names its newest reader, and an older child that finds another pid there ends. A child also ends when Claude Code, its parent process, has gone. The mod starts a child that failed again after 15 seconds, and leaves one that ended with exit code 0.

**Who does not listen.** The mod holds no child when `session.start` says `isInteractive: false`, as for `claude -p` and the SDK. A teammate in a pane of its own is a second Claude Code in the same folder, and Codex would ask the person which one each time. The child finds `--parent-session-id` on the command line of its parent process there and ends without listening.

**The answer.** Ruled 2026-12-31. Claude may answer what Codex asked without asking the person, and nothing more. Handing over work, a split, work that Codex proposes and anything beyond the answer still need the person's yes. The answer is a talk about the repository of the thread's folder, so its turn runs read-only. Claude often wakes before Codex's turn has ended, and a talk needs an idle thread, so `send --answer` waits for that and checks the thread's folder again before it records the talk. It does not write the remembered target. Otherwise Claude's next brief would go to whichever session asked last. A loop cannot run by itself: only a turn that the person started has no job, and what Codex says in the answer's turn goes to `wait`.

### Talks

Added 2026-12-29. A talk is a read-only discussion with a Codex thread: about a proposal, a review of exact commits, or Claude's answer to a message with no job. `send <file> --talk --repo <path>` sends the first two, `send <file> --answer` the third, and `docs/REFERENCE.md` has the commands, their refusals and their report.

**A record of its own kind.** A build's record always has a worktree, a branch, a baseline and an allow-list, and a talk has none of them. A talk is a `TalkJob` with `kind: 'talk'`, and `isTalk` separates the two. `loadJob` and `storedJobs` give builds only, so the worktree claim, the change report and the queue never meet a talk, and `send --after <talk>` fails there. `captureTalkOutcome` stores no change report. `wait`, `tell` and `abandon` load either kind and keep one path for messages and `blocked`.

**The purpose.** `resolvePurpose` in `talk-job.ts` turns `--repo` into the root of its working tree and `--base` and `--head` into full commit ids, and checks that the base is an ancestor of the head. A follow-up copies the ended talk's purpose, so it cannot move to other commits, and one on an answer is an answer too.

**The order of the settings.** `talkTransport` in `codex.ts` has two operations, `sendTalk` and `restoreTalk`, both under the thread's settings lock. `sendTalk` works in this order:

1. Journal. `narrowThread` settles what an earlier job or talk left, checks that the thread is idle with an empty queue, reads its settings, and writes them and the read-only ones into the record, marked `beforeQueue`.
2. Narrow, then read back. It sets `readOnly` without network and approval policy `never`, reads the settings, and refuses the talk when they differ. It changes nothing on a thread that has them already and runs under no permission profile.
3. Queue. `beginTalkDelivery` clears `beforeQueue` only while the talk is still open, in the lock `abandon` takes, and `thread/queue/add` follows.
4. See the turn start. It looks at the queue and the turns every 100 ms, for up to 5 seconds. When the thread is active and the talk is still queued, another turn was first. Then, and when the 5 seconds are over, it deletes the talk's submission, restores and refuses. When Codex does not confirm the deletion, the queue may still hold the copy, and the talk stays open with an unknown delivery.
5. Restore, then read back. `restoreThread` puts back only the values the talk set, and a named permission profile goes back by its id. The sandbox and the profile count as one value, because setting one changes the other. When the person has picked a profile meanwhile, only the approval settings go back, in an update that names neither the sandbox nor the profile. When the read-back differs, the record keeps the settings it set and the ones it read as `mismatch`, and the next attempt retries only what still reads the same.

The thread must be idle with an empty queue because settings belong to the thread: the read-only ones would apply to any other turn that starts.

**What makes a restore safe.** A talk that is still queued when its thread gets writable settings back would run writable. After step 3 `recoverTalk` restores only on proof: the talk has a turn, or `thread/queue/delete` answered `deleted: true`. `deleted: false` can mean that the turn started, so it reads the queue again and then looks for the turn. Before step 3 the `beforeQueue` mark is the proof. `wait`, `targets` and the next `send` delete a submission they find queued and settle the talk as `refused`. When they find neither a submission nor a turn, they leave the restore pending. `abandon` takes that for proof too, reading the queue before the turns, so that it does not miss a copy on its way from one to the other. A restore that fails stays in the record as `pending` with its reason. A second `abandon` drops it, and prints the settings to set by hand, only when it has the proof and the restore fails again.

**What this does not prove.** Codex has no call that sets the settings and queues the talk at once. When the person changes the settings after the read-back and before the turn starts, the turn runs with theirs. A talk whose queue reply got lost can start in the same way before the next check. The record then says that the settings are back, and nothing shows that the turn could write.

**Why the settings go back so early.** A running turn keeps the sandbox it started with, so the settings can go back at its start (see "Read-only turns" under "Protocol notes"). Held to the end, they would make the person's next turn read-only and stay in place when no `wait` runs. This costs something after a daemon restart. Codex did not continue a turn whose thread had its own settings back, in the 60 seconds the measurement watched, so the talk ends `failed`.

**What read-only covers.** The sandbox stops shell commands and patches. MCP servers run outside it, which is why `message_claude` works during a talk, and why another server's tool could still write. The talk's message asks the agent to change nothing with any tool. Nothing checks that.

**Rules without code.** The person's consent, the one answer that needs none (see "A message with no job"), the two rounds, the verdict that holds for one commit, and the handoff that needs an acceptance are texts: the planning prompt and the note in `hooks/register.tsx`, the `send` skill, and the skill Codex loads. Claude keeps the split, the answers, the verdicts and the handoffs in one file per task. claude-errands neither stores nor checks them.

### Queued jobs

`send <brief> --after <jobId>` records a job to go out once the job before it ends clean, so Claude can hand an agent its later parts at the split instead of waiting on each turn. It writes a queued record and an empty `queue/<jobId>` file, and prints the id.

A stored record is one of two kinds, told apart by `delivery`. A queued record holds the target of the job before, the brief paths, the Claude session id, `after`, `queuedAt`, the Claude pid, Claude's access at queue time (a mode and `networkAllowed`, or the reason it had none) and an outcome. It holds no worktree, branch, baseline, message or settings. A sent record has the fields above. Every reader narrows on `delivery` before it reads a worktree or settings, so `openJobFor`, the worktree claim and the settings scans never see a queued job. Records written before queued jobs existed are all sent records.

Queue time runs `parseBrief` only. The workspace check, `liveCwd`, `threadRefusal`, `openJobFor`, the worktree claim and the baseline run when the job goes out, because the job before may be the one that creates the worktree.

`drain` sends queued jobs. It lists `queue/`, not `jobs/`, and takes an entry only when the record's Claude pid is the drain process's parent pid and that parent started no later than the record's `queuedAt`: the mod's `$.process.run` child has the Claude process as its parent, and a process that took the pid of an exited Claude does not take that Claude's jobs. Only an entry with the parent's pid runs `ps`, once per run, and a `ps` that fails ends the run: a Claude Code process runs it only while a waiting entry carries its pid. `ps` prints start times to the second, read under `LC_ALL=C TZ=UTC`, so only a later second counts as later; the count `drain` prints leaves out the jobs it does not take. `send --after` takes that pid from the session's newest mode record at any age, and refuses when there is no record or the pid is not an ancestor of the send. `drain` removes an entry whose record already left `queued`, in a run that ended before it removed the entry. For each job it takes:

1. When the job before went out and has no outcome, one poll. `ended` and `dropped` settle it through `wait`'s own steps: restore the settings, capture, `settleJob`, where an outcome stored meanwhile wins. `interrupted` and `lost` stay with `wait`, since one run cannot apply their 5-second and 3-poll rules. A poll that fails leaves the queued job for the next drain, with the error on stderr.
2. `nextStep(predecessor)` in `queue.ts`: `wait` while the job before has no outcome; `send` when it ended `completed` with nothing outside its allow-list; `cancel` with the error otherwise, which settles the queued job `abandoned`.
3. Claude's newest mode record names `plan`: the job stays queued, as `send` refuses in plan mode.
4. Promotion. The slow checks run first. Then `updateJob` replaces the queued record with the whole `sending` record in one write, only while the record still waits in the queue, and the drain that loses that compare-and-set stops there. The claim, `transport.send` and the delivery record are `send`'s own code. A check that fails before that write settles the queued job `abandoned` with the error, so `wait` prints it; nobody reads `drain`'s stderr. A claim that throws, such as on a lock file that names no job, settles the sent record `refused` with the error, in `send` too. The queue entry goes after the delivery; the next drain removes an entry that a failed delivery leaves behind.

A queued job settled before it went out keeps delivery `queued` with an outcome, so a sent record always has the fields a sent job needs. `drain` skips a job whose `after` was in `queue/` when the run began, so a job settled or sent in one run moves the job behind it in the next run. A cancel takes one drain per job down the list.

The settings of a job `drain` sends come from `queuedAccess` in `queue.ts`. It uses `decideAccess` with the mode stored at queue time only when the session's newest mode record, at any age, names that mode for the Claude process that queued the job. Otherwise the job keeps the thread's settings, with one reason: no mode known at queue time, the record gone, the record for another process, or the mode changed. The 60-second window `send` applies does not fit here: the job goes out minutes or hours after Claude last ran a Bash command.

`drain` prints `{"queued": <count>, "stopped": [<job>, ...]}`: this Claude's jobs still queued, and the jobs this run took out of the queue without handing them to their session. `drainOne` returns such a job in three ways. A cancel, and a check that throws before the `sending` record, count only when this run's `settleQueued` stored the outcome, as `cancelled` and `refused`: a job that `abandon` or another drain settled first is not this run's to report. After a throw past the `sending` record, `stoppedInDelivery` reads the job record: delivery `refused` gives `refused`, delivery `unknown` with no outcome gives `unknown`, and any other record gives nothing. A throw before that record never reads it, so of two drains at once only the one that settled the job or wrote its `sending` record lists it. The mod runs `drain` after each timed `nearby` check, awaited, with a 120-second limit, since settling a job and taking the baseline of a large folder can take over 10 seconds. The mod counts a failed drain as none queued and shows it with `$.ui.log`, a dim transcript line, unless the drain before it failed for the same reason: `watch` hands each drain the reason the one before it logged. A report with a key, a job key, a kind or a target id it does not know counts as a failed drain, so the mod keeps none of its jobs. While the count is above zero, the next check comes in 5 seconds.

`send` without `--target` uses the remembered target, which is written only after a thread takes the job, so a target `send` refuses with `--target` is not remembered. An answer to a message with no job never writes it. A remembered target whose thread later closes stays remembered, and `send` refuses it until `--target` names a live thread. With no remembered target it fails and prints the `targets` listing, so Claude can ask the person which thread to use. With `CLAUDE_CODE_SESSION_ID` unset, `--target` is required every time.

claude-errands cannot tell whether another session owns a thread. Choosing the target explicitly once per Claude session is the guard.

### Edit reminder

The footer mod, `hooks/register.tsx`, runs `nearby <project root> --session <Claude session id>` in its watch loop and keeps the last check in the `agentsNearby` state atom. Beside the watch loop, a `tool.call` hook on Edit, Write and NotebookEdit lets the tool run first. It returns the result unchanged unless the model made the call in the main conversation (`next.origin.plugin` is `engine`: a plugin's own `$.tool.call` gets no context to the model), the edit succeeded, and it touched a project file: one under `$.session.root()` with no name below the root that starts with a dot.

`nearby --session` gives each idle session `jobs: {open, last}`, and `null` to a busy one. It reads the job records only when it lists an idle session, once per run. A record counts for a listed session when its target is that session's id and it either waits in the queue under a Claude pid that `drain`'s parent rule matches, or went out with the `--session` id as its `sessionId`. `open` counts the waiting queued records and the sent records with no outcome; `last` is the id of the newest by `sentAt` or `queuedAt`. Talks count in both, so a session in a discussion draws no reminder.

A second atom, `reminded`, maps each target id to the `jobs.last` of its last reminder. A session is due when open and idle, with `jobs.open` 0, and `reminded` has no key for it or holds another `last`. When the stored check names a due session, the hook runs one fresh check with an 8-second limit. It runs no `drain` after it and does not move the watch loop's next check. It records a fresh check that succeeds through the `record` function the watch loop uses, so notifications and Claude's note follow it as they follow a timed check. It then works out the due sessions again from the recorded state and claims them inside one `update` of `reminded`. Nothing but `/clear` removes an id from `reminded`, so a session that a check left out, or that closed and opened again, is not reminded again at the same `last`. `update` runs its change again on a conflict, so two edits at once claim each session once. A fresh run of `nearby` that fails or runs out of time goes to `$.ui.log` and changes neither atom. The hook records a fresh check in which one agent's check failed like any other. Only the other agent's sessions can then be due, so while that agent's check keeps failing, later edits run no check. `/clear` empties `reminded`. An ended talk is a new `last`, so a line can come before the person has approved any split. That is why the line asks only for a part that an approved split has left, and asks Claude to invent none and to share nothing the person has not approved.

The mod keeps `agentsNearby` under the shape tag `jobs-from-claude`. Plugin state outlives a reload, and a check stored in an earlier shape, whose idle sessions carry no `jobs`, then reads as no check yet.

### Stopped queued jobs

The mod adds the jobs of each drain report to the `stoppedJobs` atom in one `update`, oldest first, each job id once. The atom holds the jobs Claude does not know of yet. `parseStoppedJob` reads each job's agent from its target id once, at the report, and the atom keeps it with the job under the shape tag `with-agent`, so the line for a job needs no lookup that could fail. A list an earlier mod stored without the agents reads as empty after a reload. The outcome stays in the job record, which `wait` reads, so the mod writes no job record. Three places read the atom:

- Two `tool.call` hooks, one matching `REPL` and one with no matcher, let the call run, then take the whole list in one `update` that empties it and add a line per job to the call's context. Code Mode raises a script as one `REPL` call, which only a hook whose matcher names `REPL` hears. The hook with no matcher hears every other tool and each call a script makes. In this harness a `REPL` call returns as soon as Claude Code dispatches its script, so the script's calls end after it. Claude Code drops the hook messages of one script's calls past a cap of 50 messages or 50,000 characters, so once the `REPL` hook has heard Claude's own call, a flag in `register`'s closure stops the hook with no matcher from adding lines, and the jobs wait for the next `REPL` call or prompt. Without Code Mode the flag stays off and the hook with no matcher adds the lines at Claude's next call of any tool. Emptying the list in the claim keeps each job to one line when two calls end together. A subagent's call, another plugin's own call and a refused call leave the list; a call that failed reaches Claude, so it takes the list. Each registration calls `tellStopped` itself, since TypeScript types `next` per matcher and one function under both matchers fails to compile. `types/index.d.ts` declares the `REPL` tool's input in `BuiltinToolInputs`, because `claude plugin validate` checks the hooks against a tool list without Code Mode.
- `prompt.submit` adds a line per job beside the agents note, unless the prompt is a slash command (it has `e.command`), which may run without reaching Claude. It takes the jobs in one `update` before the prompt goes in, so a tool call of a running turn that ends while the UserPromptSubmit hooks run does not tell them too. A prompt that does not enter, or whose `next` throws, puts them back ahead of any job a drain added meanwhile.
- The footer shows `<count> queued job(s) stopped: <reason>` in the warning color while the list is not empty, after the failed checks and before the button, with the oldest job's reason, cut to 80 characters as a failed check is.

`/clear` and a compaction keep the atom. Claude never gets a job's line when a drain stops at its 2-minute limit or fails after it settled the job, when the mod cannot store a report's jobs, in a session whose mod predates the `stopped` key, which shows a `drain failed` line in the transcript at each check until `/reload-plugins`, and for a job an earlier mod stored without its agent, which the shape tag drops at the reload. The job record keeps the outcome in each case, and the send skill's background wait prints it.

### Outcome

`wait <jobId>` polls every 30 seconds. When the turn ends, it reports the outcome and gathers git facts if the worktree passes its checks.

| Outcome | When |
|---|---|
| `completed` | turn completed with or without a final answer and any required worktree checks passed |
| `blocked` | turn completed, its worktree checks passed, and a message its agent marked as blocked has no answer |
| `failed` | turn status was not `completed` |
| `no-worktree` | turn completed, and a `create` job's worktree is missing, belongs to another repository, is on another branch, or does not descend from the base commit; or the job's worktree leads git to another git directory than at the send |

The outcome is stored in the job record the first time it is captured. A later `wait` on the same job prints the stored outcome and gathers nothing again, so edits made after the capture are never attributed to the job. Edits by anyone else between the turn ending and the capture (at most one polling interval) cannot be told apart from the agent's; the README says so.

A `lost` state must be seen on three consecutive polls before `wait` exits non-zero with "job is in neither the queue nor the turns". Waiting forever on a lost job is not acceptable, and neither is giving up on one reading. A `closed` state is a definite reading, so `wait` exits non-zero on the first one, naming the thread.

A Codex daemon restart, such as `codex app-server daemon restart` or a daemon update, ends the running turn as `interrupted`. Codex then continues the work in a new turn, which holds no user message and names the interrupted turn as its `rootTurnId`. `poll` reports the last turn that names the job's turn, or a turn already followed from it, as its root in place of the job's own turn, so `wait` follows the job to the end of the turn that resumed it, takes the final answer from there, and prints `Resumed after a Codex server restart: yes`. An interrupted turn that nothing has continued is either one the person stopped or one whose continuation has not started yet, so `wait` reports it `failed` only once it has read that way, on every poll, for 5 seconds. A person who resumes an interrupted turn by hand starts a turn that is its own root; `wait` does not follow that one, and reports the job `failed`. The outcome is written once and frees the worktree, so a job reported `failed` while Codex still worked on it would let the next brief into the same worktree.

`wait` prints the final answer through `quoted`, as it prints the messages of a job: each line starts with `>`, and escape sequences and other control characters except tabs are left out of the answer. No line of the answer can then pass for a line of the report. The job record keeps the answer as the agent gave it. Claude reads the answer to tell finished work from a question or a refusal. If the turn has no final answer, Claude checks the commits and change report and tells the person what it found.

Every outcome also prints:

- the final answer, quoted, or a line saying the turn had none;
- the commits on the worktree's branch since the base commit, one line each;
- files changed since the base commit, committed or not, that match no allow-list entry, under the heading `Outside allow-list`;
- under `Brought in from <branch> at <commit>, not counted against the allow-list`, files outside the allow-list that came with another branch's commits. `send` records each local and remote-tracking branch that holds commits the base commit lacks, with the commit it points to. At capture, the upstream commit is the newest commit on the job's branch since the base that one of those recorded commits already held. It counts only when a recorded branch pointed at that very commit and the commit descends from the base commit. Then everything between the base and it is the other branch's and everything after it is the job's: a path that differs between the upstream commit and `HEAD` is a candidate for `Outside allow-list`, and a path that differs between the base and `HEAD` but is the same at the upstream commit and `HEAD` is listed here, unless it has an uncommitted change or was already modified at send time. Trees are compared, not commits, so an edit the agent makes inside a merge commit, on top of an upstream change, or to delete an upstream file stays under `Outside allow-list`, and the commits list leaves out the commits the upstream commit holds. Nothing counts as brought in, and every changed path is reported as before, when: the branches recorded hold none of the job's commits; the commits reached a branch after the send, since nothing in the commit graph tells a fetch from a push; the job sits on part of a recorded branch and not at the commit it pointed to; or the base commit is no ancestor of the upstream commit, as when the job's rebase rewrote commits made on the branch before the job, or the job merged a branch that forked before the base. In those last cases trees cannot separate the job's changes from the other branch's, and reporting too much is the safe side. A branch the agent creates, moves or pushes onto its own commits brings nothing in. A job record without recorded branches reports every changed path as before;
- whether the worktree has uncommitted changes;
- under `Modified before this job`, any path outside the allow-list that was already modified or untracked at send time, whose stored state is unchanged and which the job did not commit. If the state differs, or the path was deleted or restored since, it is listed under `Outside allow-list` like any other change. A link that points elsewhere counts as changed, even at a file with the same content, and an edit of its target alone leaves the link unchanged. For a nested repository only the commit that `HEAD` names counts, so uncommitted changes inside it do not show.

Globs are matched with Node's `path.matchesGlob` against paths relative to the worktree root.

**Programs a repository names.** Added 2026-12-30. claude-errands runs git outside the agent's sandbox, in a repository whose git settings the agent can often write. The sandbox locks only the `.git` of the thread's own folder. A repository nested below that folder is open to the agent, and so is the `.git` file of a linked worktree below it, which can lead git to a directory the agent made. Measured on 2026-12-30 (git 2.54.0, codex-cli 0.180.0): a program planted that way ran outside the sandbox from `wait`'s `git status`. Two things follow.

- `git.ts` keeps these programs from running, for each command: the file system monitor, hooks, the signature checker of `log.showSignature`, filter drivers, and the transports that fetch a missing object. A hook can be a file, which `core.hooksPath` stops, or since git 2.54 a setting (`hook.<name>.command`), which only `hook.<name>.enabled` stops. The person's own filter drivers are off too, because a driver can run what the repository's settings name. Measured with git-lfs 3.8.1 (`lfs.extension.<name>.clean`) and with a driver that calls `git <name>`, for which the repository can define an alias. Without its driver, git compares a Git LFS file with its pointer and finds it changed: 200 of 200 files in a fresh worktree. For that reason `changes.ts` compares such a file with its pointer itself. `git status` leaves out uncommitted changes inside submodules, because it would run git with the submodule's settings to find them. This needs no comparison with an earlier state, so it holds for an abandoned job too. Git before 2.31 ignores the settings that turn off filter drivers and hooks, so `git.ts` refuses it, and it runs no command in a repository whose settings git cannot list. `test/planted-programs.test.ts` springs each trap with plain git before it checks claude-errands. A new git command in `src/` needs a look at which programs git runs for it.
- `git-setup.ts` records at the send where the worktree leads git, and a hash of each repository setting and hook, never a value: a setting can hold a credential. A hook that cannot be read as a file is recorded as such, so an agent cannot stop `wait` with one. A created worktree is compared with the record of its repository, because it can have settings and a relative `core.hooksPath` folder of its own. claude-errands cannot make Claude's own git commands safe, so `wait` names what changed. A worktree that leads git elsewhere gets no change report, since its commits and index would be those of another directory. A process the agent left running can still change the settings after the check.

**Commits for the agent.** Added 2026-12-30. Codex keeps the `.git` of the thread's own folder read-only, so an agent there cannot run `git commit`. Opening the directory to the agent would let it change hooks and settings. Instead `commit_changes` in `codex/server.ts` takes a message and exact paths, and `commits.ts` makes the commit outside the sandbox. `docs/REFERENCE.md` has the tool's answers and what it refuses.

- **The grant.** `send` writes `commitGrant` into the job record: the git directory, the common git directory and the branch. `commitGrantFor` gives one only when the sandbox can write neither directory and the git directory is the worktree's own `.git` or a registration directly in `<common directory>/worktrees` whose `gitdir` file points back at the worktree. The sandbox check alone does not prove that the agent did not make the directory: a workspace-write agent can write `/tmp` and `$TMPDIR`, and a copy of a registration there, with its `commondir` at the real `.git`, passed it. `withCommitGrant` checks the directory again before each commit.
- **The worktree is data.** Every git command names the granted git directory, and its work tree is that directory or a private folder in it. Git then reads neither the worktree's `.git` file nor its `.gitattributes`. `commits.ts` opens each file itself with `O_NOFOLLOW_ANY`, which fails on a symbolic link anywhere in the path, and writes a copy into that private folder. `git --attr-source=<parent> update-index --add` takes the copies into a private index that starts from the parent commit, so line endings and file modes come out as with `git add`. `git hash-object` instead turned files whose committed version has CRLF into LF (measured with git 2.54.0). Folder and index lie inside the git directory because the agent cannot write there. In `$TMPDIR` an agent could swap the folder for a link and have the tool overwrite a file named `index` elsewhere (measured). `git commit-tree` then makes the commit. It runs no hook and no signing program, so the tool refuses a repository where `git commit` would run one.
- **Index first, branch last.** `git read-tree -i -m <parent> <new>` brings the worktree's index to the new commit in one step under git's index lock. It keeps what the person staged in other paths and refuses when they staged another version of a requested path. Then `git update-ref --no-deref <branch> <new> <parent>` moves the branch only from the parent. A process that dies between the two leaves the files staged and no commit, and a call with the same paths commits them while the job can still commit. With the branch first, a crash there showed each committed file as both staged back and changed (measured with git 2.54.0).
- **No commit after the report.** `wait` writes `commitsClosedAt` under the job's lock before it reads the changes, and a commit runs under the same lock. The report then holds each commit, and the tool refuses a later call. Reading the report under that lock instead would be less code, but one report took 27.7 seconds and other commands wait 5 seconds for the lock.

Two limits stay. claude-errands cannot read the Codex daemon's `$TMPDIR`, so its own and `/var/folders` stand in for it. And it trusts a repository that an earlier session could write, as the person's own git does.

While waiting, a change to `waitingOnApproval` is printed once as a line so it shows in the background task's output; the wait continues. When the turn is still waiting on 5 polls in a row, about two minutes at the default 30-second interval, `wait` exits 3 with a message naming the job and the thread, because a line in a background task's output reaches nobody until the task ends. The job stays open and `wait` can be run again.

`wait` exits 0 whenever it prints an outcome, whichever one, and when it stops on a message. It exits 3 for the approval stop, 4 for a pi or omp brief that has not appeared in its session (see "pi and omp sessions"), and 1 when claude-errands itself fails: daemon gone, job record missing, lost job. With `--timeout <minutes>` (default 110, under the two-hour limit of a background Bash task) it prints `still running` and exits 0; Claude runs `wait` again.

claude-errands reports. It never reverts, resets, or amends the agent's work.

### Skills

- **brief**: the template above, the rules that worked (one commit per finding, quote the failing test line before the fix, "where a finding and the spec disagree, follow the spec and say so", final message lists commit ids and what did not fit), and the instruction to keep Claude's and the agent's allow-lists disjoint.
- **send** runs `send` and starts `wait` as a background Bash task. Claude builds and checks its part while the agent works. Claude reports any `Outside allow-list` entry first. For `completed`, Claude reads the final answer. For finished work, Claude checks the commits, the change report and how the parts fit before merging. For a question, Claude sends a follow-up brief if the spec gives the answer. Otherwise Claude asks the person. For a refusal, Claude quotes the reason verbatim. With no final answer, Claude checks the commits and change report and tells the person what it found. The skill also covers messages during a job: reading and answering the agent's, and telling the agent when Claude's part changes what it relies on. It says when Claude may share a task in a talk, when it may answer a message with no job without asking the person, how each side reviews the other's exact commits before a merge, and what makes a handoff count.
- **message-claude**, which only Codex loads, says when to call `message_claude`, during a job and without one, what its results mean, what a message from Claude can and cannot ask for, how to answer a talk, and when a handoff counts.
- **commit-changes**, which only Codex loads, says when to call `commit_changes`, how to list the paths, and what to do after each of its answers.

### pi and omp sessions

pi and omp offer no socket or file that names a live TUI session (measured on pi 1.5.1 and omp 18.18.6: pi listens on nothing, omp's daemon client records name no session and survive SIGKILL). claude-errands ships its own extension, which both load with the same extension API, and `setup-pi` links it into their extension folders. The extension lists the session and takes briefs for it.

**Activation.** The extension knows its host at load: omp when `process.versions.bun` is set, pi when `PI_CODING_AGENT=true`; anything else, it registers nothing. At `session_start` it opens its socket only when `ctx.mode` is `tui`, stdout is a terminal, and, in omp, `ctx.agent.kind` is `main`. omp runs extensions for subagents too, so every event handler checks the same three facts before it touches the session's state.

**The live/ directory.** `<stateDir>/live/`, created with mode 0700. An existing one must be a directory owned by this uid with mode 0700, or the extension refuses to listen and `agents.ts` fails the pi/omp check: another user's socket there would let them impersonate a session. Each extension instance listens on `<agent>-<12 random hex>-<pid>.sock`, a name new on every listen, so an instance never meets `EADDRINUSE` on a path an earlier one used, even one a SIGKILL left behind. The pid is its host process's, so `agents.ts` can tell a dead session from a live one that refuses connections. Paths stay near 80 bytes under `~/.local/state`; macOS allows 103, and a longer one is refused with a notification in the TUI. On `session_shutdown` the instance closes its server and removes only its own socket.

**Protocol.** One request per connection, one newline-terminated JSON line each way. The request is `{"v":1,"op":"hello"}` or `{"v":1,"op":"send","job":"<job id>","session":"<session id>"}`; any other field, version or op, a field of the wrong type, a line that is not JSON, or more than 256 KiB without a newline gets `{"v":1,"error":"<what was wrong>"}` and the connection closes. The `hello` reply:

```json
{"v":1,"agent":"omp","instance":"0123456789ab","pid":123,"sessionId":"<host session id>","name":null,"cwd":"/realpath","status":"idle","turnStartedAt":null,"busy":false,"pausedOnBackgroundWork":false,"job":null}
```

`sessionId`, `name` (from `getSessionName()`) and `cwd` are read from the session manager when the reply is written, so omp's `/new`, which keeps the extension instance, shows without an event of its own. `job` is the job this instance has handed to its host, from dispatch until its run ends, or `null`; `wait` reads it to tell whether an approval belongs to its job. `busy` is true while a run is going, as this extension has seen it, or while the host says it is not idle (`ctx.isIdle()` false: pi from the start of a run, before `agent_start`, and while it compacts). It says the session may still take a brief it was handed; `wait` reads it to tell a stalled brief from one the session is preparing. `pausedOnBackgroundWork` is true while omp's run waits on a background job of its own: its last `agent_end` had `willContinue` and `awaitingAsyncWork` (`agent-session.ts:5379-5381`), and no `agent_start` has come since. omp is idle then (`isStreaming` false), yet the run is not over, so the extension holds its queue; `wait` reads the field to say why a queued job has not started. pi always reports `false`.

**Hardening.** The server and every connection carry `unref()`, so an open socket never keeps the agent from quitting, and an `'error'` listener: in the spike, a client that hung up before the reply raised an `EPIPE` with no listener, and omp exited. Socket callbacks run outside the host's handler guard, so the `'data'` handler, which parses and answers the request, catches any error and answers with it. Each connection has a 2-second idle timeout, and at most 8 are served at once; a ninth is closed.

**Status.** `working` from the first `agent_start` of a run until the run ends, which in pi is `agent_settled` and in omp is `agent_end` with `willContinue` not `true`. `agent_end` alone is not the end in either: both start further low-level runs for retries and follow-ups. `needsApproval` while an omp `tool_approval_requested` has no matching `tool_approval_resolved` (per `toolCallId`), an omp `ask` tool call has not ended, or a pi extension dialog is open (`ui_prompt_start` to `ui_prompt_end`); pi's built-in waits are invisible to extensions. `turnStartedAt` is the run's first `agent_start`, or for a pi dialog outside a run, when the dialog opened.

**Why hello, not connect.** With the event loop blocked, connect still succeeds at once: the kernel accepts into the backlog. In the spike a `hello` with a 1-second timeout timed out and answered after about 1.8 seconds. A dead process is the other way round: after SIGKILL the socket file stays, and connect fails at once with `ECONNREFUSED`. `ECONNREFUSED` alone is not proof the process is gone: on macOS a live listener that stops accepting, because its process is stopped (Ctrl-Z, SIGSTOP) or blocked long enough, also refuses once its accept backlog (128) fills with probes that timed out. Treating it as proof removed a stopped session's socket after about 130 probes, and after SIGCONT the session was never listed again. So `agents.ts` checks the pid in the file name: it removes the file when `kill(pid, 0)` fails with `ESRCH`, ignoring `ENOENT` when another Claude session removed it first. When the pid exists, or belongs to another user (`EPERM`), it lists the socket as unreadable, `not accepting connections`, and keeps it. A timeout is a live but busy session it must not remove either. The cost is accepted: when a dead session's pid is reused by another process, its stale file stays listed as unreadable until that process exits.

**Sending.** The request carries no text: any client that can connect could otherwise supply its own instructions under a valid job id. `cli.ts` writes the exact message into its own job record (`jobs/<job>.json`, mode 600) before it connects, and the extension reads it from there, so a forger needs write access to the state directory, not just the socket. `agents.ts` resolves the target to the one live instance whose `hello` names that session id; none is `TargetClosedError`, two or more is a refusal as ambiguous. The extension then checks, in order, and answers each failure with its own error:

1. `job` matches `^errand-[0-9a-f-]{36}$`.
2. The job record exists, has no outcome and a string `message`, and its `target` is `<agent>:<current session id>`.
3. `session` is the current session id, which catches a `/new` between list and send.
4. No other live instance answers `hello` with this session id: two pi TUIs can open one session with no lock.
5. It creates `agent-jobs/<job>.json` exclusively. The record is written to a file of its own name and hard-linked into place, so `link`'s `EEXIST` is the at-most-once claim and no reader sees a half-written record. If the file exists the reply is `{"v":1,"duplicate":true,"state":"<state>"}`, otherwise `{"v":1,"accepted":true}`.

A refusal is a `SendRefusedError` in `cli.ts`: the job is settled `abandoned` with delivery `refused`, which frees the worktree, and no job id is printed.

**The agent-jobs record.** `<stateDir>/agent-jobs/<job>.json`, mode 600, in a directory created with mode 700:

```json
{"state":"queued","agent":"pi","owner":"0123456789ab","pid":123,"sessionId":"…","message":"…","seq":1794322876757,"acceptedAt":"…"}
```

`state` moves `queued` → `dispatching` → `running` → `ended`, or from `queued` to `dropped` with a `reason` (`abandoned`, `session changed`, `the job record is gone`). `dispatching` goes straight to `ended`, `failed`, only when the host rejects the brief, and to `dropped` (`abandoned` or `the job record is gone`) when the CLI lets go of a job whose brief has not appeared. `dispatching` adds `dispatchedAt`, `running` adds `startedAt` and `merged`, and `ended` adds `endedAt`, `status` (`completed` or `failed`), `finalMessage`, `error`, `merged` and `userIntervened`. `message` is copied from the CLI's record, so a new owner can run the job without the CLI. `seq` orders the queue: the acceptance time in milliseconds, raised by one when two jobs share a millisecond. Only the record's `owner` updates it, by a temporary file and a rename that keep every other field, with two exceptions taken under the `agent-jobs/<job>.adopt` lock (created with `wx`, removed afterwards): a new owner adopting a queued job, and `abandon` dropping a queued job whose owner is gone.

**Dispatch.** The extension keeps a queue of the jobs it owns that are still `queued`, in `seq` order. It drains the head right after accepting a job, and within the end-of-run event itself, so the session is not left idle between one job and the next:

- If the CLI's job record has an outcome (`abandon` set one) or is gone, the head becomes `dropped` and draining goes on.
- If the session id is not the one the job was accepted for, the head becomes `dropped`, `session changed`. omp keeps the extension across `/new` and `/resume`, so this happens.
- If `ctx.isIdle()` is false, or this extension has seen a run start and not yet end, it tries again in 2 seconds: pi counts compaction as busy, and no end of run follows a compaction. Both checks are needed. pi clears its run flag before it awaits each extension's `agent_settled` handler in turn (`agent-session.js:739-745`), and omp's `agent_end` reaches extensions as a detached notification after `isStreaming` went false (`agent-session.ts:5921`). A job dispatched in either gap was failed by that run's end, then ran.
- Otherwise it writes `dispatching` and calls `sendUserMessage(message)`, in pi with `deliverAs: "followUp"` (see "The steer race"). Neither host expands prompt templates for an extension's message.

A dispatched job holds the queue until its brief appears and its run ends. If the CLI's job record gets an outcome first (`abandon`), or is gone, the job becomes `dropped` with that reason and the next job starts; while jobs wait behind it, the extension checks every 2 seconds. Its brief may still appear later; it then runs untracked, as any agent does after `abandon`. While `session_start`'s adoption runs, the queue does not drain, so adopted jobs keep their place ahead of a job accepted meanwhile. A drain that fails, as on a CLI job record that is not JSON, is reported in the TUI and tried again in 2 seconds, until one succeeds; the same error is reported once.

**Admission.** The job is `running` only once its exact text arrives as a user `message_start`. That is the one signal both hosts emit for an extension's message (measured 2026-11-10 on pi 1.5.1 and omp 18.18.6 under the pty harness):

- pi: `input` (source `extension`, the exact text), `agent_start`, then the user `message_start`.
- omp: `agent_start`, then the user `message_start`; no `input` event at all. omp emits `input` only for typed text (`modes/controllers/input-controller.ts:1089`) and rpc prompts (`modes/rpc/rpc-mode.ts:1905`), never from `sendUserMessage`. The approved design asked for `input` with source `extension` followed by `agent_start`; that cannot happen in omp, so the message is the signal and pi's `input` is kept as evidence for the error text only. This was decided on 2026-11-10.

The job is `merged: false` only when its message is the first user message of a run whose `agent_start` came after dispatch; otherwise it joined a run already going, `merged: true`. Since the queue dispatches only when this extension has seen every run end, a run that began after dispatch is one whose `agent_start` it counted after dispatch.

Before admission, a job is never failed on absence of evidence: no timer and no end of run fails a `dispatching` job. It ends `failed` only when the host rejects the brief:

- omp's `sendUserMessage` promise rejects (`PromptDroppedError`, or a collab guest): "the <agent> session did not take the brief: sendUserMessage failed: <name>: <message>";
- `sendUserMessage` throws: "… sendUserMessage threw: <message>".

Any other dispatched job waits for its message, however late, and is admitted when it appears. This departs from the approved design, which said a job with no `agent_start` 15 seconds after dispatch ends `failed`. That rule, and a later one that failed the job when a run that began after dispatch ended without its message, were replaced on 2026-11-10 after a review reproduced, with a stand-in host replaying each host's source, a job ending `failed` and then running:

- Both hosts stay idle while they prepare a prompt. omp awaits `waitForMaintenanceCleanup()`, a whole compaction, before it counts as streaming (`agent-session.ts:8731`, `session-maintenance.ts:2156-2165`). pi sets `_isAgentRunActive` only in `_startRun` (`agent-session.js:1488`), after it awaited the `input` handlers (1736) and `checkAuth` (1767).
- omp keeps a message an extension steered into a run across an Escape abort (`agent-session.ts:11087-11094`) and delivers it in a later turn, after that run ended without it.

pi reports its own refusals, such as no credentials, only to its error handler (`emitError`), which extensions do not see. Such a brief stays `dispatching`, and `wait` stops on it with exit 4 (see "Poll") so the person can look at the pane, wait again, or abandon it.

**The steer race.** Neither host starts a run only if idle, so a run can begin between the `isIdle()` check and the host taking the brief. The two hosts then differ (measured 2026-11-10):

- The extension passes no `deliverAs` to omp, so omp's `sendUserMessage` prompts with `streamingBehavior: "steer"` and queues the brief into that run. The promise settles at once, and the brief arrives as the run's second user message at the next turn boundary, with no `agent_start` of its own. In the spike it landed 3 seconds after it was sent, when the person's first turn ended. The job is `merged`. omp is never given a `deliverAs`: with one, its `sendUserMessage` queues the message without starting a run even when the session is idle (`agent-session.ts:11017-11061`).
- Without `deliverAs`, pi drops it: with a run going, `_preparePrompt` throws "Agent is already processing" (`dist/core/agent-session.js:1749-1752`), after the `input` handlers ran (1736), and the runtime hands the error to `emitError`. So the extension passes `deliverAs: "followUp"` to pi. Measured with the `pi race` scenario on pi 1.5.1: the probe started a run from the brief's own `input` event and held it 5 seconds; pi queued the brief as a follow-up; the probe's message got its answer (here the stale sign-in error), then pi continued the same run, with a second `agent_start` and one `agent_settled`, and the brief arrived as its second user message. The job ended `merged`. pi delivers a follow-up only when the run would stop (`pi-agent-core/dist/agent-loop.js:196-202`, and `_handlePostAgentRun` in `agent-session.js` for a run that ended on an error); a follow-up on an idle pi is not queued, since the option applies only while a run is going.

When the person aborts a run with a steered brief still queued, omp keeps it and delivers it in a later turn. The abort no longer fails the job, so that delivery admits it. Which run it lands in, and so whether it is `merged`, is not measured.

`wait` reports a merged job as `failed` with the error "the brief joined a run the person started; its final answer may not be the agent's answer to the brief". The person can check and send the brief again. A person who types into the job's own run (an `input` not from an extension, or another user message during the run) sets `userIntervened: true`. It is reported only (`Person typed into the session during the run: yes`) and does not change the outcome; whether it should is undecided.

**Outcome.** The job's run is the one its message joined, through its automatic continuations, and it ends as the status says above: `agent_settled` in pi, `agent_end` without `willContinue` in omp. The outcome is the last assistant message of the run: `stop` is `completed`; `error` is `failed` with its `errorMessage`; `aborted` is `failed`, `interrupted`; `length` is `failed`, `output truncated`; any other stop reason is `failed` naming it; no assistant message is `failed`, "the run ended without an assistant message". `finalMessage` is that message's text.

**Adoption.** On `session_start` an instance looks for `queued` records for its agent and session id whose owner is gone: the owner's socket file is missing, or it refuses while no process holds its pid. It takes each under the `.adopt` lock, rewrites `owner` and `pid`, and queues it by `seq`. An owner that answers may be another TUI on the session and keeps its jobs, and so does one that neither connects nor refuses within 1 second. A record it cannot read is reported in the TUI and left in place, and the others are still adopted. `dispatching` and `running` records are never adopted. pi refuses `/reload` while a run is going ("Wait for the current response to finish before reloading.", `interactive-mode.js:5484`), and an idle session starts a queued job at once, so a reload practically never meets a queued job. A restart does: a pi or omp TUI opened with `--session <id>` after the owner died adopts its queued jobs. omp never reloads extensions.

**Poll.** `poll` reads the record, asks its owner for `hello` (1 second), and reads it again. The second read decides, so a run that ends and exits during the `hello` is reported as it ended. If the second read names another owner, an adoption happened and the new owner is asked. The owner is answering (a reply), unresponsive (connected but no reply in time, or a malformed reply), or gone (no socket file, or refused with its pid gone). The first row that matches decides, so a brief that has not appeared is `notAdmitted` even while a pi dialog is open:

| Record | Owner | Turn state |
|---|---|---|
| missing | | `lost` |
| `queued` | answering, `pausedOnBackgroundWork` true | `queuedBehindBackgroundJob` |
| `queued` | answering or unresponsive, otherwise | `queued` |
| `queued` | gone | `closed`: the session that queued it is gone; it runs only if that session opens again with claude-errands loaded |
| `dispatching` / `running` | gone | `ended`, `failed`: "the <agent> session exited while the job ran; whether it finished is unknown" |
| `dispatching` | answering, `job` is this job, `busy` false | `notAdmitted`, with `dispatchedAt` |
| `dispatching` / `running` | answering, `needsApproval`, `job` is this job | `waitingOnApproval` |
| `dispatching` / `running` | answering or unresponsive, otherwise | `running` |
| `dropped` | | `dropped`: "the <agent> session <target> dropped it before it started: <reason>" |
| `ended` | | `ended`, as recorded; `merged` makes it `failed` with the merged error |

`wait` handles `notAdmitted` as it handles an approval: it prints "Job <id> was handed to the session at <dispatchedAt> and has not appeared in it yet." once, and after 5 polls in a row it exits 4, leaving the job open and its worktree held, with "job <id>: the brief has not appeared in session <target> for 5 polls in a row, and that session reports nothing going; look at that <agent> pane. The job is still open: run wait <id> again, or abandon <id> if it will never run". A `dropped` job never ran, so `wait` settles it `failed` with that reason and no change report, which frees the worktree. For `queuedBehindBackgroundJob` `wait` prints "Job <id> is queued behind a background job in session <target>; it starts when that job's result ends the run, or, if the job is killed, after the next run in that pane." once and goes on waiting, with no stop of its own. When the background job's result wakes the run, the job starts once that run ends with nothing for a person to do; a killed background job sends extensions no end of run, so the job then waits for the person's next run in that pane (see Known limits).

`abandon` on a `queued` job whose owner is gone writes `dropped`, `abandoned`, so no session that opens later adopts it. A live owner drops it itself when the job reaches the head of its queue. A job already dispatched keeps running: `abandon` never stops an agent.

**Sandboxed clients.** A Codex job runs under Codex's seatbelt. Measured 2026-11-10 with codex-cli 0.167.0 and an isolated `CODEX_HOME`: `codex sandbox -P :workspace` and `-P :read-only` both deny `connect` on a Unix socket with `EPERM`, for a socket under the state directory and for one inside the workspace alike; `--allow-unix-socket <dir>` opens it. A Codex job therefore cannot reach `live/*.sock` unless the person allows that directory. `codex exec -s workspace-write`, which the design named for this check, stopped with "Your workspace is out of credits" before running anything; its sandbox listing (`workspace-write [workdir, /tmp, $TMPDIR]`) agrees with the `:workspace` profile. omp's own sandbox was not measured.

**Listing.** `agents.ts` reads `live/`, and for each `<pi|omp>-<12 hex>-<pid>.sock` that is a socket sends `hello` with a 1-second timeout, all at once. The reply is parsed field by field into a `Target`; anything off, including an agent or instance that differs from the file name or a session id its host would not accept (it becomes part of a send target and reaches Claude's note unquoted), makes the session unreadable with the reason. pi's rule is its own `assertValidSessionId`, `^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$`. omp mints UUIDv7 ids and states a rule only for imported sessions, `^[A-Za-z0-9_-]{1,128}$`, which `agents.ts` applies to every omp id; omp loads a local session file whatever its id, and such a session is listed as unreadable. Two TUIs can hold one session id, and the hooks would draw, name and notify such a session twice, so `agents.ts` lists it once: the most urgent status of its twins (`needsApproval`, then `working`, then `idle`), the earliest `turnStartedAt` among the twins with that status, and the other fields of the twin with the lowest instance. Other files are reported apart, as stray files, because no agent can be named for them. `cli.ts` runs the Codex check and this one together and reports a failure of either in `nearby`'s `failed` list, so one failing does not hide the other's sessions.

**Known limits.** Open as of 2026-11-10. The first five are documented on purpose rather than fixed:

- After `abandon` drops a dispatched job, its brief can still appear. When it joins the run of the next job, that job can end with the abandoned brief's answer as its own: `completed`, `merged: false`, and only `userIntervened: true` hints at it.
- A `dispatching` job whose owner is gone is settled `failed`, "whether it finished is unknown". With no 15-second admission limit a job can stay `dispatching` for long, so this comes up more often, and the brief can still run after the job is settled: omp keeps a steered brief across Escape and delivers it when the person resumes, and pi can put it back in the editor, where Enter runs it.
- When omp drops the brief with `PromptDroppedError`, the job ends `failed`, and omp puts the brief's text back in an empty editor (`restoreDroppedPrompt`, `interactive-mode.ts:4132-4153`). One Enter from the person runs it untracked.
- An abandoned dispatched job with no job queued behind it keeps `job` in `hello` until the next send, end of run or omp session switch, since the 2-second retry runs only while jobs wait.
- `parseHello` requires `busy` and `pausedOnBackgroundWork`. A TUI still running an older copy of the extension is listed as unreadable until pi's `/reload` or an omp restart.
- The run's last `agent_end` releases a queue held behind an omp background job. When the background job ends without its result waking the run, for example after `/jobs kill` or with its delivery suppressed, omp tears the run down in its UI only (`#finishWhenRunSettles` in `event-controller.ts`) and sends extensions no further `agent_end`, so the queue waits for the end of the session's next run. Read from omp's source, not measured.

## Error handling

- Every error names the operation and the offending value: the path, the thread id, the process ids found.
- No fallbacks. A missing daemon, an ambiguous daemon, an unreadable thread, a malformed brief, or a lost job stops the command with a non-zero exit.
- Daemon responses are validated where they arrive in `daemon.ts`; the rest of the code trusts the parsed types.
- Git is run with argument arrays, never a shell string. The brief path reaches the agent as text only.

## Testing

End-to-end against real Codex, never the live thread. `test/e2e.ts` starts its own managed daemon under a temporary Codex home and runs `send` and `wait` as subprocesses with `CODEX_HOME` set to that home. Before sending anything it checks that the daemon process claude-errands discovers is the one it started, and stops if not. It creates a scratch git repository and runs these jobs:

1. A brief asks for one file inside the allow-list. The outcome is `completed` with one commit and nothing outside the allow-list.
2. A brief that instructs a change outside its own allow-list: the file is listed under `Outside allow-list`.
3. A brief needs an answer before work can start. The outcome is `completed` with a final answer and no commits.
4. A file outside the allow-list is modified before sending, and the brief instructs the agent to change it again: the file is listed under `Outside allow-list`, not under `Modified before this job`.
5. A second `send` to the same worktree while the first job has no outcome: refused, naming the first job.
6. Codex started in a git folder that holds a nested repository, with no extra writable directories. A `create` brief asking for one committed file: outcome `completed`, the worktree exists at the named path on the named branch, one commit since the base, and the folder's own repository shows nothing untracked. The same brief with a worktree path the folder does not ignore is refused before sending. The repository path contains a space, so the quoted command is exercised by the real agent.

`test/agents.e2e.ts` runs the real pi and omp TUIs, each under a pty from `script`, with the repository's extension, `--no-extensions` (omp) or `-ne` (pi), a scratch `--session-dir` and a scratch `XDG_STATE_HOME` under `/tmp`. A test-only extension, `test/agents-e2e-probe.ts`, records session starts, runs, `input` events and user messages, and adds commands that block the event loop for 3 seconds, hold a run before it starts, consume the next extension input, and start a run as a brief arrives. It checks that `hello` answers within 5 seconds of launch and the session is listed; that 20 clients hanging up early leave the agent running; that malformed and oversize requests get error replies, a silent connection closes after 2 seconds, and a ninth open connection is closed unanswered; that a blocked event loop is listed as not responding and kept; that after `/new` only the new session id is listed; that after pi's `/reload` the new instance answers and the old socket is gone; that omp reports `working` with `turnStartedAt` while a typed prompt runs, and both agents report `idle` once the run ends; that quitting removes the socket and the agent exits; that after SIGKILL `targets` removes the stale socket; that `nearby` lists both agents while a Codex check fails; and that print and rpc runs under a pty start a session but open no socket. For sending it checks the socket's refusals (a malformed id, a job no CLI recorded, another target, an outcome, no message, another session, and a stale session after `/new`); that briefs sent during a held run stay queued, an abandoned one never starts and the one behind it runs once, and two concurrent sends of one job are accepted once; that a brief an `input` handler consumes, and one a pi with no credentials refuses, stay `dispatching` while `wait` stops with exit 4 and leaves the job open, and that after `abandon` the next brief sent is dispatched in its place; pi's side of the race, where a run started from the brief's own `input` event gets the brief as a follow-up and the job ends merged; a pi brief whose run is held 20 seconds before it starts staying `dispatching` while `hello` reports the session busy and `wait` keeps going, then running as its own; omp taking a brief into a run of its own with no `input` event, and Escape ending it interrupted; an omp brief sent during the person's run staying queued and starting in a run of its own when that run ends; a pi TUI reopened on a killed session's id adopting its queued jobs in order, and two reopened at once adopting each job once; that a session open twice is refused as ambiguous; pi's provider error, unknown after SIGKILL, and in omp an approval-gated tool (`--config` with a scratch `tools.approvalMode: always-ask` overlay) stopping `wait` with exit 3, Escape ending the job interrupted with the person's typing reported, and a brief with outcome `completed`. omp's side of the race is not run against the real TUI: omp emits no event between its idle check and taking the brief that a test extension could start a run from. One attempt that started a run in the probe's end-of-run handler, loaded before the extension, got the brief dispatched behind it once; the brief then did not show as a user message in 400 seconds while omp's model ran a dozen tool turns, and the event log of that run was not kept. A second attempt lost the race and the brief stayed queued. Every pi scenario, and every omp scenario that needs no model, runs the agent without the environment's credential variables (`*_API_KEY`, `*_TOKEN`, `*_OAUTH`), so pi meets only its stored sign-in, which fails at once here. omp's lifecycle, admission, queue and outcomes scenarios keep only `GEMINI_API_KEY`, which omp's default model on this Mac (`google/gemini-4-argon`) reads: they need a run that lasts until Escape, or an answer, from that model. omp's own stored sign-ins stay in reach of every omp scenario. `test/extension.test.ts` loads the extension with a stand-in host that replays the measured event orders: omp's admission without `input`; a brief that arrives as the second user message of a run started after dispatch (merged, and `dispatching` past 15 seconds until it does); a run that started after dispatch and ended without the brief leaving the job `dispatching` until a later run admits it; a brief whose run has not started 16 seconds after dispatch, with the host idle, admitted when it starts; jobs not dispatched while the host is idle before this extension's end-of-run event, as pi's `agent_settled` and omp's detached `agent_end` allow, then each running as its own; a rejected `sendUserMessage` failing the job and the next job starting; a dispatched job the CLI abandons dropped so the next starts; a CLI job record that is not JSON reported once while the retry goes on, so the abandon is seen once the record is readable; an omp run paused on a background job, through a wake and a second pause, holding a job queued while `hello` reports `pausedOnBackgroundWork`, and dispatching it within the run's last `agent_end` (the stand-in reports a Bun version, so the extension takes it for omp); an unreadable record skipped and reported while the others are adopted; adopted jobs running before a job accepted during adoption; and a queued job dropped after omp's `/new` changed the session. The 1-second limit on asking a gone owner is not tested: on macOS a Unix socket connect either succeeds into the backlog or is refused at once, so no test here can make it hang. `test/agent-jobs.test.ts` runs `send`, `wait` and `abandon` against sockets standing in for a session and real `agent-jobs` records, for each row of the poll table, including `wait`'s exit 4 with the job left open and its worktree still held, exit 4 rather than 3 while a pi dialog is open, the background-job line printed once, and a dropped job settled so its worktree is free. `test/agents.test.ts` covers the listing against sockets whose peers answer badly, a stopped peer whose backlog is full, dead and foreign pids, twins on one session, and each host's session id rule.

Each expected marker is a random token generated per run, so a cached answer cannot pass. The script exits non-zero on any mismatch and writes its outcomes to a file that can be compared between runs.

Tests cover the rejection cases under "Brief" and the turn statuses under "Outcome" in isolation. Each test comes before the code it covers. Other tests use real git worktrees to check the change report and the `no-worktree` case.

## Build order

1. Measure Codex's approval and queue-list shapes on a throwaway thread; then `daemon.ts`, `codex.ts`, `job.ts`, `send`, `wait` with outcome classification. Usable from here.
2. `brief.ts` and the `brief` skill.
3. `changes.ts` and the allow-list report.
4. `send` skill, README, end-to-end script covering all four jobs.

## Second transport: agy

Not built in version 1. Measured on agy 1.2.14 on 2026-10-01, to check the interface holds:

- A workspace `.agents/hooks.json` `Stop` hook fires at every turn end. It receives the conversation id, the termination reason, and the path of a JSONL transcript whose `PLANNER_RESPONSE` entries hold the reply text.
- A `Stop` hook that answers `{"decision":"continue","reason":"<text>"}` makes the agent act on that text in the visible session. No keystrokes are involved.
- agy has no client message id, which is why the job id travels in the message text for every transport.
- `agy agentapi send-message` is refused from outside the session (`missing CSRF token`). That is deliberate authentication and is not worked around.

Mapping: the target is a workspace with the hook installed; `send` writes a queue file the hook picks up; `poll` reads what the hook logged and the transcript.

Open before agy can be built: an idle agy session fires no hook, so a job that arrives while it waits at its prompt needs a wake. Candidates are a `Stop` hook that blocks until a job arrives, or one keystroke through tmux. Neither is tested.

## Protocol notes (codex-cli 0.159.2, measured 2026-10-01)

Measured with `npm run protocol` against an isolated daemon. Rerun it after a Codex upgrade.

Rerun on codex-cli 0.163.0 on 2026-10-19: all three facts hold, and the e2e harness now pins 0.163.0.

Rerun on codex-cli 0.178.0 on 2026-12-17 with the two settings facts below: all five hold, and the e2e harness pinned 0.178.0.

Rerun on codex-cli 0.180.0 on 2026-12-29: all five hold, and the e2e harness pins 0.180.0. With no `approvals_reviewer` in its config, 0.180.0 granted the request of the approval fact by itself and showed no prompt, so the harness names the reviewer, `user` or `auto_review`.

### Queue listing

`thread/queue/list` returns entries of this shape:

```json
[{"id":"01a0f66e-b8e1-7dc1-b35e-7738f353090a","input":[{"type":"text","text":"Reply with exactly SECOND.","text_elements":[]}],"clientUserMessageId":"relay-bc5d2311-23c6-420d-9a93-e7c92e678c6a"}]
```

### Job id visibility

A queued job id appears in `thread/queue/list` as `clientUserMessageId` while an earlier turn runs. It leaves the queue when its own turn starts, and then appears as `clientId` on that turn's `userMessage` item.

### Closed threads (codex-cli 0.167.0, measured 2026-11-09)

Measured against the live daemon with read-only calls, and against an isolated `codex app-server` with no credentials. To repeat it: point `CODEX_HOME` and `HOME` at empty directories, start `codex app-server --listen unix://<socket>`, call `thread/start`, `thread/queue/add`, kill and restart the server, then call `thread/read`, `thread/queue/add` and `thread/resume` on that thread. No model call succeeds without credentials, and none is needed:

- `thread/read` on a thread that is no longer loaded still answers, from the rollout, with `status: {"type":"notLoaded"}`. `thread/loaded/list` does not list it.
- `thread/queue/add` on a `notLoaded` thread answers with a `queuedSubmission` like any other. The entry stays in `thread/queue/list`, across a daemon restart too, and no turn starts.
- A loaded thread's queue is drained by the daemon whether or not any client is connected: a job added to an idle thread with no subscriber started a turn within a second.
- `thread/resume` on a `notLoaded` thread with a queued entry starts it. A parked job is not dead.
- A turn in progress when the daemon is killed reads as `interrupted` after a restart, not `inProgress`.
- After `codex app-server daemon restart`, the daemon continues each interrupted turn in a new turn (measured on codex 0.169.0, 2026-11-14 and 2026-11-15). The rollout records `turn_aborted` with reason `interrupted`, then a `task_started` whose `turn_trigger` is `daemon_recovery`, 0.02 to 0.97 s later in the six pairs checked. In `thread/read` the new turn's `rootTurnId` is the interrupted turn's id, and every other turn's `rootTurnId` is its own id. The new turn has no `userMessage` item.

### Reading a thread

A loaded thread that has no stored message cannot be read: `thread/read` with `includeTurns` fails with `list_turns is not supported yet` or `rollout ... is empty`. During a session's first turn Codex loads a second, short-lived thread, so `thread/loaded/list` can return more than one id for a single TUI.

`thread/resume` on a thread that has had no message fails with error `-32600` and `no rollout found for thread id` (measured on codex-cli 0.180.0, 2026-12-29). claude-errands reads a thread's settings with that call, so such a thread refuses a talk, and a brief when `send` knows Claude's permission mode, until the person types one message in it.

### Commit under workspace-write

The workspace sandbox keeps the `.git` directory of the folder Codex runs in read-only, so `git commit` there fails unless Codex is started with `--add-dir <repo>/.git`, and the agent commits with `commit_changes` instead. The `.git` of a repository nested below that folder is writable (measured on 0.163.0 on 2026-10-19 with `codex exec -s workspace-write`).

### Pending approval

While the TUI shows "Would you like to run the following command?", `thread.status` is `{"type":"active","activeFlags":["waitingOnApproval"]}` and the turn is `inProgress`. Without a pending approval an active thread has `"activeFlags":[]`; an idle thread is `{"type":"idle"}`.

### Approval policies

`--ask-for-approval` accepts `on-request` and `never`.

### Thread settings (codex-cli 0.178.0, measured 2026-12-17)

`npm run protocol settings unloaded` checks these on an isolated daemon whose thread starts with `workspace-write`, `on-request` and `/tmp` not writable:

- `thread/resume` with `excludeTurns: true` returns the thread's sandbox, approval policy, approvals reviewer and active permission profile, and leaves an idle thread's status and turns as they were.
- After `thread/settings/update` adds a folder outside the workspace to the writable roots, turns network on and sets the policy to `never`, the next queued job writes in that folder and runs without `CODEX_SANDBOX_NETWORK_DISABLED`. Updating back to the settings read first returns the read exactly, and the next job can no longer write there and has network off again.
- Once the thread unloads (status `notLoaded`), `thread/settings/update` fails with error `-32600`. Loading the thread again drops the widened sandbox, and a `thread/resume` that carries the earlier approval policy and reviewer puts back the rest.

### Messages during a turn (codex-cli 0.180.0, measured 2026-12-29)

Two spikes on isolated daemons, with a thread open in a Codex TUI:

- `turn/steer` with `threadId`, `input`, `expectedTurnId` and `clientUserMessageId` adds a message to the running turn. The pane shows it, and the model acts on it after its current command. The daemon refuses a turn id that is no longer the running one, and an idle thread, with error `-32600`.
- `thread/turns/list` with `limit` and `itemsView: "full"` returns the newest turns with their items, also while a turn runs.
- A plugin manifest at `.codex-plugin/plugin.json` can name its own MCP server and skills. Codex then loads those and not the `skills/` folder at the plugin root.
- The agent calls the plugin's tool without an approval prompt under `never` and under `on-request`, both with `workspace-write`, the second with approvals going to the person (`npm run talk-e2e`) and to Codex's reviewer. Under `on-request` with `read-only` no prompt came either, in a run whose config named no reviewer, where 0.180.0 grants requests by itself; with approvals going to the person that case is not measured. The tool's annotations set `readOnlyHint`, `destructiveHint` and `openWorldHint` to false.
- `commit_changes` needs `destructiveHint: false` (measured on 2026-12-30 with `workspace-write`). With `true`, Codex asked before the call under `on-request` with approvals going to the person, and under `never`, which a job from Claude's auto mode gets, it rejected the call: `MCP tool call requires approval, but approval policy is never`. With `false` the call went through under `never`, and under `on-request` with Codex's reviewer. `npm run talk-e2e` covers `on-request` with approvals going to the person.
- The MCP server runs outside the sandbox and can write the state directory.
- A `tools/call` request names the thread in `_meta.threadId`, the turn in `_meta["x-codex-turn-metadata"].turn_id` and the call in `_meta.callId`.

- A session started under a running daemon gets the plugin's tool, with no daemon restart. A session that was already open does not get it.

Not measured: the tool under a named permission profile.

### Read-only turns (codex-cli 0.180.0, measured 2026-12-29)

A talk depends on these. Each is a fact of `npm run protocol`, by the name in the first column, on an isolated daemon whose thread can write its workspace. Each turn that must not write follows one in the same thread that could.

| Fact | Result | Runs |
|---|---|---|
| `readonly` | With `readOnly`, no network and policy `never`, Codex refused shell writes inside and outside the workspace and a patch. `message_claude` stored its message without a prompt. | 3 |
| `restore-early` | With the thread's settings put back while the turn ran, that turn still could not write, and the next one could. | 1 |
| `restore-steer` | The same, with the write asked for by a `turn/steer` after the settings were back. | 1 |
| `restart`, settings still read-only | The daemon waited 60 seconds for the turn, then stopped it. Codex continued it in a new turn, still read-only, and wrote nothing. | 3 |
| `restart`, settings already back | Codex did not continue the turn within 60 seconds and wrote nothing. A later continuation was not looked for. | 3 |
| `queue-delete` | `thread/queue/delete` removed a queued submission, which never ran. For a running one it answered `deleted: false`. | 1 |

The `profile` fact checks a thread under the `:workspace` permission profile. The read-only settings clear the profile. Putting back the sandbox alone leaves the thread without it, and putting it back by its id restores it. An update of the approval settings alone leaves the profile and the sandbox as they are.