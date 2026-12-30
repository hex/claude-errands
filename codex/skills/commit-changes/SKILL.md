---
name: commit-changes
description: Use when a claude-errands job brief asks for commits, especially when the sandbox cannot write the Git directory and the job offers commit_changes.
---

# Commit a job's files

Follow this job's commit rule. When it authorizes `commit_changes`, use the tool for each requested commit after the relevant checks pass. Use ordinary Git only when the job permits that. A talk never authorizes a commit.

Give `message` and `paths`. List each changed file once, relative to the worktree and spelled exactly as on disk. Include deletions and both sides of a rename. Leave out folders, globs, unrelated edits and the job trailer. The tool adds the trailer.

- **committed** means the branch moved. Report the commit ID and changes in the final answer.
- **refused** means this call did not move the branch. Read the reason and paths. For **call again**, correct the request within the brief and retry. For **leave to Claude**, leave the files and index alone. Report the reason, any staged files, and the files and changes for each remaining commit in the final answer.
- **unknown** means the branch may have moved. Stop committing. Leave the changes in place and quote the reason in the final answer so Claude can check before committing anything else.

If the job offers the tool but it is missing, leave the changes for Claude and give the same per-commit list. Never change permissions or disable hooks or signing to get a commit through.
