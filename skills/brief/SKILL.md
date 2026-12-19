---
name: brief
description: Use when writing a brief to send with claude-errands. The template gives the required headings. The allow-list keeps your changes and the agent's changes apart.
---

# Writing a brief

A brief is one Markdown file per job. claude-errands' `send` rejects a brief that does not have these headings.

```markdown
# Job: <one line>

## Worktree
<absolute path of the agent's worktree>
Branch: <branch checked out there>

## Allowed paths
- <glob relative to the worktree, one per line>

## Test command
`<the exact command, with set -o pipefail if it pipes>`

## Rules
<see below>

## Work
<numbered findings or tasks, each with file:line where known>
```

claude-errands rejects: a missing or empty section (`Rules` may be empty), a first line that is not `# Job: <title>`, a relative worktree path or one with a `.` or `..` part or a doubled `/`, a `Worktree` section without a `Branch:` line, a repeated heading, an allow-list line that is not `- <glob>`, and an allow-list entry that is absolute or contains `..`. At send time it also checks that the worktree exists, is a git work tree, and is on the stated branch.

## A new worktree for the job

When the session works in a folder above the repository (a cs session root holding `repo/`), or in the repository itself when it runs with `--add-dir <repo>/.git`, the agent can create the job's worktree itself. Name the worktree to create and its new branch, and add the repository and the base:

```markdown
## Worktree
<absolute path of the worktree the agent creates>
Branch: <new branch>
Repo: <absolute path of the repository's root>
Base: <commit, branch or tag to start from>
```

`Repo:` and `Base:` come together or not at all, and `Repo:` follows the worktree path's rules: absolute, with no `.` or `..` part and no doubled `/`. At send time claude-errands refuses the brief when the repository is not a repository root, the base is not a commit, the branch is invalid or already exists, the worktree path exists or passes through a broken symlink, the worktree path sits in a work tree that does not ignore it (the error names the `.gitignore` line to add), or the target session's folder does not hold the repository and the worktree path, or the session cannot write the repository's git directory. claude-errands puts the exact `git worktree add` command in the agent's message; do not write it into the brief. A follow-up brief for that worktree is an ordinary brief without `Repo:` and `Base:`.

The worktree the agent creates starts with only tracked files, so it lacks gitignored dependencies such as `node_modules`. If the test command needs them, tell the agent in `Rules` how to get them before running it. For example, tell the agent to link the repository's dependencies with `ln -s <repository root>/node_modules node_modules` and leave the link uncommitted.

## Allowed paths

The allow-list keeps your changes and the agent's changes apart. List every path the agent may change as a glob (`src/relay/**`). Keep the list disjoint from the paths you edit yourself during the job. When the job ends, claude-errands reports every path the agent changed outside the list.

## Rules that have worked

- One commit per finding. If the sandbox prevents commits, list one change set per finding instead, naming the files and changes. No push, no deploy.
- Test first: quote the failing test line in the final message before the fix.
- Where a finding and the spec disagree, follow the spec and say so.
- Name the paths that are off limits, even though the allow-list implies them.
- If the brief limits the agent to the test command, name the lint diagnostics it may also run on its own files. Without that, the agent stops to ask.
- The final message lists commit ids (or the change sets when you cannot commit), the test count, and anything that did not fit.
