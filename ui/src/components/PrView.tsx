import { useState } from 'preact/hooks';
import type { ForgeOverview, PullRequestItem, RepoSnapshot } from '../types';

interface PrViewProps {
  snapshot: RepoSnapshot;
  forge: ForgeOverview | null;
  loading: boolean;
  busy: boolean;
  onRefreshForge: () => void;
  onOpenExternalUrl: (url: string) => void;
  onCheckoutPr: (prNumber: number) => void;
  onOpenPrInWorktree: (pr: PullRequestItem) => void;
  onQuickCreatePr: () => void;
}

export function PrView(props: PrViewProps) {
  const { snapshot, forge, loading, busy } = props;
  const [search, setSearch] = useState('');

  const ciBadge = (pr: PullRequestItem) => {
    if (pr.checks.state === 'pass') return <span class="gc-pill green">✓ CI {pr.checks.pass}/{pr.checks.total}</span>;
    if (pr.checks.state === 'fail') return <span class="gc-pill red">✕ CI {pr.checks.fail} 失败</span>;
    if (pr.checks.state === 'pending') return <span class="gc-pill amber">◌ CI 运行中</span>;
    return null;
  };

  const q = search.trim().toLowerCase();
  const list = (forge?.openPrs || []).filter(
    (p) =>
      !q ||
      String(p.number).includes(q) ||
      p.title.toLowerCase().includes(q) ||
      p.headBranch.toLowerCase().includes(q) ||
      p.author.toLowerCase().includes(q)
  );

  return (
    <div class="gc-scroll">
      <div class="gc-card-row" style={{ marginBottom: '10px' }}>
        <span class="gc-pill violet">
          {forge?.remote ? `${forge.remote.type.toUpperCase()} · ${forge.remote.fullSlug}` : '本地仓库'}
        </span>
        {forge?.cli.gh && <span class="gc-pill green">gh 已就绪</span>}
        {forge?.cli.glab && <span class="gc-pill green">glab 已就绪</span>}
        <div class="gc-spacer" />
        <button class="gc-btn sm" disabled={loading} onClick={props.onRefreshForge}>
          {loading ? '同步中…' : '↻ 刷新 PR/CI'}
        </button>
      </div>

      {forge?.error && (
        <div class="gc-card" style={{ borderColor: 'var(--gc-amber)' }}>
          <div class="gc-muted">Forge CLI 提示：{forge.error}</div>
        </div>
      )}

      {/* Current Branch PR Spotlight */}
      <div class="gc-section">
        <div class="gc-section-title">
          <span>当前分支 PR 状态 ({snapshot.status.head || 'detached'})</span>
        </div>
        {forge?.currentPr ? (
          <div class="gc-card active-card">
            <div class="gc-card-row">
              <span class="gc-pill sky">#{forge.currentPr.number}</span>
              <span style={{ fontWeight: 700, flex: 1 }}>{forge.currentPr.title}</span>
              {forge.currentPr.isDraft && <span class="gc-pill">Draft</span>}
              {ciBadge(forge.currentPr)}
              {forge.currentPr.reviewDecision && (
                <span class={`gc-pill ${forge.currentPr.reviewDecision === 'APPROVED' ? 'green' : 'amber'}`}>
                  {forge.currentPr.reviewDecision}
                </span>
              )}
            </div>
            <div class="gc-card-row gc-muted">
              <span class="gc-mono">
                {forge.currentPr.headBranch} → {forge.currentPr.baseBranch}
              </span>
              <span>+{forge.currentPr.additions} / -{forge.currentPr.deletions}</span>
              <div class="gc-spacer" />
              <button class="gc-btn sm primary" onClick={() => props.onOpenExternalUrl(forge.currentPr!.url)}>
                ↗ 在浏览器打开
              </button>
            </div>
          </div>
        ) : (
          <div class="gc-card">
            <div class="gc-card-row">
              <span class="gc-muted">
                {forge?.providerNote || '当前分支尚未关联打开的 PR / MR。'}
              </span>
              <div class="gc-spacer" />
              {forge?.remote && (
                <button class="gc-btn sm primary" disabled={busy} onClick={props.onQuickCreatePr}>
                  🚀 立即创建 PR
                </button>
              )}
              {forge?.createPrUrl && (
                <button class="gc-btn sm" onClick={() => props.onOpenExternalUrl(forge.createPrUrl)}>
                  ↗ 打开 Compare 页面
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Open PRs List */}
      <div class="gc-section">
        <div class="gc-section-title">
          <span>仓库 Open PR / MR ({list.length})</span>
        </div>
        <input
          class="gc-input"
          style={{ marginBottom: '8px' }}
          placeholder="搜索 PR 编号、标题、分支或作者…"
          value={search}
          onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
        />
        {list.length === 0 ? (
          <div class="gc-empty" style={{ padding: '16px' }}>
            {loading ? '正在拉取远端 PR 列表…' : '暂无开放的 Pull Request'}
          </div>
        ) : (
          list.map((pr) => (
            <div key={pr.number} class="gc-card">
              <div class="gc-card-row">
                <span class="gc-pill sky">#{pr.number}</span>
                <span style={{ fontWeight: 600, flex: 1 }}>{pr.title}</span>
                {pr.isDraft && <span class="gc-pill">Draft</span>}
                {ciBadge(pr)}
              </div>
              <div class="gc-card-row gc-muted">
                <span>@{pr.author}</span>
                <span class="gc-mono">
                  {pr.headBranch} → {pr.baseBranch}
                </span>
                <div class="gc-spacer" />
                <button class="gc-btn sm" disabled={busy} onClick={() => props.onCheckoutPr(pr.number)}>
                  本地检出
                </button>
                <button class="gc-btn sm" disabled={busy} onClick={() => props.onOpenPrInWorktree(pr)}>
                  Worktree 审阅
                </button>
                <button class="gc-btn sm" onClick={() => props.onOpenExternalUrl(pr.url)}>
                  ↗
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
