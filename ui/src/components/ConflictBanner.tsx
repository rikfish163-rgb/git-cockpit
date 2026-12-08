import type { RepoSnapshot } from '../types';

interface ConflictBannerProps {
  snapshot: RepoSnapshot;
  busy: boolean;
  canMessageAgent: boolean;
  canOpenFile: boolean;
  onResolveSide: (filePath: string, side: 'ours' | 'theirs') => void;
  onControlOperation: (action: 'continue' | 'skip' | 'abort') => void;
  onOpenFile: (relPath: string) => void;
  onAskAiResolve: () => void;
}

export function ConflictBanner(props: ConflictBannerProps) {
  const { snapshot, busy } = props;
  const activeOp = snapshot.operation.active;
  const conflicts = snapshot.status.conflicted;
  if (!activeOp && conflicts.length === 0) return null;

  return (
    <div class="gc-conflict-banner">
      <div class="gc-conflict-header">
        <span>⚠ {activeOp ? `${activeOp.toUpperCase()} 进行中` : '检测到合并冲突'}</span>
        {conflicts.length > 0 && <span class="gc-pill red">{conflicts.length} 个冲突文件</span>}
        <div class="gc-spacer" />
        {props.canMessageAgent && conflicts.length > 0 && (
          <button class="gc-btn sm primary" disabled={busy} onClick={props.onAskAiResolve}>
            ✨ 让 AI 解决冲突
          </button>
        )}
        {activeOp && (
          <>
            <button
              class="gc-btn sm"
              disabled={busy || conflicts.length > 0}
              onClick={() => props.onControlOperation('continue')}
              title={conflicts.length > 0 ? '请先解决全部冲突文件' : '继续操作'}
            >
              继续 ({activeOp})
            </button>
            {(snapshot.operation.isRebase || snapshot.operation.isCherryPick) && (
              <button class="gc-btn sm" disabled={busy} onClick={() => props.onControlOperation('skip')}>
                跳过
              </button>
            )}
            <button class="gc-btn sm danger" disabled={busy} onClick={() => props.onControlOperation('abort')}>
              中止
            </button>
          </>
        )}
      </div>

      {conflicts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          {conflicts.map((c) => (
            <div key={c.path} class="gc-card-row" style={{ fontSize: '11.5px' }}>
              <span class="gc-status-tag U">U</span>
              <span class="gc-mono gc-truncate" style={{ flex: 1 }}>
                {c.path}
              </span>
              {c.markerCount ? <span class="gc-pill red">{c.markerCount} 处标记</span> : null}
              {props.canOpenFile && (
                <button class="gc-btn sm" onClick={() => props.onOpenFile(c.path)}>
                  打开
                </button>
              )}
              <button class="gc-btn sm" disabled={busy} onClick={() => props.onResolveSide(c.path, 'ours')}>
                采用 Ours
              </button>
              <button class="gc-btn sm" disabled={busy} onClick={() => props.onResolveSide(c.path, 'theirs')}>
                采用 Theirs
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
