import { realpath, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { resolveRepoContext } from '../../core/git-runner.mjs';
import { checkCheckoutActivity } from '../../core/workspace-resolver.mjs';

export async function prepareWorktreeLaunch({ repoRoot, worktreePath, branch }) {
  const canonicalPath = await realpath(worktreePath);
  if (!(await stat(canonicalPath)).isDirectory()) throw new Error('Worktree path must be a directory');
  const target = await resolveRepoContext(canonicalPath);
  if (target.isBare || target.repoRoot === target.gitDir || await realpath(target.repoRoot) !== canonicalPath) {
    throw new Error('Worktree path must be the root of a Git checkout');
  }

  const repo = await resolveRepoContext(repoRoot);
  if (await realpath(repo.commonGitDir) !== await realpath(target.commonGitDir)) {
    throw new Error('Worktree belongs to a different Git repository');
  }

  const quotedPath = process.platform === 'win32'
    ? `'${canonicalPath.replaceAll("'", "''")}'`
    : `'${canonicalPath.replaceAll("'", "'\\''")}'`;
  const shell = process.platform === 'win32' ? 'PowerShell' : 'a terminal';
  return {
    ok: true,
    mode: 'open_required',
    worktreePath: canonicalPath,
    branch,
    repoName: basename(await realpath(repo.repoRoot)),
    openCommand: `agy --add-dir ${quotedPath}`,
    hint: `Open ${shell} in the worktree directory and run the command to start an Agent session.`,
  };
}

export async function checkSafeForGitMutation(repoRoot, { strictActiveGuard = true, ...opts } = {}) {
  const { runningConversations, indeterminate, reason } = await checkCheckoutActivity(repoRoot, opts);
  const code = runningConversations.length > 0
    ? 'ACTIVE_SESSION_RUNNING'
    : strictActiveGuard && indeterminate ? 'SESSION_STATE_UNKNOWN' : null;
  return code ? { allowed: false, code, runningConversations, reason } : { allowed: true };
}
