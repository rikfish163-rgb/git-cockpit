import type { CommandLogEntry } from '../types';

interface ConsoleDrawerProps {
  open: boolean;
  logs: CommandLogEntry[];
  onClose: () => void;
}

export function ConsoleDrawer({ open, logs, onClose }: ConsoleDrawerProps) {
  if (!open) return null;
  return (
    <div class="gc-console">
      <div class="gc-card-row" style={{ marginBottom: '4px' }}>
        <span style={{ fontWeight: 700 }}>命令与 Hook 实时日志 ({logs.length})</span>
        <div class="gc-spacer" />
        <button class="gc-btn sm ghost" onClick={onClose}>
          隐藏
        </button>
      </div>
      {logs.length === 0 ? (
        <div class="gc-muted">尚无写操作日志。</div>
      ) : (
        [...logs].reverse().map((l) => (
          <div key={l.id} class="gc-console-line">
            <span style={{ color: l.ok ? 'var(--gc-green)' : 'var(--gc-red)', flexShrink: 0 }}>
              {l.ok ? '✓' : '✕'}
            </span>
            <span class="gc-muted" style={{ flexShrink: 0 }}>
              {l.ms}ms
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div class="gc-truncate" style={{ fontWeight: 600 }}>
                $ {l.cmd}
              </div>
              {l.output && (
                <div class="gc-muted" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                  {l.output.slice(0, 400)}
                </div>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
