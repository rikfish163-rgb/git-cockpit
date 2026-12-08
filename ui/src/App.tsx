import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createTransport } from './transport';
import type {
  CockpitSettings,
  CommandLogEntry,
  CommitGraphItem,
  DiffFile,
  DiffHunk,
  DiffResult,
  ForgeOverview,
  PullRequestItem,
  RepoEntry,
  RepoSnapshot,
  ShipResult,
  WorktreeItem,
} from './types';
import { TopBar } from './components/TopBar';
import { ConflictBanner } from './components/ConflictBanner';
import { ShipBar } from './components/ShipBar';
import { ChangesView, type SelectedDiffTarget } from './components/ChangesView';
import { BranchesWorktreesView } from './components/BranchesWorktreesView';
import { PrView } from './components/PrView';
import { GraphView } from './components/GraphView';
import { CommandPalette } from './components/CommandPalette';
import { SettingsModal } from './components/SettingsModal';
import { ConsoleDrawer } from './components/ConsoleDrawer';

const FALLBACK_SETTINGS: CockpitSettings = {
  language: 'zh-CN',
  worktreeLocation: 'sibling',
  worktreeSharedAssets: ['.env', '.env.local', '.env.development'],
  worktreeAutoLinkNodeModules: false,
  protectedBranches: ['main', 'master', 'production', 'release'],
  shipDefaultMode: 'commit_push_pr',
  shipAutoStageAll: true,
  shipDraftPr: false,
  shipStripCoAuthor: true,
  shipAutoPullRebase: true,
  diffMode: 'unified',
  autoFetchIntervalSec: 0,
  pinnedRepos: [],
  recentRepos: [],
  customForges: [],
};

export function App() {
  const transport = useMemo(() => createTransport(), []);

  const [surface, setSurface] = useState<'aux_pane' | 'global' | 'inline'>(transport.capabilities.surface);
  const [repos, setRepos] = useState<RepoEntry[]>([]);
  const [activeRepo, setActiveRepo] = useState('');
  const [snapshot, setSnapshot] = useState<RepoSnapshot | null>(null);
  const [forge, setForge] = useState<ForgeOverview | null>(null);
  const [forgeLoading, setForgeLoading] = useState(false);
  const [settings, setSettings] = useState<CockpitSettings>(FALLBACK_SETTINGS);

  const [tab, setTab] = useState<'changes' | 'branches' | 'prs' | 'graph'>('changes');
  const [selectedDiff, setSelectedDiff] = useState<SelectedDiffTarget | null>(null);
  const [diffResult, setDiffResult] = useState<DiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const [selectedCommit, setSelectedCommit] = useState<CommitGraphItem | null>(null);
  const [commitDiff, setCommitDiff] = useState<DiffResult | null>(null);
  const [commitDiffLoading, setCommitDiffLoading] = useState(false);

  const [liveConnected, setLiveConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastShip, setLastShip] = useState<ShipResult | null>(null);
  const [logs, setLogs] = useState<CommandLogEntry[]>([]);
  const [showConsole, setShowConsole] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [manualRepoInput, setManualRepoInput] = useState('');
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const activeRepoRef = useRef(activeRepo);
  activeRepoRef.current = activeRepo;

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.isError ? 5000 : 2800);
    return () => clearTimeout(t);
  }, [toast]);

  // Keep Antigravity aux pane tab title dynamically synced with branch + dirty count
  useEffect(() => {
    if (!snapshot) {
      transport.setTabTitle(null);
      return;
    }
    const br = snapshot.status.detached
      ? snapshot.status.oid.slice(0, 7)
      : snapshot.status.head || 'init';
    const dirty = snapshot.status.counts.total;
    const sync = snapshot.status.ahead > 0 ? ` ↑${snapshot.status.ahead}` : '';
    transport.setTabTitle(`Git · ${br}${dirty > 0 ? ` *${dirty}` : ''}${sync}`);
  }, [snapshot, transport]);

  const loadForge = useCallback(
    async (repo: string, branch: string, force = false) => {
      if (!repo) return;
      setForgeLoading(true);
      try {
        const res = await transport.getForge(repo, branch, force);
        if (activeRepoRef.current === repo) {
          setForge(res);
        }
      } catch {
        // Non-blocking: local git cockpit remains 100% functional offline
      } finally {
        setForgeLoading(false);
      }
    },
    [transport]
  );

  const loadSnapshot = useCallback(
    async (repo: string, force = false) => {
      if (!repo) return;
      try {
        const res = await transport.getSnapshot(repo, { force });
        if ('unchanged' in res && res.unchanged) return;
        const snap = res as RepoSnapshot;
        if (activeRepoRef.current !== repo) return;
        setSnapshot(snap);
        void loadForge(snap.repoRoot, snap.status.head, false);
        transport.getLogs(snap.repoRoot).then((r) => setLogs(r.logs || [])).catch(() => {});
      } catch (err) {
        notify((err as Error).message || '读取仓库状态失败', true);
      }
    },
    [transport, loadForge, notify]
  );

  const discoverFromUris = useCallback(
    async (uris: string[]) => {
      try {
        const res = await transport.discoverRepos(uris);
        setRepos(res.repos);
        if (res.settings) setSettings(res.settings);
        if (!activeRepoRef.current && res.repos.length > 0) {
          setActiveRepo(res.repos[0].path);
        } else if (uris.length > 0 && res.repos.length > 0 && res.repos[0].inWorkspace) {
          // Follow workspace switch automatically when user switches conversation workspace
          const currentStillInWorkspace = res.repos.some(
            (r) => r.path === activeRepoRef.current && r.inWorkspace
          );
          if (!currentStillInWorkspace) {
            setActiveRepo(res.repos[0].path);
          }
        }
      } catch (err) {
        notify((err as Error).message || '发现仓库失败', true);
      }
    },
    [transport, notify]
  );

  // Bootstrap transport + workspace listeners
  useEffect(() => {
    let unsubWs = () => {};
    let mounted = true;

    const boot = async () => {
      await transport.init((initial) => {
        if (!mounted) return;
        if (initial.surface) setSurface(initial.surface);
        if (initial.repos) setRepos(initial.repos);
        if (initial.settings) setSettings(initial.settings);
        if (initial.snapshot) setSnapshot(initial.snapshot);
        if (initial.activeRepo) setActiveRepo(initial.activeRepo);
      });

      const uris = await transport.getWorkspaceUris();
      if (mounted) {
        await discoverFromUris(uris);
      }
      unsubWs = transport.onWorkspaceChange((nextUris) => {
        void discoverFromUris(nextUris);
      });
    };

    void boot();
    return () => {
      mounted = false;
      unsubWs();
    };
  }, [transport, discoverFromUris]);

  // Subscribe to SSE / live delta events whenever activeRepo changes
  useEffect(() => {
    if (!activeRepo) return;
    setSelectedDiff(null);
    setDiffResult(null);
    setSelectedCommit(null);
    setCommitDiff(null);
    setLastShip(null);

    void loadSnapshot(activeRepo, true);

    const unsub = transport.subscribeRepoEvents(activeRepo, {
      onSnapshot: (snap) => {
        if (activeRepoRef.current === activeRepo) {
          setSnapshot(snap);
        }
      },
      onLog: (entry) => {
        setLogs((prev) => [...prev.slice(-79), entry]);
      },
      onState: (connected) => setLiveConnected(connected),
    });

    return () => unsub();
  }, [activeRepo, transport, loadSnapshot]);

  // Auto-select first changed file when snapshot loads and nothing is selected
  useEffect(() => {
    if (!snapshot || selectedDiff) return;
    const { unstaged, staged, untracked } = snapshot.status;
    if (unstaged.length > 0) setSelectedDiff({ mode: 'working', filePath: unstaged[0].path });
    else if (staged.length > 0) setSelectedDiff({ mode: 'staged', filePath: staged[0].path });
    else if (untracked.length > 0) setSelectedDiff({ mode: 'untracked', filePath: untracked[0].path });
  }, [snapshot, selectedDiff]);

  // Load file/branch diff when selection or snapshot ETag changes
  const fetchSelectedDiff = useCallback(
    async (target: SelectedDiffTarget | null, full = false) => {
      if (!activeRepo || !target) {
        setDiffResult(null);
        return;
      }
      setDiffLoading(true);
      try {
        const res = await transport.getDiff({
          repo: activeRepo,
          mode: target.mode,
          filePath: target.filePath,
          baseRef: target.mode === 'branch' ? snapshot?.defaultBranch : undefined,
          full,
        });
        setDiffResult(res);
      } catch (err) {
        notify((err as Error).message || '加载 Diff 失败', true);
      } finally {
        setDiffLoading(false);
      }
    },
    [activeRepo, snapshot?.defaultBranch, transport, notify]
  );

  useEffect(() => {
    if (tab === 'changes') {
      void fetchSelectedDiff(selectedDiff, false);
    }
  }, [selectedDiff, snapshot?.etag, tab, fetchSelectedDiff]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowPalette((v) => !v);
        return;
      }
      if (inInput) return;
      if (e.key === 'r' || e.key === 'R') {
        if (activeRepoRef.current) {
          void loadSnapshot(activeRepoRef.current, true);
          if (snapshot) void loadForge(snapshot.repoRoot, snapshot.status.head, true);
        }
      } else if (e.key === '`') {
        setShowConsole((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loadSnapshot, loadForge, snapshot]);

  const runMutation = useCallback(
    async (
      endpoint: string,
      actionName: string,
      payload: Record<string, unknown>,
      successMsg?: string,
      refreshForge = false
    ) => {
      if (!activeRepo) return null;
      setBusy(true);
      try {
        const res = await transport.mutate(endpoint, actionName, { repo: activeRepo, ...payload });
        if (res.snapshot) {
          setSnapshot(res.snapshot as RepoSnapshot);
        }
        if (refreshForge && snapshot) {
          const nextBranch = (res.snapshot as RepoSnapshot | undefined)?.status.head || snapshot.status.head;
          void loadForge(activeRepo, nextBranch, true);
        }
        if (successMsg) notify(successMsg);
        return res;
      } catch (err) {
        notify((err as Error).message || '操作失败', true);
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [activeRepo, transport, snapshot, loadForge, notify]
  );

  const handleAddRepo = async (explicitPath?: string) => {
    const p = explicitPath ?? window.prompt('输入本地 Git 仓库绝对路径：', manualRepoInput || '');
    if (!p || !p.trim()) return;
    setBusy(true);
    try {
      const res = await transport.addRepo(p.trim());
      setManualRepoInput('');
      setSettings(res.settings);
      const uris = await transport.getWorkspaceUris();
      const disc = await transport.discoverRepos(uris);
      setRepos(disc.repos);
      setActiveRepo(res.repoRoot);
      notify(`已载入仓库：${res.repoRoot}`);
    } catch (err) {
      notify((err as Error).message || '无效的 Git 仓库路径', true);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenFile = (relPath: string) => {
    if (!snapshot) return;
    const abs = `${snapshot.repoRoot.replace(/\/$/, '')}/${relPath}`;
    void transport.openFileInHost(abs);
  };

  const handleAttachHunk = async (file: DiffFile, hunk: DiffHunk) => {
    if (!snapshot) return;
    const abs = `${snapshot.repoRoot.replace(/\/$/, '')}/${file.path}`;
    const snippet = [hunk.header, ...hunk.lines.slice(0, 60).map((l) => l.raw)].join('\n');
    const ok = await transport.attachToChat({
      uri: `file://${abs}`,
      pageTitle: `${snapshot.repoName}/${file.path}`,
      comment: `请查看 ${file.path} 的这段改动 (${hunk.header})：`,
      selection: snippet,
    });
    if (ok) notify(`已将 ${file.path} 的 Diff Hunk 附到对话输入框`);
  };

  const handleSelectCommit = async (c: CommitGraphItem) => {
    setSelectedCommit(c);
    if (!activeRepo) return;
    setCommitDiffLoading(true);
    try {
      const res = await transport.getDiff({ repo: activeRepo, mode: 'commit', commitHash: c.hash });
      setCommitDiff(res);
    } catch (err) {
      notify((err as Error).message, true);
    } finally {
      setCommitDiffLoading(false);
    }
  };

  const handleCreateWorktree = async (payload: {
    branch: string;
    baseRef: string;
    existingBranch?: boolean;
    startAgentTask?: string;
  }) => {
    const res = await runMutation('/api/worktree/create', 'worktree_create', payload, `Worktree 已就绪：${payload.branch}`);
    const wtPath = String(res?.path || '');
    const launch = res?.launch as { openCommand?: string } | undefined;
    if (wtPath) {
      const uris = await transport.getWorkspaceUris();
      const disc = await transport.discoverRepos([...uris, wtPath]);
      setRepos(disc.repos);
      if (launch?.openCommand && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(launch.openCommand).catch(() => {});
        notify(`Worktree 已创建于 ${wtPath}，已在剪贴板复制打开命令（需在目标目录打开隔离会话）`);
      }
    }
  };

  return (
    <div class={`gc-shell ${surface === 'inline' ? 'inline-mode' : ''}`}>
      <TopBar
        repos={repos}
        activeRepo={activeRepo}
        snapshot={snapshot}
        liveConnected={liveConnected}
        busy={busy}
        showConsole={showConsole}
        onSelectRepo={setActiveRepo}
        onAddRepo={() => void handleAddRepo()}
        onTogglePin={async () => {
          if (!activeRepo) return;
          const res = await transport.togglePinRepo(activeRepo);
          setSettings(res.settings);
          setRepos((prev) =>
            prev.map((r) => (r.path === activeRepo ? { ...r, pinned: !r.pinned } : r))
          );
        }}
        onOpenPalette={() => setShowPalette(true)}
        onRefresh={() => {
          if (activeRepo) {
            void loadSnapshot(activeRepo, true);
            if (snapshot) void loadForge(snapshot.repoRoot, snapshot.status.head, true);
          }
        }}
        onFetch={() => void runMutation('/api/fetch', 'fetch', {}, 'Fetch 完成', true)}
        onPull={() => void runMutation('/api/pull', 'pull', { rebase: true }, 'Pull --rebase 完成', true)}
        onPush={() => void runMutation('/api/push', 'push', {}, 'Push 推送成功', true)}
        onToggleConsole={() => setShowConsole((v) => !v)}
        onOpenSettings={() => setShowSettings(true)}
      />

      {!snapshot ? (
        <div class="gc-empty" style={{ flex: 1, justifyContent: 'center' }}>
          <div style={{ fontSize: '15px', fontWeight: 700, color: 'var(--gc-fg)' }}>Git Cockpit 已就绪</div>
          <div>当前对话尚未关联本地 Git 仓库，你可以打开任意项目工作区，或直接输入仓库路径立即载入：</div>
          <div class="gc-ship-row" style={{ width: '100%', maxWidth: '420px' }}>
            <input
              class="gc-input"
              placeholder="/path/to/your/git-repo"
              value={manualRepoInput}
              onInput={(e) => setManualRepoInput((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAddRepo(manualRepoInput);
              }}
            />
            <button class="gc-btn primary" onClick={() => void handleAddRepo(manualRepoInput)}>
              打开仓库
            </button>
          </div>
        </div>
      ) : (
        <>
          <ConflictBanner
            snapshot={snapshot}
            busy={busy}
            canMessageAgent={transport.capabilities.canMessageAgent}
            canOpenFile={transport.capabilities.canOpenFile}
            onResolveSide={(filePath, side) =>
              void runMutation('/api/conflict/resolve', 'conflict_resolve', { filePath, side }, `已采用 ${side}: ${filePath}`)
            }
            onControlOperation={(action) =>
              void runMutation('/api/operation/control', 'operation_control', { action }, `操作已 ${action}`)
            }
            onOpenFile={handleOpenFile}
            onAskAiResolve={() => {
              const files = snapshot.status.conflicted.map((c) => `- ${c.path}`).join('\n');
              void transport.sendAgentMessage(
                `仓库 \`${snapshot.repoRoot}\` 当前处于 ${snapshot.operation.active || 'merge'} 冲突状态，请帮我检查并合理解决以下冲突文件：\n${files}`
              );
              notify('已发送冲突解决请求到当前对话');
            }}
          />

          <div class="gc-tabs" role="tablist">
            <button class={`gc-tab ${tab === 'changes' ? 'active' : ''}`} onClick={() => setTab('changes')}>
              改动 Changes
              {snapshot.status.counts.total > 0 && (
                <span class="gc-pill amber">{snapshot.status.counts.total}</span>
              )}
            </button>
            <button class={`gc-tab ${tab === 'branches' ? 'active' : ''}`} onClick={() => setTab('branches')}>
              分支 &amp; Worktree
              <span class="gc-pill">{snapshot.worktrees.length}</span>
            </button>
            <button class={`gc-tab ${tab === 'prs' ? 'active' : ''}`} onClick={() => setTab('prs')}>
              PR / CI
              {forge?.currentPr && (
                <span
                  class={`gc-pill ${
                    forge.currentPr.checks.state === 'pass'
                      ? 'green'
                      : forge.currentPr.checks.state === 'fail'
                        ? 'red'
                        : 'sky'
                  }`}
                >
                  #{forge.currentPr.number}
                </span>
              )}
              {!forge?.currentPr && (forge?.openPrs.length || 0) > 0 && (
                <span class="gc-pill">{forge!.openPrs.length}</span>
              )}
            </button>
            <button class={`gc-tab ${tab === 'graph' ? 'active' : ''}`} onClick={() => setTab('graph')}>
              图谱 &amp; 快照
              {snapshot.checkpoints.length + snapshot.stashes.length > 0 && (
                <span class="gc-pill violet">{snapshot.checkpoints.length + snapshot.stashes.length}</span>
              )}
            </button>
          </div>

          <div class="gc-body">
            {tab === 'changes' && (
              <>
                <ShipBar
                  snapshot={snapshot}
                  forge={forge}
                  settings={settings}
                  busy={busy}
                  canMessageAgent={transport.capabilities.canMessageAgent}
                  lastShip={lastShip}
                  onDraft={() => transport.getDraft(snapshot.repoRoot)}
                  onShip={async (payload) => {
                    const res = (await runMutation(
                      '/api/ship',
                      'ship',
                      payload,
                      payload.mode === 'commit_push_pr' ? 'Commit · Push · PR 完成！' : '提交/推送完成！',
                      true
                    )) as unknown as ShipResult | null;
                    if (res) {
                      setLastShip(res);
                      if (res.pr?.fallbackWebUrl && res.pr.url) {
                        void transport.openExternalUrl(res.pr.url);
                      }
                    }
                  }}
                  onUpdateSettings={async (patch) => {
                    const next = await transport.updateSettings(patch);
                    setSettings(next);
                  }}
                  onOpenExternalUrl={(url) => void transport.openExternalUrl(url)}
                  onAskAiReview={() => {
                    void transport.sendAgentMessage(
                      `请使用 git_cockpit_diff 审查仓库 \`${snapshot.repoRoot}\`（分支 \`${snapshot.status.head}\`）的当前未提交改动，指出潜在 Bug、边界条件或优化建议，并给出推荐的 Commit Message 与 PR 描述。`
                    );
                    notify('已发送 AI Review 请求到当前对话');
                  }}
                />
                <ChangesView
                  snapshot={snapshot}
                  selected={selectedDiff}
                  diff={diffResult}
                  diffLoading={diffLoading}
                  diffViewStyle={settings.diffMode}
                  busy={busy}
                  canOpenFile={transport.capabilities.canOpenFile}
                  canAttachContext={transport.capabilities.canAttachContext}
                  onSelect={setSelectedDiff}
                  onStage={(paths) => void runMutation('/api/stage', 'stage', { paths })}
                  onUnstage={(paths) => void runMutation('/api/unstage', 'unstage', { paths })}
                  onDiscard={(paths, includeUntracked) =>
                    void runMutation('/api/discard', 'discard', { paths, includeUntracked }, '已丢弃选中改动')
                  }
                  onHunkAction={(filePath, hunkIndex, action, expectedHunkId) =>
                    void runMutation('/api/hunk', 'hunk', {
                      filePath,
                      hunkIndex,
                      expectedHunkId,
                      action,
                      mode: selectedDiff?.mode === 'staged' ? 'staged' : 'working',
                    })
                  }
                  onToggleViewStyle={async (diffMode) => {
                    const next = await transport.updateSettings({ diffMode });
                    setSettings(next);
                  }}
                  onLoadFullDiff={() => void fetchSelectedDiff(selectedDiff, true)}
                  onOpenFile={handleOpenFile}
                  onAttachHunk={(f, h) => void handleAttachHunk(f, h)}
                  onSaveCheckpoint={() => {
                    const label = window.prompt('输入快照备注（可选）：', snapshot.status.head || 'wip');
                    if (label === null) return;
                    void runMutation('/api/checkpoint/create', 'checkpoint_create', { label }, '无损快照已保存');
                  }}
                />
              </>
            )}

            {tab === 'branches' && (
              <BranchesWorktreesView
                snapshot={snapshot}
                settings={settings}
                busy={busy}
                canStartConversation={transport.capabilities.canStartConversation}
                onSwitchBranch={async (branch, opts) => {
                  const res = await runMutation(
                    '/api/branch/switch',
                    'branch_switch',
                    { branch, ...opts },
                    opts.autoStash ? `已自动 Stash 并切换至 ${branch}` : `已切换至 ${branch}`,
                    true
                  );
                  if (res?.stashed) setSelectedDiff(null);
                }}
                onCreateBranch={async (name, startPoint) => {
                  await runMutation('/api/branch/create', 'branch_create', { name, startPoint, checkout: true }, `已创建并切换至 ${name}`, true);
                }}
                onDeleteBranch={async (name, force) => {
                  await runMutation('/api/branch/delete', 'branch_delete', { name, force }, `已删除分支 ${name}`);
                }}
                onMergeBranch={async (branch) => {
                  await runMutation('/api/branch/merge', 'branch_merge', { branch }, `已合并 ${branch}`);
                }}
                onRebaseBranch={async (onto) => {
                  await runMutation('/api/branch/rebase', 'branch_rebase', { onto }, `已 Rebase 到 ${onto}`);
                }}
                onCreateWorktree={handleCreateWorktree}
                onRemoveWorktree={async (wt, deleteBranch, force) => {
                  await runMutation(
                    '/api/worktree/remove',
                    'worktree_remove',
                    { worktreePath: wt.path, deleteBranch, force },
                    `已移除 Worktree: ${wt.name}`
                  );
                }}
                onPruneWorktrees={async () => {
                  await runMutation('/api/worktree/prune', 'worktree_prune', {}, '已清理失效 Worktree 引用');
                }}
                onFocusWorktree={(wtPath) => {
                  setActiveRepo(wtPath);
                  setTab('changes');
                  notify(`已切换面板聚焦到 Worktree`);
                }}
                onStartAgentInWorktree={(wt: WorktreeItem) => {
                  const cmd = `agy --add-dir '${wt.path.replace(/'/g, "'\\''")}'`;
                  if (navigator.clipboard?.writeText) {
                    void navigator.clipboard.writeText(cmd).catch(() => {});
                  }
                  notify(`已复制独立 Worktree 打开命令：${cmd}`);
                }}
              />
            )}

            {tab === 'prs' && (
              <PrView
                snapshot={snapshot}
                forge={forge}
                loading={forgeLoading}
                busy={busy}
                onRefreshForge={() => void loadForge(snapshot.repoRoot, snapshot.status.head, true)}
                onOpenExternalUrl={(url) => void transport.openExternalUrl(url)}
                onCheckoutPr={(number) =>
                  void runMutation('/api/pr/checkout', 'pr_checkout', { number }, `已检出 PR #${number}`, true)
                }
                onOpenPrInWorktree={(pr: PullRequestItem) =>
                  void handleCreateWorktree({
                    branch: `origin/${pr.headBranch}`,
                    baseRef: `origin/${pr.headBranch}`,
                    existingBranch: true,
                  })
                }
                onQuickCreatePr={() => setTab('changes')}
              />
            )}

            {tab === 'graph' && (
              <GraphView
                snapshot={snapshot}
                busy={busy}
                commitDiff={commitDiff}
                commitDiffLoading={commitDiffLoading}
                selectedCommit={selectedCommit}
                diffViewStyle={settings.diffMode}
                canOpenFile={transport.capabilities.canOpenFile}
                canAttachContext={transport.capabilities.canAttachContext}
                onSelectCommit={(c) => void handleSelectCommit(c)}
                onToggleViewStyle={async (diffMode) => {
                  const next = await transport.updateSettings({ diffMode });
                  setSettings(next);
                }}
                onCherryPick={(hash) => void runMutation('/api/commit/cherry-pick', 'cherry_pick', { hash }, `已 Cherry-pick ${hash.slice(0, 7)}`)}
                onRevert={(hash) => void runMutation('/api/commit/revert', 'revert', { hash }, `已 Revert ${hash.slice(0, 7)}`)}
                onCreateBranchFromCommit={(hash) => {
                  const name = window.prompt('从该提交新建分支名称：', `feat/from-${hash.slice(0, 7)}`);
                  if (!name?.trim()) return;
                  void runMutation('/api/branch/create', 'branch_create', { name: name.trim(), startPoint: hash, checkout: true }, `已创建并切换至 ${name.trim()}`);
                }}
                onUndoLastCommit={() => void runMutation('/api/commit/undo-soft', 'undo_soft', {}, '已软撤销最近一次提交')}
                onStashAction={(action, ref) =>
                  void runMutation('/api/stash', 'stash', { action, ref }, `Stash ${action} 完成`)
                }
                onCreateCheckpoint={() => {
                  const label = window.prompt('输入快照备注（可选）：', snapshot.status.head || 'wip');
                  if (label === null) return;
                  void runMutation('/api/checkpoint/create', 'checkpoint_create', { label }, '无损快照已保存');
                }}
                onRestoreCheckpoint={(id) =>
                  void runMutation('/api/checkpoint/restore', 'checkpoint_restore', { id }, `已恢复快照 ${id}`)
                }
                onDeleteCheckpoint={(id) =>
                  void runMutation('/api/checkpoint/delete', 'checkpoint_delete', { id }, `已删除快照 ${id}`)
                }
                onOpenFile={handleOpenFile}
              />
            )}
          </div>

          <ConsoleDrawer open={showConsole} logs={logs} onClose={() => setShowConsole(false)} />
        </>
      )}

      <CommandPalette
        open={showPalette}
        snapshot={snapshot}
        forge={forge}
        onClose={() => setShowPalette(false)}
        onSwitchBranch={(branch, isRemote) => {
          const isDirty = (snapshot?.status.counts.total || 0) > 0;
          void runMutation(
            '/api/branch/switch',
            'branch_switch',
            { branch, isRemote, autoStash: isDirty },
            isDirty ? `已自动 Stash 并切换至 ${branch}` : `已切换至 ${branch}`,
            true
          );
        }}
        onFocusWorktree={(wtPath) => {
          setActiveRepo(wtPath);
          setTab('changes');
        }}
        onCheckoutPr={(num) => void runMutation('/api/pr/checkout', 'pr_checkout', { number: num }, `已检出 PR #${num}`, true)}
        onFetch={() => void runMutation('/api/fetch', 'fetch', {}, 'Fetch 完成', true)}
        onPull={() => void runMutation('/api/pull', 'pull', { rebase: true }, 'Pull --rebase 完成', true)}
        onPush={() => void runMutation('/api/push', 'push', {}, 'Push 推送成功', true)}
        onCreateCheckpoint={() => void runMutation('/api/checkpoint/create', 'checkpoint_create', { label: 'quick' }, '无损快照已保存')}
        onSwitchTab={setTab}
      />

      <SettingsModal
        open={showSettings}
        settings={settings}
        onClose={() => setShowSettings(false)}
        onSave={async (patch) => {
          const next = await transport.updateSettings(patch);
          setSettings(next);
          notify('设置已保存');
        }}
      />

      {toast && <div class={`gc-toast ${toast.isError ? 'error' : ''}`}>{toast.text}</div>}
    </div>
  );
}
