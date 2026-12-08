import type { DiffFile, DiffHunk, DiffResult, FileStatusItem, RepoSnapshot } from '../types';
import { DiffViewer } from './DiffViewer';

export interface SelectedDiffTarget {
  mode: 'working' | 'staged' | 'untracked' | 'branch';
  filePath: string;
}

interface ChangesViewProps {
  snapshot: RepoSnapshot;
  selected: SelectedDiffTarget | null;
  diff: DiffResult | null;
  diffLoading: boolean;
  diffViewStyle: 'unified' | 'split';
  busy: boolean;
  canOpenFile: boolean;
  canAttachContext: boolean;
  onSelect: (target: SelectedDiffTarget) => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  onDiscard: (paths: string[], includeUntracked?: boolean) => void;
  onHunkAction: (filePath: string, hunkIndex: number, action: 'stage' | 'unstage' | 'discard', expectedHunkId?: string) => void;
  onToggleViewStyle: (style: 'unified' | 'split') => void;
  onLoadFullDiff: () => void;
  onOpenFile: (relPath: string) => void;
  onAttachHunk: (file: DiffFile, hunk: DiffHunk) => void;
  onSaveCheckpoint: () => void;
}

export function ChangesView(props: ChangesViewProps) {
  const { snapshot, selected, busy } = props;
  const { staged, unstaged, untracked, conflicted } = snapshot.status;
  const totalChanges = snapshot.status.counts.total;

  const isSelected = (mode: SelectedDiffTarget['mode'], filePath: string) =>
    selected?.mode === mode && selected?.filePath === filePath;

  const renderGroup = (
    title: string,
    mode: 'staged' | 'working' | 'untracked',
    items: FileStatusItem[],
    groupActions: preact.JSX.Element
  ) => {
    if (items.length === 0) return null;
    return (
      <div style={{ marginBottom: '8px' }}>
        <div class="gc-group-hdr">
          <span>
            {title} ({items.length})
          </span>
          <div style={{ display: 'inline-flex', gap: '4px' }}>{groupActions}</div>
        </div>
        {items.map((item) => (
          <div
            key={`${mode}:${item.path}`}
            class={`gc-file-row ${isSelected(mode, item.path) ? 'selected' : ''}`}
            onClick={() => props.onSelect({ mode, filePath: item.path })}
          >
            <span class={`gc-status-tag ${item.status}`}>{item.status}</span>
            <span class="gc-file-path" title={item.path}>
              {item.origPath ? `${item.origPath} → ${item.path}` : item.path}
            </span>
            <div class="gc-file-actions" onClick={(e) => e.stopPropagation()}>
              {mode === 'staged' ? (
                <button class="gc-btn sm ghost" disabled={busy} onClick={() => props.onUnstage([item.path])} title="取消暂存">
                  −
                </button>
              ) : (
                <>
                  <button class="gc-btn sm ghost" disabled={busy} onClick={() => props.onStage([item.path])} title="暂存此文件">
                    +
                  </button>
                  <button
                    class="gc-btn sm ghost"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`确认丢弃 ${item.path} 的未提交改动？此操作不可撤销。`)) {
                        props.onDiscard([item.path], mode === 'untracked');
                      }
                    }}
                    title="丢弃改动"
                  >
                    ✕
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div class="gc-changes-layout">
      <div class="gc-file-pane">
        <div class="gc-card-row" style={{ marginBottom: '6px', padding: '0 4px' }}>
          <button
            class={`gc-btn sm ${selected?.mode === 'branch' ? 'primary' : ''}`}
            onClick={() => props.onSelect({ mode: 'branch', filePath: '' })}
            title={`查看当前分支相对于 ${snapshot.defaultBranch} 的全部 Diff`}
          >
            ⇄ 对比 {snapshot.defaultBranch}
          </button>
          <button
            class="gc-btn sm"
            disabled={busy || snapshot.status.unborn}
            onClick={props.onSaveCheckpoint}
            title="无损保存当前工作区 Checkpoint 快照（不改动文件）"
          >
            📌 快照
          </button>
          <div class="gc-spacer" />
          {totalChanges > 0 && (
            <button class="gc-btn sm" disabled={busy} onClick={() => props.onStage([])}>
              + 全部暂存
            </button>
          )}
        </div>

        {totalChanges === 0 && conflicted.length === 0 ? (
          <div class="gc-empty" style={{ padding: '18px 8px' }}>
            <div>✨ 工作区非常干净</div>
            <div class="gc-muted">点击上方「对比 {snapshot.defaultBranch}」可预览当前分支相对主分支的完整 Diff。</div>
          </div>
        ) : (
          <>
            {renderGroup(
              '已暂存 Staged',
              'staged',
              staged,
              <button class="gc-btn sm ghost" disabled={busy} onClick={() => props.onUnstage([])}>
                全部取消
              </button>
            )}
            {renderGroup(
              '未暂存 Changes',
              'working',
              unstaged,
              <>
                <button
                  class="gc-btn sm ghost"
                  disabled={busy}
                  onClick={() => props.onStage(unstaged.map((i) => i.path))}
                >
                  全部暂存
                </button>
                <button
                  class="gc-btn sm ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('确认丢弃全部已跟踪文件的未暂存修改？')) {
                      props.onDiscard(unstaged.map((i) => i.path), false);
                    }
                  }}
                >
                  全部丢弃
                </button>
              </>
            )}
            {renderGroup(
              '未跟踪 Untracked',
              'untracked',
              untracked,
              <button
                class="gc-btn sm ghost"
                disabled={busy}
                onClick={() => props.onStage(untracked.map((i) => i.path))}
              >
                全部添加
              </button>
            )}
          </>
        )}
      </div>

      <DiffViewer
        diff={props.diff}
        loading={props.diffLoading}
        mode={selected?.mode || 'working'}
        viewStyle={props.diffViewStyle}
        busy={busy}
        canOpenFile={props.canOpenFile}
        canAttachContext={props.canAttachContext}
        onToggleViewStyle={props.onToggleViewStyle}
        onLoadFull={props.onLoadFullDiff}
        onHunkAction={props.onHunkAction}
        onOpenFile={props.onOpenFile}
        onAttachHunk={props.onAttachHunk}
      />
    </div>
  );
}
