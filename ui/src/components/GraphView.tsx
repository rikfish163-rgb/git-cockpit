import { useState } from 'preact/hooks';
import type { CommitGraphItem, DiffResult, RepoSnapshot } from '../types';
import { DiffViewer } from './DiffViewer';

const LANE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#f87171', '#f472b6', '#60a5fa', '#2dd4bf'];

interface GraphViewProps {
  snapshot: RepoSnapshot;
  busy: boolean;
  commitDiff: DiffResult | null;
  commitDiffLoading: boolean;
  selectedCommit: CommitGraphItem | null;
  diffViewStyle: 'unified' | 'split';
  canOpenFile: boolean;
  canAttachContext: boolean;
  onSelectCommit: (commit: CommitGraphItem) => void;
  onToggleViewStyle: (style: 'unified' | 'split') => void;
  onCherryPick: (hash: string) => void;
  onRevert: (hash: string) => void;
  onCreateBranchFromCommit: (hash: string) => void;
  onUndoLastCommit: () => void;
  onStashAction: (action: 'push' | 'pop' | 'apply' | 'drop', ref?: string) => void;
  onCreateCheckpoint: () => void;
  onRestoreCheckpoint: (id: string) => void;
  onDeleteCheckpoint: (id: string) => void;
  onOpenFile: (relPath: string) => void;
}

export function GraphView(props: GraphViewProps) {
  const { snapshot, busy, selectedCommit } = props;
  const [subTab, setSubTab] = useState<'graph' | 'checkpoints'>('graph');

  const formatTime = (ts: number) => {
    if (!ts) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return `${diffSec}s前`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h前`;
    return `${Math.floor(diffSec / 86400)}d前`;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div class="gc-diff-toolbar">
        <button class={`gc-btn sm ${subTab === 'graph' ? 'primary' : ''}`} onClick={() => setSubTab('graph')}>
          提交图谱 ({snapshot.commits.length})
        </button>
        <button class={`gc-btn sm ${subTab === 'checkpoints' ? 'primary' : ''}`} onClick={() => setSubTab('checkpoints')}>
          快照 &amp; Stash ({snapshot.checkpoints.length + snapshot.stashes.length})
        </button>
        <div class="gc-spacer" />
        {subTab === 'graph' && snapshot.commits.length > 1 && (
          <button
            class="gc-btn sm"
            disabled={busy}
            onClick={() => {
              if (window.confirm('执行 git reset --soft HEAD~1 撤销最近一次提交（改动将保留在暂存区）？')) {
                props.onUndoLastCommit();
              }
            }}
          >
            ↩ 软撤销上次提交
          </button>
        )}
        {subTab === 'checkpoints' && (
          <>
            <button class="gc-btn sm primary" disabled={busy || snapshot.status.unborn} onClick={props.onCreateCheckpoint}>
              📌 保存无损快照
            </button>
            <button
              class="gc-btn sm"
              disabled={busy || snapshot.status.counts.total === 0}
              onClick={() => props.onStashAction('push')}
            >
              📦 新建 Stash
            </button>
          </>
        )}
      </div>

      {subTab === 'checkpoints' ? (
        <div class="gc-scroll">
          <div class="gc-section">
            <div class="gc-section-title">
              <span>📌 轻量 Checkpoints ({snapshot.checkpoints.length})</span>
            </div>
            {snapshot.checkpoints.length === 0 ? (
              <div class="gc-empty" style={{ padding: '14px' }}>
                暂无快照。随时点击「保存无损快照」记录当前改动而不影响工作区或污染 Stash 列表。
              </div>
            ) : (
              snapshot.checkpoints.map((cp) => (
                <div key={cp.id} class="gc-card">
                  <div class="gc-card-row">
                    <span class="gc-mono" style={{ fontWeight: 600 }}>
                      {cp.id}
                    </span>
                    <span class="gc-pill">{cp.shortHash}</span>
                    <span class="gc-muted">{formatTime(cp.timestamp)}</span>
                    <div class="gc-spacer" />
                    <button class="gc-btn sm primary" disabled={busy} onClick={() => props.onRestoreCheckpoint(cp.id)}>
                      恢复改动
                    </button>
                    <button class="gc-btn sm danger" disabled={busy} onClick={() => props.onDeleteCheckpoint(cp.id)}>
                      删除
                    </button>
                  </div>
                  {cp.subject && <div class="gc-muted gc-truncate">{cp.subject}</div>}
                </div>
              ))
            )}
          </div>

          <div class="gc-section">
            <div class="gc-section-title">
              <span>📦 Git Stashes ({snapshot.stashes.length})</span>
            </div>
            {snapshot.stashes.length === 0 ? (
              <div class="gc-empty" style={{ padding: '14px' }}>
                暂无 Stash 记录。
              </div>
            ) : (
              snapshot.stashes.map((st) => (
                <div key={st.ref} class="gc-card">
                  <div class="gc-card-row">
                    <span class="gc-mono" style={{ fontWeight: 600 }}>
                      {st.ref}
                    </span>
                    {st.isAutoStash && <span class="gc-pill amber">Auto-Stash</span>}
                    <span class="gc-muted">{formatTime(st.timestamp)}</span>
                    <div class="gc-spacer" />
                    <button class="gc-btn sm primary" disabled={busy} onClick={() => props.onStashAction('pop', st.ref)}>
                      Pop
                    </button>
                    <button class="gc-btn sm" disabled={busy} onClick={() => props.onStashAction('apply', st.ref)}>
                      Apply
                    </button>
                    <button
                      class="gc-btn sm danger"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`确认删除 ${st.ref}？`)) props.onStashAction('drop', st.ref);
                      }}
                    >
                      Drop
                    </button>
                  </div>
                  <div class="gc-muted gc-truncate">{st.message}</div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div class="gc-changes-layout">
          <div class="gc-file-pane">
            {snapshot.commits.length === 0 ? (
              <div class="gc-empty">空仓库 — 尚未创建任何提交</div>
            ) : (
              snapshot.commits.map((c) => {
                const laneCount = Math.max(c.maxLane + 1, 1);
                const svgW = Math.min(laneCount * 14 + 10, 120);
                const cx = c.lane * 14 + 9;
                const nodeColor = LANE_COLORS[c.color % LANE_COLORS.length];

                return (
                  <div
                    key={c.hash}
                    class={`gc-graph-row ${selectedCommit?.hash === c.hash ? 'selected' : ''}`}
                    onClick={() => props.onSelectCommit(c)}
                  >
                    <svg width={svgW} height="30" style={{ flexShrink: 0, overflow: 'visible' }}>
                      {c.edges.map((e, i) => {
                        const x1 = e.fromLane * 14 + 9;
                        const x2 = e.toLane * 14 + 9;
                        const stroke = LANE_COLORS[e.color % LANE_COLORS.length];
                        if (e.kind === 'pass') {
                          return <line key={i} x1={x1} y1={0} x2={x1} y2={30} stroke={stroke} stroke-width="2" />;
                        }
                        if (e.kind === 'in') {
                          return (
                            <path
                              key={i}
                              d={`M ${x1} 0 C ${x1} 12, ${x2} 6, ${x2} 15`}
                              fill="none"
                              stroke={stroke}
                              stroke-width="2"
                            />
                          );
                        }
                        return (
                          <path
                            key={i}
                            d={x1 === x2 ? `M ${x1} 15 L ${x2} 30` : `M ${x1} 15 C ${x1} 24, ${x2} 18, ${x2} 30`}
                            fill="none"
                            stroke={stroke}
                            stroke-width="2"
                          />
                        );
                      })}
                      <circle cx={cx} cy={15} r={4} fill={nodeColor} stroke="var(--gc-bg)" stroke-width="1.5" />
                    </svg>

                    <span class="gc-mono gc-muted" style={{ fontSize: '11px', flexShrink: 0 }}>
                      {c.shortHash}
                    </span>
                    {c.refs.slice(0, 2).map((r) => (
                      <span
                        key={r.label}
                        class={`gc-pill ${r.kind === 'current' ? 'green' : r.kind === 'tag' ? 'amber' : 'sky'}`}
                      >
                        {r.label}
                      </span>
                    ))}
                    <span class="gc-truncate" style={{ flex: 1 }}>
                      {c.subject}
                    </span>
                    <span class="gc-muted" style={{ fontSize: '10.5px', flexShrink: 0 }}>
                      {formatTime(c.timestamp)}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div class="gc-diff-pane">
            {selectedCommit && (
              <div class="gc-diff-toolbar">
                <span class="gc-mono" style={{ fontWeight: 700 }}>
                  {selectedCommit.shortHash}
                </span>
                <span class="gc-truncate" style={{ flex: 1 }}>
                  {selectedCommit.subject}
                </span>
                <span class="gc-muted">{selectedCommit.author}</span>
                <button class="gc-btn sm" disabled={busy} onClick={() => props.onCreateBranchFromCommit(selectedCommit.hash)}>
                  + 建分支
                </button>
                <button class="gc-btn sm" disabled={busy} onClick={() => props.onCherryPick(selectedCommit.hash)}>
                  Cherry-pick
                </button>
                <button class="gc-btn sm" disabled={busy} onClick={() => props.onRevert(selectedCommit.hash)}>
                  Revert
                </button>
              </div>
            )}
            <DiffViewer
              diff={props.commitDiff}
              loading={props.commitDiffLoading}
              mode="commit"
              viewStyle={props.diffViewStyle}
              busy={busy}
              canOpenFile={props.canOpenFile}
              canAttachContext={false}
              onToggleViewStyle={props.onToggleViewStyle}
              onLoadFull={() => {}}
              onHunkAction={() => {}}
              onOpenFile={props.onOpenFile}
              onAttachHunk={() => {}}
            />
          </div>
        </div>
      )}
    </div>
  );
}
