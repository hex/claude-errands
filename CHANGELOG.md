# Changelog

This file lists the notable changes to claude-errands. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
`YYYY.M.BUILD` versions, where `BUILD` starts again at 1 each month.

## 2026.12.10

### Added
- Codex can message Claude from its own pane, without a job. It does so when you ask, and also when it finds that a result, a question or a change affects Claude's work in that folder. The message goes to the Claude Code open in Codex's folder or in the nearest folder above it, and with more than one open there Codex asks you which. It enters Claude's conversation without you, quoted as Codex's words: it starts a turn when Claude is idle, and enters the running turn when Claude is busy. Each message uses tokens, and nothing limits how many Codex sends. No setting turns only these messages off: to stop them, disable the plugin in Claude Code. To get it, update the plugin in Claude Code. Then run `git pull` in the clone you installed the Codex plugin from and `codex plugin add claude-errands@claude-errands-local`, and start a new Codex session. See "A message with no job" in `docs/REFERENCE.md`.
- `send --answer` sends Claude's answer to such a message as a read-only talk, which Codex reads as an answer and not as a proposal. It waits until Codex's running turn has ended, and gives up if Codex is still busy after `--timeout` minutes (default 110). A later `send` without `--target` still goes to the session it would have gone to before the answer.

### Changed
- Claude may answer such a message without asking you, from what it knows about the folder. The answer goes to Codex as a read-only talk. Claude still asks you before it hands over work, agrees to a split, takes on work Codex proposes or shares anything more. Before this, Claude shared nothing in an ordinary prompt until you agreed.
- While Claude Code is open in a terminal, the plugin keeps one `node` process running, also when no Codex session is open. It looks for Codex's messages once a second and ends with Claude Code.

## 2026.12.9

### Added
- Codex can commit its own work while its sandbox keeps `.git` read-only. The Codex plugin has a second tool, `commit_changes`: Codex names the files and the message, and claude-errands makes the commit on the job's branch, outside the sandbox. It takes only files that the brief allows, adds the job's footer and leaves what you staged in other files alone. It refuses a repository with commit hooks or commit signing, and Claude commits there as before. With the approval policies `never` and `on-request`, Codex does not ask you before such a commit. It needs git 2.41 or newer. To get it, run `git pull` in the clone you installed the Codex plugin from, then `codex plugin add claude-errands@claude-errands-local`, and start a new Codex session. See "Commits for the agent" in `docs/REFERENCE.md`.

### Changed
- `wait` prints that Claude has to commit for the agent only when the job left uncommitted changes. It printed that after every job whose sandbox could not write `.git`.
- A git directory in `/tmp` or `$TMPDIR` counts as one the agent can write, except the `.git` of the session's own folder.

## 2026.12.8

### Security
- A Codex job's agent could get a program run outside its sandbox. `send` and `wait` run git in the job's worktree, outside that sandbox, and git runs programs that a repository's settings and hooks name. Codex locks the `.git` of the folder a session works in, but not one below it, so an agent could change those settings there. It takes an agent that works against you, for example after a prompt injection. Every version from 2026.10.2 to 2026.12.7 has this hole, so update. claude-errands now runs its git commands with hooks, filter drivers, the file system monitor, signature checks and fetches off.

### Added
- `wait` names the git settings and hooks that changed after `send`, and its report says to run no git command there until you have looked at them. claude-errands can't protect Claude's own git commands or yours, and those still run what the settings name. A job sent before you update gets no such check.

### Changed
- claude-errands needs git 2.31 or newer, and stops with an error on an older one.
- A job whose worktree leads git to another git directory than at `send` ends `no-worktree`, without a change report.
- A file with a filter driver other than Git LFS, such as git-crypt, can show as an uncommitted change although nobody changed it. Git LFS files show only when they changed.
- The change report leaves out uncommitted changes inside submodules.

## 2026.12.7

### Added
- Codex can send Claude a message during a job. The plugin has a Codex manifest now, with an MCP server that gives the agent one tool, `message_claude`, and a skill of its own. `wait` looks for messages every second, prints them as the agent's words and ends, which wakes Claude. `wait <job id> --seen <message id>` acknowledges them and goes on, and a message comes back until then. The job's message tells a Codex agent when to use the tool. See "Messages during a job" in `docs/REFERENCE.md`.
- `tell <job id> <text>` sends a Codex job's agent a message into its running turn. `--answers <message ids>` names the agent's messages it answers. `--follow-up` gives it the message as a new job once the job has ended, in the same thread, worktree and branch, under the same brief.
- The outcome `blocked`: the turn completed while a message the agent marked as blocked has no answer. The job queued behind it does not go out.
- Codex has a say in the split. Press the button with a task, or run `/claude-errands:work-with-codex` with one, and Claude shares the task and its proposed split with the open Codex sessions. They answer read-only, for two rounds at most. Then Claude shows you the split and asks you about it. Where they still disagree, you read each side's own words. Nobody builds anything until you approve the split. In an ordinary prompt Claude still asks before it shares anything, and with an empty draft it shares nothing until you have picked a task.
- `send <file> --talk --repo <path>` sends a Codex session a talk: a turn with a read-only sandbox and no network, on free text instead of a brief. With `--base <commit> --head <commit>` it asks for a review of exactly those commits. The thread gets its own settings back as soon as the turn has started. When the turn has not started after 5 seconds, `send` tries to take the talk out of the queue again. If it cannot confirm that, the talk stays open and `wait` checks it. `wait`, `tell`, `tell --follow-up` and `abandon` work on a talk. See "Talks" in `docs/REFERENCE.md`, with what read-only does not cover.
- Before a merge, Claude reviews the agent's exact commits and Codex reviews Claude's. A verdict holds only for the commit it names, and Claude merges by that commit id.
- A part can move between Claude and an agent during the work. The one who has it keeps it until the other has accepted the offer.

### Changed
- The footer button reads **↗ Discuss with Codex** while a Codex session is open, also beside pi and omp ones, because a press shares the task with Codex. With only pi or omp sessions open it reads **↗ Hand off**.
- The line Claude reads after an edit beside an idle session asks only for a part that an approved split has left. It no longer pushes Claude to find a next part.
- Codex loads its own skill from the plugin and no longer the two skills written for Claude.
- `scripts/release.sh` keeps the version of the Codex manifest with the other two.
- The tested Codex version is codex-cli 0.180.0.

### Fixed
- Each line of the final answer that `wait` prints starts with `>`, and its escape sequences and other control characters except tabs are left out. A line of an answer could pass for a line of the report, such as `Outside allow-list:`. The job record keeps the answer as the agent gave it.
- `send` accepts a worktree that holds an uncommitted link to a folder or a nested Git repository. Both failed with `fatal: Unable to hash`.
- The change report compares a link by its own text, not by what it points to. It missed a link pointed at another file with the same content and any change to a broken link, and it listed an untouched link as changed after an edit of its target. A job that is open while you update the plugin can list a link as changed once.
- The plugin ships `ws` 8.23.4 instead of 8.22.0. The old version had denial-of-service bugs, such as [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), where a hostile peer fills the memory. The plugin uses `ws` only to talk to your own Codex daemon over a local Unix socket.
- `send`, `wait` and `drain` work on a Codex thread whose history is larger than 100 MiB. They read the thread's newest turns one at a time, not the whole thread. A single turn over 100 MiB still fails.

## 2026.12.6

### Added
- When `drain` cancels a queued job or fails to hand it to its session, Claude learns of it. The footer mod adds a line after the result of Claude's next tool call, or beside your next message, naming the job, its session and why it stopped, and the prompt footer shows a warning until then. `drain` lists those jobs under a new `stopped` key. See "Agent sessions in the same folder" and "Queued jobs" in `docs/REFERENCE.md`.

### Fixed
- The footer mod shows a failed `drain` in the transcript once, not at every check: the next line comes after a drain that works or one that fails for another reason. Its transcript lines no longer name claude-errands twice.
- A slash command no longer uses up the footer mod's note about open agent sessions. The note goes with your next message, since a command may never reach Claude.
- `wait` no longer runs to its time limit on a queued job whose hand-over failed while its record still read `sending`. `drain` now records the delivery as unknown and lists the job.
- Two `loaded` runs for one Claude Code process can overlap, such as one at the session start and one at `/reload-plugins`. The record of the run that started later now stays.
- claude-errands runs `git` without `GIT_DIR`, `GIT_WORK_TREE` and the other variables `git rev-parse --local-env-vars` lists. With `GIT_DIR` set in Claude Code's environment, `loaded` recorded another repository's commit, and `send` and `wait` would read another repository too.
- `loaded` no longer fails on a plugin folder outside any checkout whose parent is on another filesystem.
- `drain` no longer runs `ps` in a Claude Code session with no queued job of its own. Any queued job on the machine made every session's `drain` run `ps`, so a slow `ps` showed `claude-errands: drain failed: spawnSync /bin/ps ETIMEDOUT` in every session's transcript. `drain` and `nearby` now count only the queued jobs of the Claude Code process that started them, so a `drain` run from a shell takes none.
- Every Codex job's message now opens with its commit rule. Codex keeps a thread's earlier messages word for word when it compacts, so after a compaction an earlier job's "Do not commit" note could stop a later job from committing as its brief said. When the sandbox can write the Git directory, the message says to commit as the brief says and that a no-commit note from an earlier job does not apply. When claude-errands cannot tell, it says to commit only if the sandbox can write the Git directory.
- `send` gives a job that creates its worktree to a Codex thread working in the repository when the thread can write the repository's git directory, such as a session started there with `--add-dir <repo>/.git`, or one under `dangerFullAccess`. It refused that job before, and told Claude to pick a thread in a folder above, which can write every folder below it. The refusal now names the `--add-dir` to start the session with. The thread's folder must still hold the repository and the worktree path. For a Codex thread the check runs once `send` has read the thread's settings and before it changes them, so a refused job keeps a record with outcome `abandoned`.

## 2026.12.5

### Added
- `send <brief> --after <job id>` queues a brief behind a job, for that job's session. The footer mod runs the new `drain` command after each timed check. `drain` sends a queued job once the job before it ends `completed` with nothing outside its allow-list, and otherwise settles it `abandoned`, naming that job; the job behind it follows on the next drain. `send --after` refuses to queue behind a job whose recorded outcome would stop the list. Only the Claude Code process that queued a job sends it. `wait` and `abandon` take a queued job. A queued Codex job runs with Claude's permission mode at the time `send --after` ran, while Claude's newest mode record still shows that mode for the same process. See "Queued jobs" in `docs/REFERENCE.md`.
- After Claude edits a project file, the footer mod adds a line after the edit's result for each idle Codex, pi or omp session with no job from that Claude session. The line asks Claude to send the session its next part, or to say in one line why there is none. Each session comes up once per newest job from that Claude session, and again after `/clear`. See "Agent sessions in the same folder" in `docs/REFERENCE.md`.
- `nearby --session <Claude session id>` lists, for each idle session, how many jobs from that Claude session are still open and the id of the newest.
- `loaded` records which copy of the plugin a Claude Code process loaded. The footer mod runs it when a session starts and at each `/reload-plugins` that changed the mod. It writes `loaded/<Claude pid>.json` in the state directory: the process id and start time, the plugin folder, its version and, in a git checkout, the commit and the paths `git status` lists. See "Troubleshooting" in the README.
- The `brief` skill covers gitignored dependencies such as `node_modules`: a worktree the agent creates lacks them, so the brief's `Rules` should say how the agent gets them before it runs the tests.

### Changed
- Claude hands out every part at the split: it sends each agent's first brief and queues the rest behind it.
- `nearby` prints its JSON only with `--session`, and takes exactly one of `--session` and `--quiet`.

### Fixed
- `send` settles a job `refused` with an error naming the lock file when a worktree's lock file names no job. It used to leave the job `sending` with no outcome, and a queued job stuck there for good.
- Two `send`s at once to a worktree whose last job had ended could both take it. Claims of a worktree now take turns, so one takes it and `send` refuses the other, naming that job.

## 2026.12.4

### Fixed
- `send` and `wait` fingerprint the files that were already changed with two git runs instead of two per file. In a folder with 1,900 untracked files (2.7 GB), each took about 2 minutes. Now `send` takes about 10 seconds there and `wait` about 5.

## 2026.12.3

### Changed
- The hook that records Claude's permission mode takes about 50 ms before each Bash command instead of 110 ms. It keeps Node's compiled code in `$TMPDIR/node-compile-cache`.

## 2026.12.2

### Added
- A Codex job runs with Claude's permission mode for that job only. `send` sets how often Codex asks for approval from the mode, turns network on for `auto` and `bypassPermissions` when Claude's own sandbox is off, and prints the change on stderr. The folders Codex may write stay as they are. `wait`, `abandon` and `targets` put back what the job changed, and leave a setting you changed during the job as you set it. A plugin hook records Claude's mode before each Bash command. `send` refuses while Claude is in plan mode. See "Job settings" in `docs/REFERENCE.md`.

### Changed
- claude-errands needs codex-cli 0.178.0. The protocol check and the e2e harness run on it.
- `wait` and `abandon` reject a job id that is not in the form `send` prints.
- `wait` reports how the turn ended. Agents no longer need a `RESULT` line. Claude reads the final answer to tell finished work from a question or a refusal.
- Claude and the agents now split a task and build their parts in parallel. Each checks its own work. Claude checks that the parts fit and merges them.

### Docs
- The README says what the footer mod runs, what it reads, and what it sends where.

## 2026.12.1

### Changed
- The button's planning prompt now names where Claude looks for unfinished work: the conversation, the session notes and open branches. It keeps the empty-prompt question apart from the split plan and states its limits in plain words: a session takes one brief at a time and a worktree takes one job.

### Fixed
- The agents line, its warnings and the button now come before the prompt footer's own modes instead of after them, so keys another plugin pins to the footer's right end stay at the screen's right edge.
- `send`, `wait` and `targets` no longer fail with `stdout maxBuffer length exceeded` when the machine's process list passes 1 MiB, as it does when dozens of agent shells with long command lines are running. The `ps` and `lsof` reads that find the Codex daemon now accept up to 64 MiB, and output past that names the program in the error.

## 2026.11.7

### Added
- claude-errands lists live pi and omp TUI sessions beside Codex threads in `targets` and `nearby`. They report themselves through `pi/claude-errands.ts`, an extension pi and omp load, which answers `hello` on a socket in `<state dir>/live/`.
- `send --target pi:<session id>` and `omp:<session id>` send briefs to those sessions, and `wait` and `abandon` work on their jobs as on Codex jobs. The session queues each brief in `<state dir>/agent-jobs/`, starts it when idle, and records how its run ended. A brief that joins a run the person started is reported `failed`; typing into the brief's own run is reported, not counted against it. A brief the session took but has not shown stops `wait` with exit 4 and stays open, since only a rejection from the agent proves it will not run. A TUI opened later on a session whose process died takes over its waiting briefs.
- Job records are written with mode 600 and hold the exact message the agent is sent.
- `setup-pi` links that extension into `~/.pi/agent/extensions/` and `~/.omp/agent/extensions/`. It replaces only its own link and refuses any other file there.
- `npm run agents-e2e` checks detection and sending against the real pi and omp TUIs.
- `wait` says once when an omp job is queued behind a background job in its session, such as a dev server an earlier run started, and keeps waiting. The job starts when that run ends.

### Changed
- `nearby` prints `{"sessions": [...], "failed": [...]}` instead of a bare array. Each session names its `agent`, sessions are sorted by `id`, and a failed Codex or pi/omp check is listed in `failed` while the other check's sessions are still shown. With `--quiet` it exits 1 when nothing is listed because a check failed.
- `targets` lists pi and omp sessions after the Codex threads. When a check fails it prints what the other found, then the failure on stderr, and exits 1. With no managed Codex daemon it no longer fails; it lists what else it finds.
- The footer line shows pi and omp sessions after the Codex ones, each agent's name in its own color. The button reads **↗ Hand off** when a pi or omp session is open, and **↗ Work with Codex** when only Codex sessions are.
- A failed Codex or pi/omp check shows its own warning in the footer and leaves the other check's sessions listed. `Agent check failed` means `nearby` itself failed.
- The approval notification names the agent: `Codex needs approval`, `pi needs approval` or `omp needs approval`.
- Claude's note lists every open session as `<agent> session <target id>`, so Claude offers pi and omp sessions too.
- `wait`'s approval stop names the agent's pane: Codex, pi or omp.

### Fixed
- The change report no longer lists files a rebase or merge brought in as outside the allow-list. A brief that told the agent to rebase onto `main` had every file `main` changed listed under `Outside allow-list`, and `main`'s commits listed as the job's. Those paths are now listed under `Brought in from <branch> at <commit>, not counted against the allow-list`, as long as they are the same as at that commit. A path the agent changed again is still `Outside allow-list`. Only commits a branch already held when the brief was sent count, so files from commits that reached `main` after the send stay under `Outside allow-list`. So does everything when the job's branch had earlier commits of its own that the rebase rewrote. The job record now holds each branch ahead of the base commit and where it pointed, and a job sent before this change reports as before.
- `wait` follows a Codex job through a daemon restart. A restart, such as `codex app-server daemon restart`, interrupts the running turn and Codex continues the work in a new turn; `wait` used to report the job `failed` with `turn status interrupted` while Codex kept working in its worktree. It now waits for the turn that resumed the job, reports how that turn ended, and prints `Resumed after a Codex server restart: yes`. An interrupted turn that nothing resumed is reported `failed` once it has read that way for 5 seconds.
- A failed turn on a job that creates its worktree is reported `failed` with the turn's error and the failed worktree checks; `no-worktree` applies when the turn completed.

## 2026.11.6

### Fixes
- `send` refuses a Codex thread that has closed (status `notLoaded`) and prints no job id. The daemon would accept the job into a queue nothing runs.
- `wait` stops with an error when a job sits in the queue of a closed thread, and says what you can do with it. It reports a job that neither a queue nor a turn holds as lost.
- `wait` exits 3 when an approval stays pending for 5 polls in a row, about two minutes at the default interval. The job stays open, so `wait` can run again once you've answered in the Codex pane.
- `send` remembers a target only after a thread takes the job, so a thread it refused isn't used for the next send.
- `abandon` on a record a crashed `send` left at `sending` now records the delivery as `unknown`.

### Docs
- A closed session's thread stays loaded for about a minute after you quit it (measured on codex 0.167.0, on threads with no turns). `send` still accepts it in that time, and the job runs with nobody at the pane. The README, the reference and the send skill say so now.
- The brief skill says to name the lint diagnostics an agent may run when a brief limits it to the test command.

## 2026.11.5

### Docs
- The README's Privacy section, which 2026.11.4 linked through `privacyPolicyUrl` but left out, is now in the README.

## 2026.11.4

### Docs
- The README has a Privacy section: what stays on your machine and for how long, what goes to OpenAI through your Codex account, and that the plugin has no telemetry. `plugin.json` links it through `privacyPolicyUrl`.

## 2026.11.3

### Docs
- `plugin.json` now links the reference docs through `documentationUrl`, so the Claude directory listing shows them.

## 2026.11.2

### Other
- The footer's animated line now uses a plain `Client` element and the mod's tests live in `mod-test/`, so the plugin passes the Claude directory's checks. Nothing changes in how the plugin works.

### Docs
- The README says which programs the plugin runs and why, what its prompt hooks add, what the **↗ Work with Codex** button's prompt carries, and which environment variables it reads.

## 2026.11.1

### Features
- The Codex line and the **↗ Work with Codex** button are now at the bottom right of the prompt footer: `Codex 01a1b2c3 (.) idle  ↗ Work with Codex`. A working session shows a spinner and its turn time, and one waiting on you shows `needs approval`.
- When a Codex session starts waiting for approval, you get a native notification, or a toast if Claude Code can't send one.
- `/claude-errands:work-with-codex [task]` starts the same planning turn as the button, from the keyboard.
- With a Codex session open, Claude asks whether to hand implementation work to Codex or do it here. Pick Codex and it shows you the brief and sends it in the same turn. It doesn't ask for questions, reviews or one-line fixes, or when you already said where the work goes.
- `nearby <dir> --quiet` prints nothing and exits 0 when a session is open, 2 when none is, and 1 on an error.

### Fixes
- The Codex check no longer fails with `ENOENT` when Claude's shell is in a directory that no longer exists.
- `/reload-plugins` no longer hides open Codex sessions when Claude's shell is in a subfolder.

### Docs
- The README has examples, troubleshooting, support, the full text of the note Claude gets, and what leaves your machine. The banner shows the footer line.

### Removed
- The line above Claude's prompt. claude-errands draws nothing there now.

## 2026.10.2

First public release.

### Features
- `send` checks a brief, records the job and queues it to a live Codex session. `wait` waits for that turn to end and prints the outcome: `done`, `question`, `declined`, `unclassified`, `failed` or `no-worktree`, with the job's commits, the changed paths outside the brief's allow-list, and whether the agent left anything uncommitted.
- `targets` lists the Codex sessions the daemon has loaded, `nearby <dir>` lists the ones working in a folder as JSON, and `abandon` frees a worktree held by a job.
- A brief with `Repo:` and `Base:` lines asks Codex to create a fresh worktree for the job. `send` refuses a worktree path that would show up as untracked files in a repository that does not ignore it, and names the line to add.
- The `brief` and `send` skills teach Claude to write a brief and to act on each outcome.
- A line above Claude's prompt names the Codex sessions open in the session's folder, with a **↗ Work with Codex** button. Pressing it has Claude plan how to split the work with those sessions and ask you before sending anything.
- While a Codex session works, that line shows a spinner and how long the turn has run, or `needs approval` when Codex waits on you. Other plugins' lines above the prompt still show.
- Claude gets a hidden note naming the open Codex sessions with your next message, only when they change, so the system prompt and its cache stay the same.
- `ws` ships inside the plugin, so it runs without `npm install`.
- Finding the Codex daemon stops after 5 seconds when `ps` or `lsof` hangs.
