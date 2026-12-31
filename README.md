<img src="https://raw.githubusercontent.com/hex/claude-errands/main/assets/banner.svg" width="100%" alt="A terminal split into Claude Code and Codex: Claude hands a brief to Codex, Codex works in its own worktree and commits, and Claude wakes up to the outcome">

# claude-errands

A Claude Code plugin for splitting a task with a live Codex, pi or omp session. Codex can have a say in the split before anyone builds. Claude sends the agent a written brief and builds its own part in parallel. You can watch the agent work and answer approvals in its session. While both build, Claude and Codex can send each other messages. Codex can also message Claude from its own pane without a job. The plugin reports how the turn ended. Claude and Codex review each other's commits, and Claude checks that the parts fit and merges them. For one-shot headless Codex tasks, use the `codex` plugin instead.

[Quick start](#quick-start) · [What it writes](#what-it-writes-and-what-it-never-does) · [Reference](docs/REFERENCE.md) · [Architecture](docs/ARCHITECTURE.md) · [Testing](TESTING.md)

## Quick start

You need macOS, git 2.31 or newer (2.41 for the commits claude-errands makes for Codex), Node 25 or newer on the `PATH` Claude Code starts with, and codex-cli 0.180.0.

1. Install the plugin in Claude Code:

   ```
   /plugin marketplace add hex/claude-marketplace
   /plugin install claude-errands
   ```

2. Start `codex` in the folder Claude Code runs in, or in a folder below it, type one message in it, and leave it open. Codex cannot discuss a split in a session that has had no message.

3. Within 15 seconds a line shows up at the right end of Claude's prompt footer:

   ```
   Codex 01a1b2c3 (.) idle  [ ↗ Discuss with Codex ]
   ```

   Click **↗ Discuss with Codex**, or ask Claude to hand a task to Codex. The footer takes no keyboard focus, so from the keyboard run `/claude-errands:work-with-codex [task]`. It does what the button does, with the task after the command instead of in the prompt.

4. To let Codex send messages to Claude and commit its own work, install the plugin in Codex too, from a clone. Codex needs Node 25 or newer on its `PATH`:

   ```sh
   git clone https://github.com/hex/claude-errands
   codex plugin marketplace add "$PWD/claude-errands"
   codex plugin add claude-errands@claude-errands-local
   ```

   Then start a new Codex session. Without this step Claude can still send messages to Codex, and when Codex's sandbox keeps `.git` read-only, Claude makes the commits.

   To update the plugin in Codex, run `git pull` in that clone and `codex plugin add claude-errands@claude-errands-local` again, then start a new Codex session.

## pi and omp sessions

claude-errands also lists live [pi](https://github.com/earendil-works/pi) and [omp](https://github.com/can1357/oh-my-pi) TUI sessions working in or below Claude's folder, beside the Codex ones, and sends them briefs the same way: `send --target pi:<session id>` or `omp:<session id>`, then `wait` and `abandon` as for Codex. They show in the same footer line after the Codex sessions, and with no Codex session open the button reads **↗ Hand off**. A brief waits until the session is idle, then runs as a message in it; if you start a turn in the instant before it starts, `wait` reports it `failed` so you can check and send it again.

pi and omp report their sessions and take briefs through an extension the plugin ships. To install it, run this once from the plugin's folder:

```sh
node src/cli.ts setup-pi
```

It links the extension into `~/.pi/agent/extensions/` and `~/.omp/agent/extensions/` for each of the two agents you have, and refuses to replace a file there it did not create. Then run `/reload` in each open pi session and restart each open omp session. Run `setup-pi` again after each plugin update, because the link points into the installed version's folder. Details are in the [reference](docs/REFERENCE.md#pi-and-omp-sessions).

## What happens next

The button uses your draft as the task. With Codex open, pressing it or running the command with a task lets Claude share that task with Codex. Codex answers read-only, and nobody builds anything until you approve the split. With an empty draft, Claude asks you what to work on first and shares nothing until you pick, except to answer a message Codex sends on its own.

If the work is too small to split, Claude says so and shares nothing. Otherwise Claude writes your task and a proposed split to a file and sends it to each open Codex session as a talk: a turn with a read-only sandbox. Codex says what it agrees with and what it would change. After at most two rounds Claude shows you the split. Where the two still disagree, you read each side's own words. The plan names Claude's own part, worktree and branch and says what goes to Codex. It gives the rough size of each part, what can run at once, what must wait and the merge order. Claude asks you to choose whether to send as planned, change the split, or do it all here. No brief goes out until you approve the split.

In an ordinary prompt Claude asks you before it shares anything, except to answer [a message Codex sends on its own](#when-codex-messages-claude-without-a-job). pi and omp take no talk: with only those open, Claude proposes the split alone and sends nothing until you approve it.

Each brief names the worktree and branch, the paths Codex may change, the test command and the work. A brief can also ask Codex to create a fresh worktree for the job. Claude shows you each brief, sends it and starts waiting in the background. When an agent gets more than one part, Claude sends the first brief and queues the rest behind it with `send --after`. The plugin sends each queued brief once the job before it ends `completed` with nothing outside its allow-list, and stops that agent's list on any other outcome, and reports to Claude which queued job it stopped and why. Claude and Codex each build and check their part in separate worktrees. They edit different paths.

While Codex works, the line in the prompt footer shows a spinner and how long the turn has run, such as `Codex ⠋ 01a1b2c3 (.) working 2m14s`, or `needs approval` when Codex waits on you in its own pane. When a Codex session starts waiting on you, Claude Code also sends a notification through your terminal, or shows a toast when it cannot. When the turn ends, Claude gets the outcome.

Codex can send Claude a message before that, such as an interface that must change or a question. The message wakes Claude, who answers into Codex's running turn. Claude also tells Codex when its own part changes something Codex relies on. You see both sides in the two sessions. Neither can approve anything for you: each message says which agent wrote it. When Codex cannot go on without an answer, its turn ends and the outcome reads `blocked`. pi and omp have no messages and no talks yet. Details are in the [reference](docs/REFERENCE.md#messages-during-a-job).

Here is what one run printed at its end.

```text
Job: errand-10efec9b-67af-4508-9c76-0aa9b1678945
Outcome: completed
Final answer:
> Created `notes/58da0f88.txt` containing `58da0f88` and committed it as `9f0dbb8` with message `add 58da0f88`. Test passed. Working tree clean. Nothing pushed.
Commits:
  9f0dbb8 add 58da0f88
Outside allow-list:
  none
Modified before this job:
  none
Uncommitted changes: no
```

The outcome is how Codex's turn ended. The lines that start with `>` are Codex's own words. Claude reads the final answer to tell finished work from a question or a refusal. Claude checks the commits and change report before merging.

Before a merge, Claude reviews the exact commits Codex made, and Codex reviews Claude's in a read-only talk. A verdict holds only for the commit it names, so a new commit needs a new review. Claude merges the commit id the verdict names. A part can also move from one to the other while they work. The one who has it keeps it until the other accepts the offer. Every command, outcome and brief rule is in the [reference](docs/REFERENCE.md).

## When Codex messages Claude without a job

With the plugin installed in Codex too, Codex can message Claude from its own pane, with no job running. It does so when you ask, and also when it finds that a result, a question or a change affects Claude's work in that folder. The message goes to the Claude Code open in Codex's folder, or in the nearest folder above it. With more than one open there, Codex asks you which.

- **What runs on your machine.** While Claude Code is open in a terminal, the plugin keeps one `node` process running, also when no Codex session is open. It looks for messages once a second and ends with Claude Code.
- **What enters Claude's conversation.** The message goes in without you, marked as Codex's words. It approves nothing. If Claude is idle, it starts a turn. If Claude is busy, it enters the running turn after the current tool call. Each message uses tokens and can interrupt Claude, and nothing limits how many Codex sends.
- **What Claude may do without asking you.** Claude may answer what Codex asked, from what it knows about the folder. The answer goes to Codex as a read-only talk and starts a new turn there, once Codex's running turn has ended. It does not change which session Claude's next brief goes to. Claude still asks you before it hands over work, agrees to a split, takes on work Codex proposes or shares anything more.

`claude -p`, the SDK, the desktop app and editor extensions get no such messages, and pi and omp cannot send them. Details are in the [reference](docs/REFERENCE.md#a-message-with-no-job).

## Examples

1. With Codex open in this folder or below it, ask Claude:

   ```text
   Add a --json flag to targets and cover it with tests.
   ```

   Claude proposes a split before starting, and shares nothing with Codex until you agree, except to answer a message Codex sends on its own. You can send as planned, change the split, or do it all here. Choosing the split approves its briefs and the reviews before the merge. Claude shows you each brief and sends it in the same turn.

2. Type this draft in the prompt box without submitting it:

   ```text
   Add a --name filter to targets and cover it with tests.
   ```

   Click **↗ Discuss with Codex** in the prompt footer. It reads **↗ Hand off** when only pi or omp sessions are open. The draft clears when the prompt goes through. Codex reads the task and Claude's proposed split, and answers read-only. Then Claude shows you the split and asks whether to send it as planned, change it, or do it all here. Nobody builds anything until you approve the split.

3. Run the command with a task:

   ```text
   /claude-errands:work-with-codex add a --status filter to targets with tests
   ```

   With Codex open, this shares the task with Codex and ends in the same split plan and choices as the button. If the task is too small to split, Claude says so and shares nothing.

## What the mod runs and sends

The mod is the hooks module `hooks/register.tsx`, which draws the footer line and the button.

- It runs `node <plugin folder>/src/cli.ts nearby <project folder> --session <Claude session id>`, from the plugin folder. It runs it every 5 to 60 seconds and stops it after 20 seconds, and once more when Claude edits a project file while a reminder is due, stopped after 8 seconds. That extra run does not move the next timed one. That program lists the Codex, pi and omp sessions working in or below the project folder, and counts the jobs this Claude session sent or queued to each idle one from claude-errands' job records. It reads Codex's process list and asks the Codex daemon and the pi and omp sessions over their local sockets, and contacts no network service.
- After each timed run it runs `node <plugin folder>/src/cli.ts drain` from the plugin folder, and stops it after 2 minutes. `drain` sends the briefs this Claude Code queued with `send --after` once the job before each one ends, as `send` does: over the same local sockets, and with `git` in the job's worktree. While one of them is still queued, the checks run every 5 seconds.
- When a session starts, and again at `/reload-plugins` when the mod changed, it runs `node <plugin folder>/src/cli.ts loaded` from the plugin folder, and stops it after 20 seconds. `loaded` reads the plugin folder right after the load and records its version and, in a git checkout, its commit.
- While Claude Code is open in a terminal, it keeps one child process running from the plugin folder, `node <plugin folder>/src/cli.ts listen <project folder>`. The child looks in the state directory once a second for a message Codex sent without a job, and ends with Claude Code. If it fails, the mod starts it again after 15 seconds. Once a message is in your conversation, the mod runs `node <plugin folder>/src/cli.ts heard` with the ids of the message and the child, so that Claude does not get it again. If that run fails, the mod tries again every 15 seconds until it works. If the plugin loads again before that, Claude can get the message a second time.
- It reads the output of `nearby` (each session's agent, id, folder and status, and for an idle one the count of open jobs from this Claude session and the id of its newest), `drain`'s report of the queued jobs it cancelled or failed to hand over, the messages `listen` prints, your Claude session's id, the path of each file Claude edits with Edit, Write or NotebookEdit, the draft in your prompt box when you press the button, and the four values it keeps in Claude Code's state.
- It sends this to Claude, in your current conversation: a message Codex sent without a job, as a prompt from the plugin and not as your own, the note listing open sessions beside your next message, the text of `/claude-errands:work-with-codex`, a line after the result of Claude's own edit of a project file for each idle session with no job from Claude, asking it to send that session its next part if a split you approved has one left, a line for each queued job `drain` cancelled or failed to hand over, after the result of Claude's next tool call or beside your next message, naming the job, its session and why it stopped, and, when you press the button, a planning prompt with your draft and each open session's agent, id and folder, submitted as your own message. With a Codex session open, the planning prompt and the command's text let Claude share the task with the open Codex sessions. Claude Code sends these to Anthropic as it does any message.
- It sends a session's name or short id and its folder to your desktop as a notification, or a toast in Claude Code, when the session starts waiting for approval.
- The mod sends nothing else, and makes no network request.

## What it writes and what it never does

- It keeps its job records, a copy of each brief and of the file of each talk, the messages Codex sends Claude, the process id and project folder of each Claude Code that takes messages without a job, the list of jobs queued behind another job, the thread each Claude session sends to, each Claude session's permission mode, the copy of the plugin each Claude Code process loaded, and its locks under `${XDG_STATE_HOME:-~/.local/state}/claude-errands/`. With the pi/omp extension installed, each open pi or omp TUI session keeps a Unix socket in `live/` there, a directory only you can read.
- With the plugin installed in Codex, Codex runs `node codex/server.ts` from the plugin's folder, outside its sandbox. That program has two tools. Both ask the Codex daemon over its local socket which job a turn belongs to. `message_claude` writes the message into the state directory. For a turn without a job, it also asks the daemon for the session's folder and runs `ps` to see which Claude Code processes still run. `commit_changes` commits files in the job's worktree, on the job's branch, when Codex's sandbox keeps `.git` read-only. It commits only files that the brief allows, with your git identity, and never in a repository with commit hooks or commit signing. With the approval policies `never` and `on-request`, Codex calls both without asking you. Details are in the [reference](docs/REFERENCE.md#commits-for-the-agent).
- `setup-pi`, which runs only when you run it, adds one symlink each to `~/.pi/agent/extensions/` and `~/.omp/agent/extensions/`. It replaces only its own link and never another file.
- Apart from those commits, the plugin changes no branch, index or file in your repositories. A `commit_changes` call that fails can leave its files staged when git cannot move the branch, and unused objects in git's object store. Claude and the agent each edit their own worktree.
- Its git commands run with hooks, filter drivers, the file system monitor and signature checks off, because a job's agent may have changed which programs a repository has git run. When the repository's git settings or hooks changed during a job, `wait` names them and tells Claude to run no git command there until you have looked at them.
- For a Codex job, `send` changes the thread's approval and network settings to match Claude's permission mode, for that job only. Codex can ask for approval less often, and in `auto` and `bypassPermissions` reach the network. The folders Codex may write stay as the session has them. `wait`, `abandon` and `targets` put back what the job changed. Details are in the [reference](docs/REFERENCE.md#job-settings).
- For a talk, `send` gives the Codex thread a read-only sandbox with the network off and approval policy `never`, and puts the thread's own settings back as soon as the talk's turn has started. That turn keeps the read-only sandbox. If you change the thread's permissions in the moment before the turn starts, the turn runs with yours instead. The sandbox covers shell commands and patches. Tools of other MCP servers you gave Codex run outside it, so the talk also asks Codex to change nothing with any tool. Details are in the [reference](docs/REFERENCE.md#talks).
- The plugin contacts no network service itself. It talks to the Codex daemon over its local socket, and to pi and omp sessions over their sockets in `live/`. The brief, the file of a talk, Claude's messages and the code Codex reads then go to OpenAI through your Codex account, as with any Codex turn. A message from Codex goes to Anthropic when Claude reads it.
- It runs `node` to list nearby Codex, pi and omp sessions and to take Codex's messages, `git` in the plugin folder when a session starts to read its commit, `ps` to find the managed Codex daemon and, while a job this Claude Code queued with `send --after` waits, to check that the job is its own, `ps` again when the process for Codex's messages starts, to read when its Claude Code started and whether that is a teammate, and `lsof` to find the daemon's local socket. Checks run every 5 to 60 seconds in every Claude Code session that loads the plugin. Its `PreToolUse` hook runs `node` before each Bash command Claude runs, to record Claude's permission mode. The hook keeps Node's compiled code in `$TMPDIR/node-compile-cache`, so a run takes about 50 ms instead of 110 ms. `send` runs `ps` to check that record.
- Its `prompt.submit` hook adds a plain text note beside your next message when the set of open Codex, pi and omp sessions changes.
- It puts a message Codex sends without a job into your Claude conversation as a prompt from the plugin, which starts a turn when Claude is idle.
- Its `tool.call` hook on Edit, Write and NotebookEdit adds that line after an edit, once per newest job from Claude to each session. It never stops an edit.
- Its `skill.prompt` hook supplies the text of `/claude-errands:work-with-codex`. The button submits a planning prompt with your draft and each open session's agent, id and folder. Beside an open Codex session, both let Claude share the task with Codex before it asks you about the split.
- It raises a native notification when a Codex, pi or omp session starts waiting for approval. If no notification goes out, it shows a toast.
- It reads `CODEX_HOME` to find the daemon, `XDG_STATE_HOME` for its state directory, `CLAUDE_CODE_SESSION_ID` to remember the target for your Claude session and find its permission mode, and `CLAUDE_CONFIG_DIR` to find Claude Code's settings. `send` reads Claude Code's settings files only to see whether Claude's sandbox is on. The pi and omp extension reads `PI_CODING_AGENT` to tell pi from omp, and `XDG_STATE_HOME` for the same state directory. None is a credential.
- Claude asks once per task how to split implementation work unless you already said how. When you press the button with a task or run the command with one, Codex reads that task before Claude asks. In any other prompt Claude shares nothing before you agree, except to answer a message Codex sends on its own. Claude shows you every brief before sending it.
- It never sends a job twice and never stops an agent's turn. `abandon` frees the worktree for another job. A pi or omp job that has not started yet then never starts, and neither does a talk once `abandon` has taken it out of the queue.
- The pi and omp extension writes `agent-jobs/` beside `live/` in the state directory: one record per brief it took, readable only by you. It starts a brief only from such a record and the job record `send` wrote; nothing a client sends over the socket becomes a message.

For an open session, the full note is below. `<agent>` is `Codex`, `pi` or `omp`, `<target id>` is the id `send --target` takes, and `<folder>` is the session's folder. Each open session gets its own line.

```text
Live agent sessions are open inside your working directory:
- <agent> session <target id>, cwd "<folder>"
The person keeps these sessions open so you and the agents can split the work.
Before starting implementation work, propose a split once per task with AskUserQuestion. Keep a part you build yourself and give each session a part. Use separate worktrees and disjoint paths. Offer to send as planned, change the split, or do it all here. Share nothing of the task with a session, not even in a talk, until the person has agreed to it. One exception: when Codex sends you a message on its own, you may answer what it asked without asking the person.
Do not ask if the person already said how to split the work. Handle questions, reviews and one-line fixes here without asking. Any other code change counts as implementation work.
Write a brief for each part of an agent with the claude-errands:brief skill and send it with the claude-errands:send skill. Give each agent all of its parts at the split: send the first with --target <target id>, the id as listed above, and queue the rest behind it with send <brief> --after <previous job id>.
Choosing the split approves its briefs and reviews. Show the person each brief and send it in the same turn without asking again.
Build and check your part while you wait. Never edit a worktree while an agent's job holds it: claude-errands reports every change there as the agent's.
Before a merge, each side reviews the other's exact commits. You review the agent's commits and change report. A Codex agent, if one is open, reviews yours: send <file> --talk --repo <path> --base <commit> --head <commit>. A verdict holds only for the commit it names. Check that the parts fit, then merge by the full commit id that was reviewed.
```

## Troubleshooting

- No line in the footer: leave a Codex, pi or omp session open in Claude Code's project folder or below it. pi and omp also need the extension that `setup-pi` installs. With nothing listed, a new session shows within 15 seconds.
- A closed session stays listed for about a minute, until Codex unloads its thread. `send` accepts the thread until then too. A job sent to it runs with no pane to answer an approval, and `wait` stops after about two minutes to say so.
- `Agent check failed: <reason>`: the plugin could not list any session. Make sure `node` is on the `PATH` Claude Code started with. `Codex check failed: <reason>` or `pi/omp check failed: <reason>`: that one check failed, and the footer still shows the sessions the other check found. With no session listed, the command `/claude-errands:work-with-codex` gives the reason up to 200 characters.
- `needs approval`: answer the approval in that session's own pane. If nobody answers for about two minutes, `wait` exits 3 so Claude can tell you; the job stays open.
- Claude says a Codex session refused the talk: the session is busy, has a message waiting, or has had no message yet. Let it finish, or type one message in it, then ask Claude again.
- Codex says that no Claude Code with this plugin is open in the thread folder or above it: open Claude Code in a terminal in Codex's folder or a folder above it. In one that was open before you updated the plugin, run `/reload-plugins`.
- Claude says a brief has not appeared in a pi or omp session: look at that session's pane, which may show an error such as a missing sign-in. The session holds the brief and takes no other until it runs or you ask Claude to abandon it.
- A change to the plugin does not take effect: run `/reload-plugins` in Claude Code. To see which copy a running Claude Code loaded, read `loaded/<pid>.json` in the state directory, where `<pid>` is that Claude Code's process id, and compare its `commit` with `git -C <plugin folder> rev-parse HEAD`. A `startedAt` that differs from the process's start time means the record is from an earlier process with the same id. No record means the latest run failed, and Claude Code's transcript has a `could not record the loaded copy` line saying why.

## Privacy

- Job records, a copy of each brief and of the file of each talk, the messages Codex sends Claude, each Claude session's latest permission mode, and the copy of the plugin each Claude Code process loaded stay on your machine under `${XDG_STATE_HOME:-~/.local/state}/claude-errands/`. They stay until you delete them. claude-errands removes only released worktree locks and messages Codex sent without a job to a Claude Code that has since closed. Those go when Codex next sends such a message.
- A brief, the file of a talk with your task in it, Claude's messages and the code Codex reads go to OpenAI through your own Codex account, as with any Codex turn. An answer that Claude gives Codex without asking you goes the same way. A message from Codex goes to Anthropic when Claude reads it.
- The plugin contacts no network service itself. It has no telemetry or analytics, and sends nothing to its author.

## Support

Report issues at [GitHub Issues](https://github.com/hex/claude-errands/issues) or email [support@hexul.com](mailto:support@hexul.com). Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## More

- [docs/REFERENCE.md](docs/REFERENCE.md): every command, outcome, brief rule, file and limit.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it works and the Codex daemon facts it depends on.
- [TESTING.md](TESTING.md): the test suites, working on the plugin, and releasing.

A second transport for Google's `agy`, through its `Stop` lifecycle hook, does not exist yet. See "Second transport: agy" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#second-transport-agy).

## License

MIT. See [LICENSE](LICENSE).
