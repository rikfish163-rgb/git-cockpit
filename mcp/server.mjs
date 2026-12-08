import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  getCommandLogs,
  probeGitCapabilities,
  resolveRepoContext,
} from '../core/git-runner.mjs';
import {
  applyHunkAction,
  cherryPickCommit,
  commitChanges,
  controlGitOperation,
  createBranch,
  createCheckpoint,
  deleteBranch,
  deleteCheckpoint,
  discardFiles,
  fetchRemote,
  getDraftMessage,
  getRepoDiff,
  getRepoSnapshot,
  invalidateRepoSnapshot,
  mergeBranch,
  pullBranch,
  pushBranch,
  rebaseBranch,
  renameBranch,
  resolveConflictFile,
  restoreCheckpoint,
  revertCommit,
  shipChanges,
  stageFiles,
  stashOp,
  switchBranch,
  undoLastCommitSoft,
  unstageFiles,
} from '../core/repo-service.mjs';
import {
  createWorktree,
  discoverRepositories,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
} from '../core/worktree-service.mjs';
import {
  checkoutPullRequest,
  createPullRequest,
  getForgeOverview,
  probeForgeClis,
} from '../core/forge-service.mjs';
import { SettingsStore, resolveDataDir } from '../core/settings-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://git-cockpit/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
    if (arg === '--data-dir' && argv[i + 1]) return argv[i + 1];
  }
  return '';
}

function readMcpAppHtml() {
  const candidates = [
    process.env.GIT_COCKPIT_MCP_HTML,
    join(__dirname, 'dist', 'index.mcp.html'),
    join(__dirname, 'dist', 'app.html'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      return readFileSync(p, 'utf8');
    }
  }
  return '<!doctype html><html><body><p>Git Cockpit MCP App HTML not built yet. Run <code>npm run build</code>.</p></body></html>';
}

function formatSnapshotSummary(snap) {
  const branchLabel = snap.status.detached
    ? `DETACHED @ ${snap.status.oid.slice(0, 7)}`
    : snap.status.head || '(unborn)';
  const sync = snap.status.upstream
    ? ` (upstream: ${snap.status.upstream}, ↑${snap.status.ahead} ↓${snap.status.behind})`
    : ' (no upstream)';
  const c = snap.status.counts;
  const lines = [
    `Repository: ${snap.repoName} (${snap.repoRoot})`,
    `Branch: ${branchLabel}${sync}`,
    `Changes: ${c.total} total (${c.staged} staged, ${c.unstaged} unstaged, ${c.untracked} untracked, ${c.conflicted} conflicted)`,
    `Worktrees: ${snap.worktrees.length} | Local branches: ${snap.branches.local.length} | Stashes: ${snap.stashes.length} | Checkpoints: ${snap.checkpoints.length}`,
  ];
  if (snap.operation.active) {
    lines.push(`Active Operation: ${snap.operation.active.toUpperCase()} IN PROGRESS`);
  }
  if (snap.status.files.length > 0) {
    lines.push('Modified files:');
    for (const f of snap.status.files.slice(0, 20)) {
      lines.push(`  [${f.xy}] ${f.path}`);
    }
    if (snap.status.files.length > 20) {
      lines.push(`  ... and ${snap.status.files.length - 20} more`);
    }
  }
  return lines.join('\n');
}

function compactSnapshotForTrajectory(snap) {
  // Keep trajectory payloads compact (well below 1 MiB MCP App cap)
  return {
    ...snap,
    commits: (snap.commits || []).slice(0, 40),
    branches: {
      local: (snap.branches?.local || []).slice(0, 120),
      remote: (snap.branches?.remote || []).slice(0, 120),
    },
  };
}

export function createGitCockpitMcpServer({ dataDir = resolveDataDir(parseDataDirArg(process.argv)) } = {}) {
  const settingsStore = new SettingsStore(dataDir);

  const server = new McpServer(
    {
      name: 'git-cockpit',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // Register MCP App HTML resource
  server.registerResource(
    'git_cockpit_app',
    APP_URI,
    {
      title: 'Git Cockpit UI',
      description: 'Interactive Git, Branch, Worktree, Diff, and One-Click PR Cockpit',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: readMcpAppHtml(),
        },
      ],
    })
  );

  // 1. Global full-page MCP App entrypoint (Left sidebar -> Plugins -> Git Cockpit)
  server.registerTool(
    'git_cockpit_open',
    {
      title: 'Git Cockpit',
      description: 'Open the full-page Git Cockpit multi-repo, branch, worktree, and PR command center.',
      inputSchema: {
        repoPath: z.string().optional().describe('Optional path to a Git repository to focus immediately.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'global', title: 'Git Cockpit' }],
        },
      },
    },
    async ({ repoPath } = {}) => {
      const settings = settingsStore.get();
      const workspaceUris = repoPath ? [repoPath] : [];
      const repos = await discoverRepositories({
        workspaceUris,
        pinnedRepos: settings.pinnedRepos,
        recentRepos: settings.recentRepos,
      });
      const initialRepo = repoPath
        ? (await resolveRepoContext(repoPath).then((c) => c.repoRoot).catch(() => repos[0]?.path || ''))
        : repos[0]?.path || '';

      let snapshot = null;
      if (initialRepo) {
        snapshot = compactSnapshotForTrajectory(
          await getRepoSnapshot(initialRepo, { force: true, customForges: settings.customForges })
        );
      }

      const text = snapshot
        ? formatSnapshotSummary(snapshot)
        : `Git Cockpit opened (${repos.length} known repositories). Pass a repository path or add one in the UI.`;

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          surface: 'global',
          repos,
          activeRepo: initialRepo,
          snapshot,
          settings,
        },
      };
    }
  );

  // 2. Fast Repo Snapshot (renders interactive inline card in chat + plain text for CLI/IDE)
  server.registerTool(
    'git_cockpit_snapshot',
    {
      title: 'Git Repository Snapshot',
      description: 'Inspect Git repository status, branch sync, worktrees, stashes, conflicts, and recent commits in a single parallel batch.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository or any file/folder inside it.'),
        commitLimit: z.number().int().min(5).max(120).optional().describe('Number of recent commits to include (default 40).'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ repoPath, commitLimit = 40 }) => {
      const settings = settingsStore.get();
      const snap = await getRepoSnapshot(repoPath, {
        force: true,
        commitLimit,
        customForges: settings.customForges,
      });
      settingsStore.recordRecentRepo(snap.repoRoot);
      const compact = compactSnapshotForTrajectory(snap);
      return {
        content: [{ type: 'text', text: formatSnapshotSummary(compact) }],
        structuredContent: {
          surface: 'inline',
          activeRepo: compact.repoRoot,
          repos: [{ path: compact.repoRoot, name: compact.repoName, inWorkspace: true }],
          snapshot: compact,
          settings,
        },
      };
    }
  );

  // 3. Diff Inspector
  server.registerTool(
    'git_cockpit_diff',
    {
      title: 'Inspect Git Diff',
      description: 'Read structured file or branch diff (working, staged, untracked, commit, or branch base...HEAD) with binary and large-file safeguards.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository.'),
        mode: z.enum(['working', 'staged', 'untracked', 'commit', 'branch']).default('working'),
        filePath: z.string().optional().describe('Optional repo-relative path to inspect.'),
        commitHash: z.string().optional().describe('Commit SHA when mode is "commit".'),
        baseRef: z.string().optional().describe('Base ref when mode is "branch".'),
      },
    },
    async ({ repoPath, mode, filePath, commitHash, baseRef }) => {
      const diff = await getRepoDiff(repoPath, { mode, filePath, commitHash, baseRef });
      const summary = [
        `Diff (${mode}): ${diff.files.length} file(s), +${diff.totalAdditions} / -${diff.totalDeletions}${diff.truncated ? ' [truncated]' : ''}`,
        ...diff.files.slice(0, 15).map((f) => `  [${f.status}] ${f.path} (+${f.additions}/-${f.deletions}${f.binary ? ', binary' : ''})`),
      ].join('\n');
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: diff,
      };
    }
  );

  // 4. One-Click Ship (Commit / Push / PR)
  server.registerTool(
    'git_cockpit_ship',
    {
      title: 'Commit, Push & Create PR',
      description: 'Execute the one-click Commit, Push, and Pull Request pipeline with protected-branch auto-branching and multi-forge support.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository.'),
        mode: z.enum(['commit', 'commit_push', 'commit_push_pr']).default('commit_push_pr'),
        commitTitle: z.string().optional().describe('Commit subject line (auto-drafted from diff if omitted).'),
        commitBody: z.string().optional().describe('Optional commit body.'),
        prTitle: z.string().optional().describe('PR/MR title (defaults to commitTitle).'),
        prBody: z.string().optional().describe('PR/MR Markdown description.'),
        baseBranch: z.string().optional().describe('Target base branch for PR (defaults to repo default branch).'),
        newBranchName: z.string().optional().describe('Optional new branch name to create before committing.'),
        draftPr: z.boolean().optional().describe('Create the PR as a draft.'),
        autoStageAll: z.boolean().optional().describe('Automatically stage all changes if nothing is staged (default true).'),
        stripCoAuthor: z.boolean().optional().describe('Strip Co-Authored-By trailers (default true).'),
      },
    },
    async (args) => {
      const settings = settingsStore.get();
      const res = await shipChanges(args.repoPath, {
        ...args,
        protectedBranches: settings.protectedBranches,
        autoStageAll: args.autoStageAll ?? settings.shipAutoStageAll,
        draftPr: args.draftPr ?? settings.shipDraftPr,
        stripCoAuthor: args.stripCoAuthor ?? settings.shipStripCoAuthor,
        autoPullRebase: settings.shipAutoPullRebase,
        customForges: settings.customForges,
      });
      const lines = [
        `Ship (${res.mode}) succeeded on branch "${res.branch}".`,
        ...res.steps.map((s) => `- ${s.step}: ${s.title || s.branch || s.url || s.remote || 'done'}`),
      ];
      if (res.pr?.url) lines.push(`PR URL: ${res.pr.url}`);
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          ...res,
          snapshot: res.snapshot ? compactSnapshotForTrajectory(res.snapshot) : null,
        },
      };
    }
  );

  // 5. Branch Switch / Create
  server.registerTool(
    'git_cockpit_branch_switch',
    {
      title: 'Switch or Create Git Branch',
      description: 'Safely switch to a local/remote branch or create a new branch, with optional auto-stash for dirty working trees.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository.'),
        branch: z.string().describe('Branch name (or remote branch like origin/feat/foo when isRemote is true).'),
        create: z.boolean().optional().describe('Create a new branch instead of switching to an existing one.'),
        startPoint: z.string().optional().describe('Start ref when creating a new branch (default HEAD).'),
        isRemote: z.boolean().optional().describe('Set true when checking out a remote-tracking branch.'),
        autoStash: z.boolean().optional().describe('Automatically stash uncommitted changes before switching.'),
      },
    },
    async ({ repoPath, branch, create = false, startPoint = 'HEAD', isRemote = false, autoStash = false }) => {
      const result = create
        ? await createBranch(repoPath, { name: branch, startPoint, checkout: true })
        : await switchBranch(repoPath, { branch, isRemote, autoStash });
      const snap = compactSnapshotForTrajectory(await getRepoSnapshot(repoPath, { force: true }));
      return {
        content: [{ type: 'text', text: `${create ? 'Created and switched to' : 'Switched to'} branch "${snap.status.head}".${result.stashed ? ` Auto-stashed dirty changes (${result.stashLabel}).` : ''}` }],
        structuredContent: { ...result, snapshot: snap },
      };
    }
  );

  // 6. Worktree Manager
  server.registerTool(
    'git_cockpit_worktree',
    {
      title: 'Manage Git Worktrees',
      description: 'List, create (with Orca-style shared asset linking), remove, or prune isolated Git worktrees.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository.'),
        action: z.enum(['list', 'create', 'remove', 'prune']).default('list'),
        branch: z.string().optional().describe('Branch name when action is "create".'),
        baseRef: z.string().optional().describe('Base ref when action is "create" (default HEAD).'),
        existingBranch: z.boolean().optional().describe('Check out an existing branch in the new worktree.'),
        worktreePath: z.string().optional().describe('Worktree path when action is "remove" or custom destination for "create".'),
        deleteBranch: z.boolean().optional().describe('Delete associated local branch when removing worktree.'),
        force: z.boolean().optional().describe('Force remove even if dirty/unmerged (use only after user confirmation).'),
      },
    },
    async (args) => {
      const settings = settingsStore.get();
      if (args.action === 'list') {
        const worktrees = await listWorktrees(args.repoPath);
        const text = worktrees.map((w) => `${w.isCurrent ? '*' : ' '} ${w.branch || '(detached)'} -> ${w.path}`).join('\n');
        return { content: [{ type: 'text', text: text || 'No worktrees found.' }], structuredContent: { worktrees } };
      }
      if (args.action === 'create') {
        const res = await createWorktree(args.repoPath, {
          branch: args.branch,
          baseRef: args.baseRef || 'HEAD',
          existingBranch: Boolean(args.existingBranch),
          targetPath: args.worktreePath || '',
          locationMode: settings.worktreeLocation,
          sharedAssets: settings.worktreeSharedAssets,
          linkNodeModules: settings.worktreeAutoLinkNodeModules,
        });
        invalidateRepoSnapshot(args.repoPath);
        return {
          content: [{ type: 'text', text: `Created worktree for branch "${res.branch}" at ${res.path}${res.linkedAssets.length ? ` (linked ${res.linkedAssets.map((a) => a.path).join(', ')})` : ''}.` }],
          structuredContent: res,
        };
      }
      if (args.action === 'remove') {
        const res = await removeWorktree(args.repoPath, {
          worktreePath: args.worktreePath,
          deleteBranch: Boolean(args.deleteBranch),
          force: Boolean(args.force),
        });
        invalidateRepoSnapshot(args.repoPath);
        return {
          content: [{ type: 'text', text: `Removed worktree ${res.removedPath}${res.branchDeleted ? ` and deleted branch ${res.branch}` : ''}.` }],
          structuredContent: res,
        };
      }
      const res = await pruneWorktrees(args.repoPath);
      return { content: [{ type: 'text', text: res.output || 'Pruned stale worktree metadata.' }], structuredContent: res };
    }
  );

  // 7. PR / MR Inspector & Checkout
  server.registerTool(
    'git_cockpit_pr',
    {
      title: 'Inspect or Checkout Pull Requests',
      description: 'List open PRs/MRs, inspect CI check status for the current branch, or checkout a PR locally.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to the Git repository.'),
        action: z.enum(['overview', 'checkout']).default('overview'),
        prNumber: z.union([z.number(), z.string()]).optional().describe('PR/MR number when action is "checkout".'),
        force: z.boolean().optional().describe('Bypass 45s SWR cache.'),
      },
    },
    async ({ repoPath, action, prNumber, force = false }) => {
      const settings = settingsStore.get();
      if (action === 'checkout') {
        const res = await checkoutPullRequest(repoPath, prNumber, { customForges: settings.customForges });
        return {
          content: [{ type: 'text', text: `Checked out PR #${prNumber}. ${res.output || ''}`.trim() }],
          structuredContent: res,
        };
      }
      const snap = await getRepoSnapshot(repoPath, { customForges: settings.customForges });
      const forge = await getForgeOverview(snap.repoRoot, {
        branch: snap.status.head,
        force,
        customForges: settings.customForges,
      });
      const lines = [
        `Forge: ${forge.remote ? `${forge.remote.type} (${forge.remote.fullSlug})` : 'none'} | Default base: ${forge.defaultBranch}`,
        forge.currentPr
          ? `Current branch PR: #${forge.currentPr.number} ${forge.currentPr.title} [${forge.currentPr.state}${forge.currentPr.isDraft ? '/DRAFT' : ''}] CI=${forge.currentPr.checks.state} -> ${forge.currentPr.url}`
          : `No open PR for branch "${snap.status.head}".${forge.createPrUrl ? ` Create URL: ${forge.createPrUrl}` : ''}`,
        `Open PRs (${forge.openPrs.length}):`,
        ...forge.openPrs.slice(0, 10).map((p) => `  #${p.number} [${p.headBranch} -> ${p.baseBranch}] ${p.title} (CI: ${p.checks.state})`),
      ];
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: forge,
      };
    }
  );

  // 8. Unified App-Only Dispatcher for MCP App interactive views (hidden from model in App)
  server.registerTool(
    'git_cockpit_app_action',
    {
      title: 'Git Cockpit App Action',
      description: 'Internal UI action dispatcher invoked by the Git Cockpit MCP App view.',
      inputSchema: {
        action: z.string(),
        payload: z.record(z.unknown()).optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async ({ action, payload = {} }) => {
      const p = payload || {};
      const settings = settingsStore.get();
      const repo = typeof p.repo === 'string' ? p.repo : '';

      const withSnap = async (res) => {
        const snapshot = repo
          ? compactSnapshotForTrajectory(await getRepoSnapshot(repo, { force: true, customForges: settings.customForges }))
          : null;
        return { ...res, snapshot };
      };

      let result;
      switch (action) {
        case 'health':
          result = { ok: true, mode: 'mcp', git: await probeGitCapabilities(), clis: await probeForgeClis(), dataDir };
          break;
        case 'repos':
          result = {
            repos: await discoverRepositories({
              workspaceUris: Array.isArray(p.workspaceUris) ? p.workspaceUris : [],
              pinnedRepos: settings.pinnedRepos,
              recentRepos: settings.recentRepos,
            }),
            settings,
          };
          break;
        case 'repo_add': {
          const ctx = await resolveRepoContext(String(p.path || ''));
          result = { ok: true, repoRoot: ctx.repoRoot, settings: settingsStore.recordRecentRepo(ctx.repoRoot) };
          break;
        }
        case 'repo_pin':
          result = { ok: true, settings: settingsStore.togglePinRepo(String(p.repo || '')) };
          break;
        case 'settings_get':
          result = settings;
          break;
        case 'settings_update':
          result = settingsStore.update(p.patch || p);
          break;
        case 'snapshot': {
          const snap = await getRepoSnapshot(repo, { force: Boolean(p.force), commitLimit: Number(p.limit) || 60, customForges: settings.customForges });
          settingsStore.recordRecentRepo(snap.repoRoot);
          result = p.etag && p.etag === snap.etag ? { unchanged: true, etag: snap.etag, repoRoot: snap.repoRoot } : compactSnapshotForTrajectory(snap);
          break;
        }
        case 'forge':
          result = await getForgeOverview(repo, { branch: String(p.branch || ''), force: Boolean(p.force), customForges: settings.customForges });
          break;
        case 'diff':
          result = await getRepoDiff(repo, p);
          break;
        case 'logs':
          result = { logs: getCommandLogs(repo || null, 80) };
          break;
        case 'draft':
          result = await getDraftMessage(repo, p);
          break;
        case 'stage':
          result = await withSnap(await stageFiles(repo, p.paths || []));
          break;
        case 'unstage':
          result = await withSnap(await unstageFiles(repo, p.paths || []));
          break;
        case 'hunk':
          result = await withSnap(await applyHunkAction(repo, p));
          break;
        case 'discard':
          result = await withSnap(await discardFiles(repo, p));
          break;
        case 'commit':
          result = await withSnap(await commitChanges(repo, { ...p, stripCoAuthor: p.stripCoAuthor ?? settings.shipStripCoAuthor }));
          break;
        case 'push':
          result = await withSnap(await pushBranch(repo, { ...p, autoPullRebase: p.autoPullRebase ?? settings.shipAutoPullRebase }));
          break;
        case 'pull':
          result = await withSnap(await pullBranch(repo, p));
          break;
        case 'fetch':
          result = await withSnap(await fetchRemote(repo, p));
          break;
        case 'ship': {
          const shipRes = await shipChanges(repo, {
            ...p,
            protectedBranches: settings.protectedBranches,
            autoStageAll: p.autoStageAll ?? settings.shipAutoStageAll,
            draftPr: p.draftPr ?? settings.shipDraftPr,
            stripCoAuthor: p.stripCoAuthor ?? settings.shipStripCoAuthor,
            autoPullRebase: p.autoPullRebase ?? settings.shipAutoPullRebase,
            customForges: settings.customForges,
          });
          result = { ...shipRes, snapshot: shipRes.snapshot ? compactSnapshotForTrajectory(shipRes.snapshot) : null };
          break;
        }
        case 'branch_switch':
          result = await withSnap(await switchBranch(repo, p));
          break;
        case 'branch_create':
          result = await withSnap(await createBranch(repo, p));
          break;
        case 'branch_delete':
          result = await withSnap(await deleteBranch(repo, p));
          break;
        case 'branch_rename':
          result = await withSnap(await renameBranch(repo, p));
          break;
        case 'branch_merge':
          result = await withSnap(await mergeBranch(repo, p));
          break;
        case 'branch_rebase':
          result = await withSnap(await rebaseBranch(repo, p));
          break;
        case 'cherry_pick':
          result = await withSnap(await cherryPickCommit(repo, p));
          break;
        case 'revert':
          result = await withSnap(await revertCommit(repo, p));
          break;
        case 'undo_soft':
          result = await withSnap(await undoLastCommitSoft(repo));
          break;
        case 'stash':
          result = await withSnap(await stashOp(repo, p));
          break;
        case 'checkpoint_create':
          result = await withSnap(await createCheckpoint(repo, p));
          break;
        case 'checkpoint_restore':
          result = await withSnap(await restoreCheckpoint(repo, p));
          break;
        case 'checkpoint_delete':
          result = await withSnap(await deleteCheckpoint(repo, p));
          break;
        case 'conflict_resolve':
          result = await withSnap(await resolveConflictFile(repo, p));
          break;
        case 'operation_control':
          result = await withSnap(await controlGitOperation(repo, p));
          break;
        case 'worktree_create': {
          const wtRes = await createWorktree(repo, {
            ...p,
            locationMode: p.locationMode || settings.worktreeLocation,
            sharedAssets: p.sharedAssets || settings.worktreeSharedAssets,
            linkNodeModules: p.linkNodeModules ?? settings.worktreeAutoLinkNodeModules,
          });
          invalidateRepoSnapshot(repo);
          result = await withSnap(wtRes);
          break;
        }
        case 'worktree_remove':
          result = await withSnap(await removeWorktree(repo, p));
          break;
        case 'worktree_prune':
          result = await withSnap(await pruneWorktrees(repo));
          break;
        case 'pr_create':
          result = await createPullRequest(repo, { ...p, customForges: settings.customForges });
          break;
        case 'pr_checkout':
          result = await withSnap(await checkoutPullRequest(repo, p.number, { customForges: settings.customForges }));
          break;
        default:
          throw new Error(`Unknown app action: ${action}`);
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
  );

  return server;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  return (
    process.argv[1].endsWith('server.mjs') ||
    process.argv[1].endsWith('server.bundle.mjs')
  );
})();

if (isEntrypoint) {
  const server = createGitCockpitMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
