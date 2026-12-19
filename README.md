<img src="https://raw.githubusercontent.com/hex/claude-errands/main/assets/banner.svg" width="100%" alt="A terminal split into Claude Code and Codex: Claude hands a brief to Codex, Codex works in its own worktree and commits, and Claude wakes up to the outcome">

# claude-errands

A Claude Code plugin for splitting a task with a live Codex, pi or omp session. Claude sends the agent a written brief and builds its own part in parallel. You can watch the agent work and answer approvals in its session. The plugin reports how the turn ended. Claude checks that the parts fit and merges them. For one-shot headless Codex tasks, use the `codex` plugin instead.

[Quick start](#quick-start) · [What it writes](#what-it-writes-and-what-it-never-does) · [Reference](docs/REFERENCE.md) · [Architecture](docs/ARCHITECTURE.md) · [Testing](TESTING.md)

## Quick start

You need macOS, git, Node 25 or newer on the `PATH` Claude Code starts with, and codex-cli 0.178.0.

1. Install the plugin in Claude Code:

   ```
   /plugin marketplace add hex/claude-marketplace
   /plugin install claude-errands
   ```

2. Start `codex` in the folder Claude Code runs in, or in a folder below it, and leave it open.

3. Within 15 seconds a line shows up at the right end of Claude's prompt footer:

   ```
   Codex 01a1b2c3 (.) idle  [ ↗ Work with Codex ]
   ```

   Click **↗ Work with Codex**, or ask Claude to hand a task to Codex. The footer takes no keyboard focus, so from the keyboard run `/claude-errands:work-with-codex [task]`. It does what the button does, with the task after the command instead of in the prompt.

## pi and omp sessions

claude-errands also lists live [pi](https://github.com/earendil-works/pi) and [omp](https://github.com/can1357/oh-my-pi) TUI sessions working in or below Claude's folder, beside the Codex ones, and sends them briefs the same way: `send --target pi:<session id>` or `omp:<session id>`, then `wait` and `abandon` as for Codex. They show in the same footer line after the Codex sessions, and while one is open the button reads **↗ Hand off**. A brief waits until the session is idle, then runs as a message in it; if you start a turn in the instant before it starts, `wait` reports it `failed` so you can check and send it again.

pi and omp report their sessions and take briefs through an extension the plugin ships. To install it, run this once from the plugin's folder:

```sh
node src/cli.ts setup-pi
```

It links the extension into `~/.pi/agent/extensions/` and `~/.omp/agent/extensions/` for each of the two agents you have, and refuses to replace a file there it did not create. Then run `/reload` in each open pi session and restart each open omp session. Run `setup-pi` again after each plugin update, because the link points into the installed version's folder. Details are in the [reference](docs/REFERENCE.md#pi-and-omp-sessions).

## What happens next

The button uses your draft as the task. If the work is too small to split, Claude says so. Otherwise Claude names its own part, worktree and branch and says what goes to Codex. The plan gives the rough size of each part, what can run at once, what must wait and the merge order. Claude asks you to choose whether to send as planned, change the split, or do it all here. Nothing goes out until you answer.

Each brief names the worktree and branch, the paths Codex may change, the test command and the work. A brief can also ask Codex to create a fresh worktree for the job. Claude shows you each brief, sends it and starts waiting in the background. When an agent gets more than one part, Claude sends the first brief and queues the rest behind it with `send --after`. The plugin sends each queued brief once the job before it ends `completed` with nothing outside its allow-list, and stops that agent's list on any other outcome, and reports to Claude which queued job it stopped and why. Claude and Codex each build and check their part in separate worktrees. They edit different paths.

While Codex works, the line in the prompt footer shows a spinner and how long the turn has run, such as `Codex ⠋ 01a1b2c3 (.) working 2m14s`, or `needs approval` when Codex waits on you in its own pane. When a Codex session starts waiting on you, Claude Code also sends a notification through your terminal, or shows a toast when it cannot. When the turn ends, Claude gets the outcome. Here is what one run printed.

```text
Job: errand-10efec9b-67af-4508-9c76-0aa9b1678945
Outcome: completed
Final answer:
Created `notes/58da0f88.txt` containing `58da0f88` and committed it as `9f0dbb8` with message `add 58da0f88`. Test passed. Working tree clean. Nothing pushed.
Commits:
  9f0dbb8 add 58da0f88
Outside allow-list:
  none
Modified before this job:
  none
Uncommitted changes: no
```

The outcome is how Codex's turn ended. Claude reads the final answer to tell finished work from a question or a refusal. Claude checks the commits and change report before merging. Every command, outcome and brief rule is in the [reference](docs/REFERENCE.md).

## Examples

1. With Codex open in this folder or below it, ask Claude:

   ```text
   Add a --json flag to targets and cover it with tests.
   ```

   Claude proposes a split before starting. You can send as planned, change the split, or do it all here. Choosing the split approves its briefs. Claude shows you each brief and sends it in the same turn.

2. Type this draft in the prompt box without submitting it:

   ```text
   Add a --name filter to targets and cover it with tests.
   ```

   Click **↗ Work with Codex** in the prompt footer, or **↗ Hand off** when a pi or omp session is open too. Claude shows a split plan and asks whether to send it as planned, change the split, or do it all here. The draft clears when the prompt goes through. Nothing goes to Codex until you answer.

3. Run the command with a task:

   ```text
   /claude-errands:work-with-codex add a --status filter to targets with tests
   ```

   With Codex open, Claude shows the same split plan and choices as the button. If the task is too small to split, Claude says so.

## What the mod runs and sends

The mod is the hooks module `hooks/register.tsx`, which draws the footer line and the button.

- It runs one program, `node <plugin folder>/src/cli.ts nearby <project folder> --session <Claude session id>`, from the plugin folder. It runs it every 5 to 60 seconds and stops it after 20 seconds, and once more when Claude edits a project file while a reminder is due, stopped after 8 seconds. That extra run does not move the next timed one. That program lists the Codex, pi and omp sessions working in or below the project folder, and counts the jobs this Claude session sent or queued to each idle one from claude-errands' job records. It reads Codex's process list and asks the Codex daemon and the pi and omp sessions over their local sockets, and contacts no network service.
- After each timed run it runs `node <plugin folder>/src/cli.ts drain` from the plugin folder, and stops it after 2 minutes. `drain` sends the briefs this Claude Code queued with `send --after` once the job before each one ends, as `send` does: over the same local sockets, and with `git` in the job's worktree. While one of them is still queued, the checks run every 5 seconds.
- When a session starts, and again at `/reload-plugins` when the mod changed, it runs `node <plugin folder>/src/cli.ts loaded` from the plugin folder, and stops it after 20 seconds. `loaded` reads the plugin folder right after the load and records its version and, in a git checkout, its commit.
- It reads that program's output (each session's agent, id, folder and status, and for an idle one the count of open jobs from this Claude session and the id of its newest), `drain`'s report of the queued jobs it cancelled or failed to hand over, your Claude session's id, the path of each file Claude edits with Edit, Write or NotebookEdit, the draft in your prompt box when you press the button, and the four values it keeps in Claude Code's state.
- It sends this to Claude, in your current conversation: the note listing open sessions beside your next message, the text of `/claude-errands:work-with-codex`, a line after the result of Claude's own edit of a project file for each idle session with no job from Claude, asking it to send that session its next part, a line for each queued job `drain` cancelled or failed to hand over, after the result of Claude's next tool call or beside your next message, naming the job, its session and why it stopped, and, when you press the button, a planning prompt with your draft and each open session's agent, id and folder, submitted as your own message. Claude Code sends these to Anthropic as it does any message.
- It sends a session's name or short id and its folder to your desktop as a notification, or a toast in Claude Code, when the session starts waiting for approval.
- It sends nothing else, and makes no network request.

## What it writes and what it never does

- It keeps its job records, a copy of each brief, the list of jobs queued behind another job, the thread each Claude session sends to, each Claude session's permission mode, the copy of the plugin each Claude Code process loaded, and its locks under `${XDG_STATE_HOME:-~/.local/state}/claude-errands/`. With the pi/omp extension installed, each open pi or omp TUI session keeps a Unix socket in `live/` there, a directory only you can read.
- `setup-pi`, which runs only when you run it, adds one symlink each to `~/.pi/agent/extensions/` and `~/.omp/agent/extensions/`. It replaces only its own link and never another file.
- The plugin writes nothing into your repositories. Claude and the agent each edit their own worktree.
- For a Codex job, `send` changes the thread's approval and network settings to match Claude's permission mode, for that job only. Codex can ask for approval less often, and in `auto` and `bypassPermissions` reach the network. The folders Codex may write stay as the session has them. `wait`, `abandon` and `targets` put back what the job changed. Details are in the [reference](docs/REFERENCE.md#job-settings).
- The plugin contacts no network service itself. It talks to the Codex daemon over its local socket, and to pi and omp sessions over their sockets in `live/`. The brief and the code Codex reads then go to OpenAI through your Codex account, as with any Codex turn.
- It runs `node` to list nearby Codex, pi and omp sessions, `git` in the plugin folder when a session starts to read its commit, `ps` to find the managed Codex daemon and, while a job this Claude Code queued with `send --after` waits, to check that the job is its own, and `lsof` to find its local socket. Checks run every 5 to 60 seconds in every Claude Code session that loads the plugin. Its `PreToolUse` hook runs `node` before each Bash command Claude runs, to record Claude's permission mode. The hook keeps Node's compiled code in `$TMPDIR/node-compile-cache`, so a run takes about 50 ms instead of 110 ms. `send` runs `ps` to check that record.
- Its `prompt.submit` hook adds a plain text note beside your next message when the set of open Codex, pi and omp sessions changes.
- Its `tool.call` hook on Edit, Write and NotebookEdit adds that line after an edit, once per newest job from Claude to each session. It never stops an edit.
- Its `skill.prompt` hook supplies the text of `/claude-errands:work-with-codex`. The button submits a planning prompt with your draft and each open session's agent, id and folder.
- It raises a native notification when a Codex, pi or omp session starts waiting for approval. If no notification goes out, it shows a toast.
- It reads `CODEX_HOME` to find the daemon, `XDG_STATE_HOME` for its state directory, `CLAUDE_CODE_SESSION_ID` to remember the target for your Claude session and find its permission mode, and `CLAUDE_CONFIG_DIR` to find Claude Code's settings. `send` reads Claude Code's settings files only to see whether Claude's sandbox is on. The pi and omp extension reads `PI_CODING_AGENT` to tell pi from omp, and `XDG_STATE_HOME` for the same state directory. None is a credential.
- Claude asks once per task how to split implementation work unless you already said how. Claude shows you every brief before sending it.
- It never sends a job twice and never stops an agent's turn. `abandon` frees the worktree for another job, and a pi or omp job that has not started yet never starts.
- The pi and omp extension writes `agent-jobs/` beside `live/` in the state directory: one record per brief it took, readable only by you. It starts a brief only from such a record and the job record `send` wrote; nothing a client sends over the socket becomes a message.

For an open session, the full note is below. `<agent>` is `Codex`, `pi` or `omp`, `<target id>` is the id `send --target` takes, and `<folder>` is the session's folder. Each open session gets its own line.

```text
Live agent sessions are open inside your working directory:
- <agent> session <target id>, cwd "<folder>"
The person keeps these sessions open so you and the agents can split the work.
Before starting implementation work, propose a split once per task with AskUserQuestion. Keep a part you build yourself and give each session a part. Use separate worktrees and disjoint paths. Offer to send as planned, change the split, or do it all here.
Do not ask if the person already said how to split the work. Handle questions, reviews and one-line fixes here without asking. Any other code change counts as implementation work.
For each agent, write the brief for each of its parts with the claude-errands:brief skill and send them with the claude-errands:send skill. Give each agent all of its parts at the split: send the first with --target <target id>, the id as listed above, and queue the rest behind it with send <brief> --after <previous job id>.
Choosing the split is the approval for its briefs. Show the person each brief and send it in the same turn without asking again.
Build and check your part while you wait. Check each agent's commits and change report. Check that the parts fit and merge them. Never edit a worktree while an agent's job holds it: claude-errands reports every change there as the agent's.
```

## Troubleshooting

- No line in the footer: leave a Codex, pi or omp session open in Claude Code's project folder or below it. pi and omp also need the extension that `setup-pi` installs. With nothing listed, a new session shows within 15 seconds.
- A closed session stays listed for about a minute, until Codex unloads its thread. `send` accepts the thread until then too. A job sent to it runs with no pane to answer an approval, and `wait` stops after about two minutes to say so.
- `Agent check failed: <reason>`: the plugin could not list any session. Make sure `node` is on the `PATH` Claude Code started with. `Codex check failed: <reason>` or `pi/omp check failed: <reason>`: that one check failed, and the footer still shows the sessions the other check found. With no session listed, the command `/claude-errands:work-with-codex` gives the reason up to 200 characters.
- `needs approval`: answer the approval in that session's own pane. If nobody answers for about two minutes, `wait` exits 3 so Claude can tell you; the job stays open.
- Claude says a brief has not appeared in a pi or omp session: look at that session's pane, which may show an error such as a missing sign-in. The session holds the brief and takes no other until it runs or you ask Claude to abandon it.
- A change to the plugin does not take effect: run `/reload-plugins` in Claude Code. To see which copy a running Claude Code loaded, read `loaded/<pid>.json` in the state directory, where `<pid>` is that Claude Code's process id, and compare its `commit` with `git -C <plugin folder> rev-parse HEAD`. A `startedAt` that differs from the process's start time means the record is from an earlier process with the same id. No record means the latest run failed, and Claude Code's transcript has a `could not record the loaded copy` line saying why.

## Privacy

- Job records, a copy of each brief, each Claude session's latest permission mode, and the copy of the plugin each Claude Code process loaded stay on your machine under `${XDG_STATE_HOME:-~/.local/state}/claude-errands/`. They stay until you delete them; claude-errands removes only released worktree locks.
- A brief and the code Codex reads go to OpenAI through your own Codex account, as with any Codex turn.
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
