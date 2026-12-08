import type { RepoEntry, RepoSnapshot } from '../types';

interface TopBarProps {
  repos: RepoEntry[];
  activeRepo: string;
  snapshot: RepoSnapshot | null;
  liveConnected: boolean;
  busy: boolean;
  showConsole: boolean;
  onSelectRepo: (repo: string) => void;
  onAddRepo: () => void;
  onTogglePin: () => void;
  onOpenPalette: () => void;
  onRefresh: () => void;
  onFetch: () => void;
  onPull: () => void;
  onPush: () => void;
  onToggleConsole: () => void;
  onOpenSettings: () => void;
}

export function TopBar(props: TopBarProps) {
  const { snapshot, repos, activeRepo, liveConnected, busy } = props;
  const activeEntry = repos.find((r) => r.path === activeRepo);
  const status = snapshot?.status;
  const branchText = !status
    ? '—'
    : status.detached
      ? `HEAD @ ${status.oid.slice(0, 7)}`
      : status.head || '(initial)';

  return (
    <div class="gc-topbar">
      <select
        class="gc-repo-select"
        aria-label="Repository"
        value={activeRepo}
        onChange={(e) => props.onSelectRepo((e.target as HTMLSelectElement).value)}
        title={activeRepo || 'Select repository'}
      >
        {repos.length === 0 && <option value="">无仓库 — 点击 + 添加</option>}
        {repos.map((r) => (
          <option key={r.path} value={r.path}>
            {r.inWorkspace ? '● ' : r.pinned ? '★ ' : ''}
            {r.name}
            {r.isWorktree ? ' [wt]' : ''}
          </option>
        ))}
      </select>

      <button class="gc-btn sm ghost" title="添加本地 Git 仓库路径" onClick={props.onAddRepo}>
        +
      </button>

      {activeRepo && (
        <button
          class="gc-btn sm ghost"
          title={activeEntry?.pinned ? '取消置顶仓库' : '置顶当前仓库'}
          onClick={props.onTogglePin}
        >
          {activeEntry?.pinned ? '★' : '☆'}
        </button>
      )}

      {snapshot && (
        <button
          class={`gc-branch-pill ${status?.detached ? 'detached' : ''}`}
          onClick={props.onOpenPalette}
          title="点击或按 ⌘K / Ctrl+K 极速切换分支与执行操作"
        >
          <span>⎇</span>
          <span class="gc-truncate">{branchText}</span>
          {status && status.ahead > 0 && <span class="gc-pill sky">↑{status.ahead}</span>}
          {status && status.behind > 0 && <span class="gc-pill amber">↓{status.behind}</span>}
        </button>
      )}

      <div class="gc-spacer" />

      {snapshot && (
        <>
          <span
            class={`gc-live-dot ${liveConnected ? 'live' : ''}`}
            title={liveConnected ? 'SSE 实时文件监听已连接' : '按需刷新模式'}
          />
          <span class="gc-ms" title="最近一次本地并行快照耗时">
            {snapshot.snapshotMs}ms
          </span>
          <button class="gc-btn sm" disabled={busy} onClick={props.onFetch} title="git fetch --all --prune">
            Fetch
          </button>
          <button class="gc-btn sm" disabled={busy} onClick={props.onPull} title="git pull --rebase --autostash">
            ↓ Pull
          </button>
          <button
            class="gc-btn sm"
            disabled={busy || Boolean(status?.detached)}
            onClick={props.onPush}
            title="推送当前分支（自动设置 upstream）"
          >
            ↑ Push
          </button>
        </>
      )}

      <button class="gc-btn sm" onClick={props.onOpenPalette} title="命令面板 (⌘K / Ctrl+K)">
        ⌘K
      </button>
      <button class="gc-btn sm ghost" disabled={busy} onClick={props.onRefresh} title="立即刷新 (R)">
        ↻
      </button>
      <button
        class={`gc-btn sm ${props.showConsole ? 'primary' : 'ghost'}`}
        onClick={props.onToggleConsole}
        title="切换命令控制台 (`)"
      >
        &gt;_
      </button>
      <button class="gc-btn sm ghost" onClick={props.onOpenSettings} title="插件设置">
        ⚙
      </button>
    </div>
  );
}
