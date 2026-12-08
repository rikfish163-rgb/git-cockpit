---
name: git-cockpit
description: >-
  High-speed Git repository inspection, branch/worktree switching, hunk diff review,
  and one-click Commit/Push/PR workflows powered by Git Cockpit. Use when the user
  wants to inspect git status/branches/worktrees/PRs, switch branches safely, spin up
  an isolated worktree, or commit, push, and create a pull request.
---

# Git Cockpit

Git Cockpit provides both a live Antigravity side-pane UI and fast MCP tools backed by a shared batched Git engine (`--no-optional-locks`, porcelain v2, multi-forge support).

## Surface the Side-Pane Pill

When the user asks to view repository git status, branches, worktrees, diffs, or PRs in Antigravity App, include a single clickable pill to toggle the live side-pane cockpit (do not repeat if already open):

```markdown
[Git Cockpit](sidecar://git-cockpit/git_cockpit/)
```

For full-width multi-repo and worktree orchestration outside a single conversation, remind the user they can open **Git Cockpit** from **Plugins** in the left sidebar (powered by the `git_cockpit_open` MCP App entrypoint).

## Fast MCP Tool Workflow

Prefer the `git-cockpit_cockpit` MCP tools over chaining multiple shell `git` calls:

- **`git_cockpit_snapshot`**: Returns local branch, ahead/behind, staged/unstaged/untracked/conflicted counts, worktrees, stashes, recent commits, and optional inline status card in one parallel batch.
- **`git_cockpit_diff`**: Inspects structured file or branch (`base...HEAD`) diffs with binary and large-file safeguards.
- **`git_cockpit_branch_switch`**: Switches or creates branches safely, with `autoStash: true` when uncommitted changes exist or `createWorktree: true` for isolated parallel work.
- **`git_cockpit_worktree`**: Lists, creates (with optional `.env`/cache asset linking), removes, or prunes Git worktrees.
- **`git_cockpit_ship`**: Runs the Commit → Push → PR pipeline (supports `mode: "commit" | "commit_push" | "commit_push_pr"`, protected-branch auto-branching, draft PRs, and conventional commit drafting).
- **`git_cockpit_pr`**: Lists open PRs, inspects CI checks and review status for the current branch, or checks out a PR locally.

## Safety Rules

Always ask the user for explicit confirmation before executing destructive or remote-rewriting operations:
- Force push (always prefer `--force-with-lease`, never bare `--force`)
- Hard reset (`git reset --hard`) or discarding uncommitted changes
- Force-deleting an unmerged branch or dirty worktree
- Pushing directly to a protected default branch (`main`, `master`, `production`) without creating a feature branch
