import { useEffect, useRef, useState } from 'preact/hooks';
import type { ForgeOverview, RepoSnapshot } from '../types';

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  detail?: string;
  badge?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  snapshot: RepoSnapshot | null;
  forge: ForgeOverview | null;
  onClose: () => void;
  onSwitchBranch: (branch: string, isRemote: boolean) => void;
  onFocusWorktree: (path: string) => void;
  onCheckoutPr: (num: number) => void;
  onFetch: () => void;
  onPull: () => void;
  onPush: () => void;
  onCreateCheckpoint: () => void;
  onSwitchTab: (tab: 'changes' | 'branches' | 'prs' | 'graph') => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (props.open) {
      setQuery('');
      setCursor(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [props.open]);

  if (!props.open) return null;

  const actions: PaletteAction[] = [];
  const snap = props.snapshot;

  if (snap) {
    actions.push(
      { id: 'act:fetch', group: '动作', label: 'Fetch All & Prune', detail: 'git fetch --all --prune', run: props.onFetch },
      { id: 'act:pull', group: '动作', label: 'Pull --rebase --autostash', detail: '同步上游最新提交', run: props.onPull },
      { id: 'act:push', group: '动作', label: 'Push 当前分支', detail: `推送 ${snap.status.head}`, run: props.onPush },
      { id: 'act:cp', group: '动作', label: '保存无损 Checkpoint 快照', detail: '记录当前改动且不改变工作区', run: props.onCreateCheckpoint },
      { id: 'tab:changes', group: '视图', label: '切换到 Changes & Diff', run: () => props.onSwitchTab('changes') },
      { id: 'tab:branches', group: '视图', label: '切换到 Branches & Worktrees', run: () => props.onSwitchTab('branches') },
      { id: 'tab:prs', group: '视图', label: '切换到 Pull Requests', run: () => props.onSwitchTab('prs') },
      { id: 'tab:graph', group: '视图', label: '切换到 Commit Graph & Snapshots', run: () => props.onSwitchTab('graph') }
    );

    for (const wt of snap.worktrees) {
      if (wt.isCurrent) continue;
      actions.push({
        id: `wt:${wt.path}`,
        group: 'Worktree',
        label: wt.branch || wt.name,
        detail: wt.path,
        badge: 'Worktree',
        run: () => props.onFocusWorktree(wt.path),
      });
    }

    for (const b of snap.branches.local) {
      if (b.isCurrent) continue;
      actions.push({
        id: `lb:${b.name}`,
        group: '本地分支',
        label: b.name,
        detail: b.subject,
        badge: b.shortHash,
        run: () => props.onSwitchBranch(b.name, false),
      });
    }

    for (const rb of snap.branches.remote) {
      actions.push({
        id: `rb:${rb.name}`,
        group: '远端分支',
        label: rb.name,
        detail: rb.subject,
        badge: rb.remote,
        run: () => props.onSwitchBranch(rb.name, true),
      });
    }
  }

  for (const pr of props.forge?.openPrs || []) {
    actions.push({
      id: `pr:${pr.number}`,
      group: 'Pull Request',
      label: `#${pr.number} ${pr.title}`,
      detail: `${pr.headBranch} → ${pr.baseBranch}`,
      badge: pr.checks.state === 'pass' ? 'CI ✓' : pr.checks.state === 'fail' ? 'CI ✕' : 'PR',
      run: () => props.onCheckoutPr(pr.number),
    });
  }

  const q = query.trim().toLowerCase();
  const filtered = q
    ? actions.filter(
        (a) =>
          a.label.toLowerCase().includes(q) ||
          (a.detail || '').toLowerCase().includes(q) ||
          a.group.toLowerCase().includes(q)
      )
    : actions;

  const clampedCursor = Math.min(cursor, Math.max(0, filtered.length - 1));

  const runSelected = (item?: PaletteAction) => {
    const target = item || filtered[clampedCursor];
    if (!target) return;
    props.onClose();
    target.run();
  };

  return (
    <div class="gc-backdrop" onClick={props.onClose}>
      <div class="gc-modal" onClick={(e) => e.stopPropagation()}>
        <div class="gc-modal-hdr">
          <input
            ref={inputRef}
            class="gc-input"
            style={{ border: 'none', padding: '2px 0' }}
            placeholder="输入关键字搜索分支、Worktree、PR 或 Git 动作… (Enter 执行, Esc 关闭)"
            value={query}
            onInput={(e) => {
              setQuery((e.target as HTMLInputElement).value);
              setCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') props.onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCursor((c) => Math.min(filtered.length - 1, c + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCursor((c) => Math.max(0, c - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runSelected();
              }
            }}
          />
        </div>
        <div class="gc-modal-body" style={{ padding: '6px', gap: '2px', maxHeight: '380px' }}>
          {filtered.length === 0 ? (
            <div class="gc-empty" style={{ padding: '18px' }}>
              没有匹配项
            </div>
          ) : (
            filtered.slice(0, 40).map((item, idx) => (
              <div
                key={item.id}
                class={`gc-palette-item ${idx === clampedCursor ? 'selected' : ''}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => runSelected(item)}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span class="gc-pill">{item.group}</span>
                    <span class="gc-mono gc-truncate" style={{ fontWeight: 600 }}>
                      {item.label}
                    </span>
                  </div>
                  {item.detail && <div class="gc-muted gc-truncate">{item.detail}</div>}
                </div>
                {item.badge && <span class="gc-pill sky">{item.badge}</span>}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
