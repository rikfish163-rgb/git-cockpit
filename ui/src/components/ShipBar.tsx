import { useState } from 'preact/hooks';
import type { CockpitSettings, ForgeOverview, RepoSnapshot, ShipResult } from '../types';

interface ShipBarProps {
  snapshot: RepoSnapshot;
  forge: ForgeOverview | null;
  settings: CockpitSettings;
  busy: boolean;
  canMessageAgent: boolean;
  lastShip: ShipResult | null;
  onDraft: () => Promise<{ title: string; body: string; prTitle: string; prBody: string }>;
  onShip: (payload: {
    mode: 'commit' | 'commit_push' | 'commit_push_pr';
    commitTitle: string;
    commitBody: string;
    prTitle: string;
    prBody: string;
    baseBranch: string;
    newBranchName: string;
    draftPr: boolean;
    autoStageAll: boolean;
    stripCoAuthor: boolean;
  }) => Promise<void>;
  onUpdateSettings: (patch: Partial<CockpitSettings>) => void;
  onOpenExternalUrl: (url: string) => void;
  onAskAiReview: () => void;
}

export function ShipBar(props: ShipBarProps) {
  const { snapshot, forge, settings, busy, lastShip } = props;
  const [mode, setMode] = useState<'commit' | 'commit_push' | 'commit_push_pr'>(settings.shipDefaultMode || 'commit_push_pr');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [drafting, setDrafting] = useState(false);

  const head = snapshot.status.head;
  const isProtected = settings.protectedBranches.includes(head);
  const effectiveBase = baseBranch || forge?.defaultBranch || snapshot.defaultBranch || 'main';
  const hasChanges = snapshot.status.counts.total > 0;
  const canShip = !busy && snapshot.status.conflicted.length === 0 && (hasChanges || mode !== 'commit');

  const handleAutoDraft = async () => {
    setDrafting(true);
    try {
      const d = await props.onDraft();
      setTitle(d.title || '');
      if (d.prBody && mode === 'commit_push_pr') setBody(d.prBody);
      else if (d.body) setBody(d.body);
    } finally {
      setDrafting(false);
    }
  };

  const handleSubmit = async (overrideMode?: 'commit' | 'commit_push' | 'commit_push_pr') => {
    const runMode = overrideMode || mode;
    await props.onShip({
      mode: runMode,
      commitTitle: title.trim(),
      commitBody: body.trim(),
      prTitle: title.trim(),
      prBody: body.trim(),
      baseBranch: effectiveBase,
      newBranchName: newBranchName.trim(),
      draftPr: settings.shipDraftPr,
      autoStageAll: settings.shipAutoStageAll,
      stripCoAuthor: settings.shipStripCoAuthor,
    });
    setTitle('');
    setBody('');
    setNewBranchName('');
  };

  const modeLabel =
    mode === 'commit'
      ? '一键 Commit'
      : mode === 'commit_push'
        ? 'Commit & Push'
        : '一键 Commit · Push · PR';

  return (
    <div class="gc-shipbar">
      <div class="gc-ship-row">
        <input
          class="gc-input"
          placeholder={hasChanges ? '提交信息 / PR 标题（留空将自动从 Diff 毫秒级生成）' : '工作区干净 — 可直接推送当前分支或创建 PR'}
          value={title}
          onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit(e.shiftKey ? 'commit_push' : mode);
            }
          }}
        />
        <button
          class="gc-btn"
          disabled={busy || drafting || !hasChanges}
          onClick={() => void handleAutoDraft()}
          title="亚 5ms 本地风格自适应生成 Commit/PR 文案"
        >
          {drafting ? '…' : '⚡ 生成'}
        </button>
        <button
          class="gc-btn ghost"
          onClick={() => setExpanded((v) => !v)}
          title="展开详细描述、目标分支与 PR 选项"
        >
          {expanded ? '▴' : '▾'}
        </button>
      </div>

      {isProtected && mode === 'commit_push_pr' && (
        <div class="gc-ship-row" style={{ fontSize: '11.5px', color: 'var(--gc-amber)' }}>
          <span>🛡 当前位于受保护分支 <b>{head}</b>，提 PR 时将自动切出特性分支：</span>
          <input
            class="gc-input"
            style={{ maxWidth: '180px', padding: '2px 6px' }}
            placeholder="自动生成 feat/..."
            value={newBranchName}
            onInput={(e) => setNewBranchName((e.target as HTMLInputElement).value)}
          />
        </div>
      )}

      {expanded && (
        <>
          <textarea
            class="gc-textarea"
            placeholder="可选：Commit 详细说明 / PR Markdown 描述"
            value={body}
            onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
          />
          <div class="gc-ship-meta">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              目标 Base:
              <input
                class="gc-input"
                style={{ width: '110px', padding: '2px 6px' }}
                value={effectiveBase}
                onInput={(e) => setBaseBranch((e.target as HTMLInputElement).value)}
              />
            </label>
            <label class="gc-check">
              <input
                type="checkbox"
                checked={settings.shipAutoStageAll}
                onChange={(e) => props.onUpdateSettings({ shipAutoStageAll: (e.target as HTMLInputElement).checked })}
              />
              无暂存时自动全量暂存
            </label>
            <label class="gc-check">
              <input
                type="checkbox"
                checked={settings.shipDraftPr}
                onChange={(e) => props.onUpdateSettings({ shipDraftPr: (e.target as HTMLInputElement).checked })}
              />
              Draft PR
            </label>
            <label class="gc-check">
              <input
                type="checkbox"
                checked={settings.shipStripCoAuthor}
                onChange={(e) => props.onUpdateSettings({ shipStripCoAuthor: (e.target as HTMLInputElement).checked })}
              />
              去除 Co-Authored-By
            </label>
          </div>
        </>
      )}

      <div class="gc-ship-row">
        <select
          class="gc-select"
          style={{ width: 'auto', minWidth: '148px' }}
          value={mode}
          onChange={(e) => {
            const val = (e.target as HTMLSelectElement).value as 'commit' | 'commit_push' | 'commit_push_pr';
            setMode(val);
            props.onUpdateSettings({ shipDefaultMode: val });
          }}
        >
          <option value="commit">仅 Commit</option>
          <option value="commit_push">Commit &amp; Push</option>
          <option value="commit_push_pr">Commit · Push · PR</option>
        </select>

        <button class="gc-btn primary" disabled={!canShip} onClick={() => void handleSubmit()}>
          {busy ? '执行中…' : `🚀 ${modeLabel}`}
        </button>

        {props.canMessageAgent && hasChanges && (
          <button class="gc-btn" disabled={busy} onClick={props.onAskAiReview} title="发送给当前 Antigravity 对话进行 AI 代码审查">
            ✨ AI Review
          </button>
        )}

        <div class="gc-spacer" />

        {lastShip?.pr?.url && (
          <button
            class="gc-btn sm"
            style={{ borderColor: 'var(--gc-green)', color: 'var(--gc-green)' }}
            onClick={() => props.onOpenExternalUrl(lastShip.pr!.url!)}
          >
            ↗ {lastShip.pr.number ? `PR #${lastShip.pr.number}` : '打开 PR 页面'}
          </button>
        )}
      </div>
    </div>
  );
}
