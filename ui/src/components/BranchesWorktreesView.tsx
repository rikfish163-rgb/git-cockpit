import { useState } from 'preact/hooks';
import type { CockpitSettings, RepoSnapshot, WorktreeItem } from '../types';

interface BranchesWorktreesViewProps {
  snapshot: RepoSnapshot;
  settings: CockpitSettings;
  busy: boolean;
  canStartConversation: boolean;
  onSwitchBranch: (branch: string, opts: { isRemote?: boolean; autoStash?: boolean }) => Promise<void>;
  onCreateBranch: (name: string, startPoint: string) => Promise<void>;
  onDeleteBranch: (name: string, force: boolean) => Promise<void>;
  onMergeBranch: (branch: string) => Promise<void>;
  onRebaseBranch: (onto: string) => Promise<void>;
  onCreateWorktree: (payload: {
    branch: string;
    baseRef: string;
    existingBranch?: boolean;
    startAgentTask?: string;
  }) => Promise<void>;
  onRemoveWorktree: (wt: WorktreeItem, deleteBranch: boolean, force: boolean) => Promise<void>;
  onPruneWorktrees: () => Promise<void>;
  onFocusWorktree: (wtPath: string) => void;
  onStartAgentInWorktree: (wt: WorktreeItem) => void;
}

export function BranchesWorktreesView(props: BranchesWorktreesViewProps) {
  const { snapshot, busy } = props;
  const [filter, setFilter] = useState('');
  const [branchTab, setBranchTab] = useState<'local' | 'remote'>('local');
  const [showNewWt, setShowNewWt] = useState(false);
  const [wtBranch, setWtBranch] = useState('');
  const [wtBase, setWtBase] = useState(snapshot.defaultBranch || 'HEAD');
  const [wtPrompt, setWtPrompt] = useState('');

  const [showNewBranch, setShowNewBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [newBranchStart, setNewBranchStart] = useState('HEAD');

  // Smart dirty-tree switch prompt (T3Code + Orca signature flow)
  const [dirtySwitchTarget, setDirtySwitchTarget] = useState<{ branch: string; isRemote: boolean } | null>(null);

  const isDirty = snapshot.status.counts.total > 0;
  const q = filter.trim().toLowerCase();

  const localBranches = snapshot.branches.local.filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q)
  );
  const remoteBranches = snapshot.branches.remote.filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q)
  );

  const requestSwitch = (branch: string, isRemote: boolean) => {
    if (isDirty) {
      setDirtySwitchTarget({ branch, isRemote });
    } else {
      void props.onSwitchBranch(branch, { isRemote, autoStash: false });
    }
  };

  return (
    <div class="gc-scroll">
      {/* Dirty Switch Choice Modal Inline */}
      {dirtySwitchTarget && (
        <div class="gc-card" style={{ borderColor: 'var(--gc-amber)', marginBottom: '12px' }}>
          <div style={{ fontWeight: 600, color: 'var(--gc-amber)' }}>
            当前工作区有 {snapshot.status.counts.total} 处未提交改动 — 选择切到{' '}
            <span class="gc-mono">{dirtySwitchTarget.branch}</span> 的方式：
          </div>
          <div class="gc-card-row">
            <button
              class="gc-btn primary"
              disabled={busy}
              onClick={async () => {
                const t = dirtySwitchTarget;
                setDirtySwitchTarget(null);
                await props.onSwitchBranch(t.branch, { isRemote: t.isRemote, autoStash: true });
              }}
            >
              📦 Auto-Stash 并切换（零丢失）
            </button>
            <button
              class="gc-btn"
              disabled={busy}
              onClick={async () => {
                const t = dirtySwitchTarget;
                setDirtySwitchTarget(null);
                await props.onCreateWorktree({
                  branch: t.branch,
                  baseRef: t.branch,
                  existingBranch: true,
                });
              }}
            >
              🌳 在隔离 Worktree 中打开
            </button>
            <button
              class="gc-btn"
              disabled={busy}
              onClick={async () => {
                const t = dirtySwitchTarget;
                setDirtySwitchTarget(null);
                await props.onSwitchBranch(t.branch, { isRemote: t.isRemote, autoStash: false });
              }}
            >
              携带修改直接切
            </button>
            <button class="gc-btn ghost" onClick={() => setDirtySwitchTarget(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {/* Orca-Style Worktrees Section */}
      <div class="gc-section">
        <div class="gc-section-title">
          <span>🌳 Worktrees 并行工作树 ({snapshot.worktrees.length})</span>
          <div style={{ display: 'inline-flex', gap: '4px' }}>
            <button class="gc-btn sm primary" onClick={() => setShowNewWt((v) => !v)}>
              + 新建 Worktree
            </button>
            <button class="gc-btn sm" disabled={busy} onClick={() => void props.onPruneWorktrees()}>
              Prune
            </button>
          </div>
        </div>

        {showNewWt && (
          <div class="gc-card" style={{ borderColor: 'var(--gc-primary)' }}>
            <div style={{ fontWeight: 600 }}>创建隔离 Worktree（Orca 风格秒开并行开发）</div>
            <div class="gc-ship-row">
              <input
                class="gc-input"
                placeholder="新分支名，例如 feat/fast-pr"
                value={wtBranch}
                onInput={(e) => setWtBranch((e.target as HTMLInputElement).value)}
              />
              <input
                class="gc-input"
                style={{ maxWidth: '140px' }}
                placeholder="Base Ref"
                value={wtBase}
                onInput={(e) => setWtBase((e.target as HTMLInputElement).value)}
                title="起点 Ref（如 main / origin/main / HEAD）"
              />
            </div>
            {props.canStartConversation && (
              <input
                class="gc-input"
                placeholder="可选：创建后自动在 Antigravity 开启新会话执行的任务指令"
                value={wtPrompt}
                onInput={(e) => setWtPrompt((e.target as HTMLInputElement).value)}
              />
            )}
            <div class="gc-card-row">
              <span class="gc-muted">
                存放模式: <b>{props.settings.worktreeLocation}</b> · 自动同步: {props.settings.worktreeSharedAssets.join(', ') || '无'}
              </span>
              <div class="gc-spacer" />
              <button class="gc-btn sm ghost" onClick={() => setShowNewWt(false)}>
                取消
              </button>
              <button
                class="gc-btn sm primary"
                disabled={busy || !wtBranch.trim()}
                onClick={async () => {
                  await props.onCreateWorktree({
                    branch: wtBranch.trim(),
                    baseRef: wtBase.trim() || 'HEAD',
                    startAgentTask: wtPrompt.trim() || undefined,
                  });
                  setWtBranch('');
                  setWtPrompt('');
                  setShowNewWt(false);
                }}
              >
                {wtPrompt.trim() ? '🚀 创建并启动新会话' : '创建 Worktree'}
              </button>
            </div>
          </div>
        )}

        {snapshot.worktrees.map((wt) => (
          <div key={wt.path} class={`gc-card ${wt.isCurrent ? 'active-card' : ''}`}>
            <div class="gc-card-row">
              <span class="gc-mono" style={{ fontWeight: 700 }}>
                {wt.branch || (wt.detached ? `DETACHED @ ${wt.head.slice(0, 7)}` : '(bare)')}
              </span>
              {wt.isMain && <span class="gc-pill sky">主仓库</span>}
              {wt.isCurrent && <span class="gc-pill green">当前聚焦</span>}
              {wt.locked && <span class="gc-pill amber">已锁定</span>}
              {wt.prunable && <span class="gc-pill red">可清理</span>}
              <div class="gc-spacer" />
              {!wt.isCurrent && (
                <button class="gc-btn sm primary" onClick={() => props.onFocusWorktree(wt.path)}>
                  切换视图
                </button>
              )}
              {props.canStartConversation && !wt.bare && (
                <button class="gc-btn sm" onClick={() => props.onStartAgentInWorktree(wt)}>
                  ✨ 开新会话
                </button>
              )}
              {!wt.isMain && (
                <button
                  class="gc-btn sm danger"
                  disabled={busy}
                  onClick={() => {
                    const delBranch = window.confirm(`删除 Worktree:\n${wt.path}\n\n是否同时删除关联分支 "${wt.branch}"？`);
                    void props.onRemoveWorktree(wt, delBranch, false);
                  }}
                >
                  移除
                </button>
              )}
            </div>
            <div class="gc-muted gc-mono gc-truncate" title={wt.path}>
              {wt.path}
            </div>
          </div>
        ))}
      </div>

      {/* Branches Section */}
      <div class="gc-section">
        <div class="gc-section-title">
          <span>⎇ 分支管理 ({snapshot.branches.local.length} 本地 / {snapshot.branches.remote.length} 远端)</span>
          <button class="gc-btn sm" onClick={() => setShowNewBranch((v) => !v)}>
            + 新建分支
          </button>
        </div>

        {showNewBranch && (
          <div class="gc-card" style={{ borderColor: 'var(--gc-primary)' }}>
            <div class="gc-ship-row">
              <input
                class="gc-input"
                placeholder="新分支名称，如 feat/my-feature"
                value={newBranchName}
                onInput={(e) => setNewBranchName((e.target as HTMLInputElement).value)}
              />
              <input
                class="gc-input"
                style={{ maxWidth: '130px' }}
                placeholder="起点 (HEAD)"
                value={newBranchStart}
                onInput={(e) => setNewBranchStart((e.target as HTMLInputElement).value)}
              />
              <button
                class="gc-btn primary"
                disabled={busy || !newBranchName.trim()}
                onClick={async () => {
                  await props.onCreateBranch(newBranchName.trim(), newBranchStart.trim() || 'HEAD');
                  setNewBranchName('');
                  setShowNewBranch(false);
                }}
              >
                创建并切换
              </button>
            </div>
          </div>
        )}

        <div class="gc-ship-row" style={{ marginBottom: '8px' }}>
          <input
            class="gc-input"
            placeholder="模糊搜索分支名或最近提交信息…"
            value={filter}
            onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
          />
          <button class={`gc-btn sm ${branchTab === 'local' ? 'primary' : ''}`} onClick={() => setBranchTab('local')}>
            本地 ({localBranches.length})
          </button>
          <button class={`gc-btn sm ${branchTab === 'remote' ? 'primary' : ''}`} onClick={() => setBranchTab('remote')}>
            远端 ({remoteBranches.length})
          </button>
        </div>

        {branchTab === 'local' &&
          localBranches.map((b) => (
            <div key={b.name} class={`gc-card ${b.isCurrent ? 'active-card' : ''}`}>
              <div class="gc-card-row">
                <span class="gc-mono" style={{ fontWeight: 600 }}>
                  {b.isCurrent ? '● ' : ''}
                  {b.name}
                </span>
                <span class="gc-pill">{b.shortHash}</span>
                {b.ahead > 0 && <span class="gc-pill sky">↑{b.ahead}</span>}
                {b.behind > 0 && <span class="gc-pill amber">↓{b.behind}</span>}
                {b.gone && <span class="gc-pill red">远端已删</span>}
                {b.worktreePath && b.worktreePath !== snapshot.repoRoot && (
                  <span class="gc-pill violet">在 Worktree 中</span>
                )}
                <div class="gc-spacer" />
                {!b.isCurrent && (
                  <>
                    <button
                      class="gc-btn sm primary"
                      disabled={busy}
                      onClick={() => requestSwitch(b.name, false)}
                    >
                      切换
                    </button>
                    <button
                      class="gc-btn sm"
                      disabled={busy}
                      onClick={() => void props.onRebaseBranch(b.name)}
                      title={`将当前分支 Rebase 到 ${b.name}`}
                    >
                      Rebase
                    </button>
                    <button
                      class="gc-btn sm"
                      disabled={busy}
                      onClick={() => void props.onMergeBranch(b.name)}
                      title={`将 ${b.name} 合并到当前分支`}
                    >
                      Merge
                    </button>
                    <button
                      class="gc-btn sm danger"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`确定删除本地分支 "${b.name}"？`)) {
                          void props.onDeleteBranch(b.name, false);
                        }
                      }}
                    >
                      删
                    </button>
                  </>
                )}
              </div>
              <div class="gc-muted gc-truncate">
                {b.author} · {b.subject}
              </div>
            </div>
          ))}

        {branchTab === 'remote' &&
          remoteBranches.map((rb) => (
            <div key={rb.name} class="gc-card">
              <div class="gc-card-row">
                <span class="gc-mono" style={{ fontWeight: 600 }}>
                  {rb.name}
                </span>
                <span class="gc-pill">{rb.shortHash}</span>
                <div class="gc-spacer" />
                <button
                  class="gc-btn sm primary"
                  disabled={busy}
                  onClick={() => requestSwitch(rb.name, true)}
                >
                  检出本地
                </button>
                <button
                  class="gc-btn sm"
                  disabled={busy}
                  onClick={() =>
                    void props.onCreateWorktree({ branch: rb.name, baseRef: rb.name, existingBranch: true })
                  }
                >
                  开 Worktree
                </button>
              </div>
              <div class="gc-muted gc-truncate">
                {rb.author} · {rb.subject}
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}
