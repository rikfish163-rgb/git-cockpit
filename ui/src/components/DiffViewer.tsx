import { useState } from 'preact/hooks';
import type { DiffFile, DiffHunk, DiffResult } from '../types';

interface DiffViewerProps {
  diff: DiffResult | null;
  loading: boolean;
  mode: 'working' | 'staged' | 'untracked' | 'commit' | 'branch';
  viewStyle: 'unified' | 'split';
  busy: boolean;
  canOpenFile: boolean;
  canAttachContext: boolean;
  onToggleViewStyle: (style: 'unified' | 'split') => void;
  onLoadFull: () => void;
  onHunkAction: (filePath: string, hunkIndex: number, action: 'stage' | 'unstage' | 'discard', expectedHunkId?: string) => void;
  onOpenFile: (relPath: string) => void;
  onAttachHunk: (file: DiffFile, hunk: DiffHunk) => void;
}

export function DiffViewer(props: DiffViewerProps) {
  const { diff, loading, mode, viewStyle, busy } = props;
  const [expandedCollapsed, setExpandedCollapsed] = useState<Record<string, boolean>>({});

  if (loading) {
    return <div class="gc-empty">正在加载 Diff…</div>;
  }
  if (!diff || diff.files.length === 0) {
    return (
      <div class="gc-empty">
        <div>选择左侧文件查看行级 Diff，或点击顶部「对比 Base 分支」查看完整分支改动。</div>
      </div>
    );
  }

  const canHunkMutate = mode === 'working' || mode === 'staged';

  return (
    <div class="gc-diff-pane">
      <div class="gc-diff-toolbar">
        <span class="gc-pill green">+{diff.totalAdditions}</span>
        <span class="gc-pill red">-{diff.totalDeletions}</span>
        <span class="gc-muted">
          {diff.files.length} 个文件{diff.fromCache ? ' · 缓存命中' : ''}
        </span>
        {diff.truncated && (
          <button class="gc-btn sm" onClick={props.onLoadFull}>
            Diff 已截断 — 加载全部
          </button>
        )}
        <div class="gc-spacer" />
        <button
          class={`gc-btn sm ${viewStyle === 'unified' ? 'primary' : ''}`}
          onClick={() => props.onToggleViewStyle('unified')}
        >
          Unified
        </button>
        <button
          class={`gc-btn sm ${viewStyle === 'split' ? 'primary' : ''}`}
          onClick={() => props.onToggleViewStyle('split')}
        >
          Split
        </button>
      </div>

      <div class="gc-diff-scroll">
        {diff.files.map((file) => {
          const isCollapsed = file.collapsedByDefault && !expandedCollapsed[file.path];
          return (
            <div key={file.path} style={{ marginBottom: '10px' }}>
              <div
                class="gc-diff-toolbar"
                style={{ background: 'var(--gc-bg-3)', position: 'sticky', top: 0, zIndex: 2 }}
              >
                <span class={`gc-status-tag ${file.status}`}>{file.status}</span>
                <span class="gc-mono gc-truncate" style={{ fontWeight: 600, flex: 1 }}>
                  {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
                </span>
                <span class="gc-pill green">+{file.additions}</span>
                <span class="gc-pill red">-{file.deletions}</span>
                {props.canOpenFile && (
                  <button class="gc-btn sm" onClick={() => props.onOpenFile(file.path)}>
                    原生打开
                  </button>
                )}
                {file.collapsedByDefault && (
                  <button
                    class="gc-btn sm"
                    onClick={() =>
                      setExpandedCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))
                    }
                  >
                    {isCollapsed ? '展开锁/大文件' : '折叠'}
                  </button>
                )}
              </div>

              {file.binary ? (
                <div class="gc-empty" style={{ padding: '14px' }}>
                  二进制文件（{(file.rawBytes / 1024).toFixed(1)} KB），已跳过文本 Diff 预览
                </div>
              ) : isCollapsed ? (
                <div class="gc-empty" style={{ padding: '12px' }}>
                  自动生成或锁文件已默认折叠以保持 60fps 流畅体验
                </div>
              ) : (
                file.hunks.map((hunk) => (
                  <div key={`${file.path}#${hunk.index}`} class="gc-hunk">
                    <div class="gc-hunk-hdr">
                      <span class="gc-truncate">{hunk.header}</span>
                      <div style={{ display: 'inline-flex', gap: '4px', flexShrink: 0 }}>
                        {props.canAttachContext && (
                          <button
                            class="gc-btn sm"
                            onClick={() => props.onAttachHunk(file, hunk)}
                            title="将该 Hunk 附到 Antigravity 对话输入框"
                          >
                            💬 附到对话
                          </button>
                        )}
                        {canHunkMutate && mode === 'working' && (
                          <>
                            <button
                              class="gc-btn sm"
                              disabled={busy}
                              onClick={() => props.onHunkAction(file.path, hunk.index, 'stage', hunk.hunkId)}
                            >
                              + Stage Hunk
                            </button>
                            <button
                              class="gc-btn sm danger"
                              disabled={busy}
                              onClick={() => props.onHunkAction(file.path, hunk.index, 'discard', hunk.hunkId)}
                            >
                              丢弃
                            </button>
                          </>
                        )}
                        {canHunkMutate && mode === 'staged' && (
                          <button
                            class="gc-btn sm"
                            disabled={busy}
                            onClick={() => props.onHunkAction(file.path, hunk.index, 'unstage', hunk.hunkId)}
                          >
                            − Unstage Hunk
                          </button>
                        )}
                      </div>
                    </div>

                    {viewStyle === 'unified' ? (
                      <table class="gc-diff-table">
                        <tbody>
                          {hunk.lines.map((line, idx) => (
                            <tr key={idx} class={`gc-diff-line ${line.type}`}>
                              <td class="gc-diff-num">{line.oldNum ?? ''}</td>
                              <td class="gc-diff-num">{line.newNum ?? ''}</td>
                              <td class="gc-diff-sign">
                                {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
                              </td>
                              <td>{line.text}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <SplitHunkTable hunk={hunk} />
                    )}
                  </div>
                ))
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SplitHunkTable({ hunk }: { hunk: DiffHunk }) {
  const rows: Array<{
    left: { num: number | null; text: string; kind: string } | null;
    right: { num: number | null; text: string; kind: string } | null;
  }> = [];

  const dels: Array<{ num: number | null; text: string }> = [];
  const adds: Array<{ num: number | null; text: string }> = [];

  const flushPairs = () => {
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i++) {
      rows.push({
        left: dels[i] ? { ...dels[i], kind: 'del' } : null,
        right: adds[i] ? { ...adds[i], kind: 'add' } : null,
      });
    }
    dels.length = 0;
    adds.length = 0;
  };

  for (const l of hunk.lines) {
    if (l.type === 'del') {
      dels.push({ num: l.oldNum, text: l.text });
    } else if (l.type === 'add') {
      adds.push({ num: l.newNum, text: l.text });
    } else {
      flushPairs();
      rows.push({
        left: { num: l.oldNum, text: l.text, kind: l.type },
        right: { num: l.newNum, text: l.text, kind: l.type },
      });
    }
  }
  flushPairs();

  return (
    <table class="gc-diff-table">
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} class="gc-diff-line">
            <td class="gc-diff-num">{r.left?.num ?? ''}</td>
            <td
              style={{
                width: '44%',
                background: r.left?.kind === 'del' ? 'var(--gc-red-soft)' : undefined,
                borderRight: '1px solid var(--gc-border)',
              }}
            >
              {r.left?.text ?? ''}
            </td>
            <td class="gc-diff-num">{r.right?.num ?? ''}</td>
            <td
              style={{
                width: '44%',
                background: r.right?.kind === 'add' ? 'var(--gc-green-soft)' : undefined,
              }}
            >
              {r.right?.text ?? ''}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
