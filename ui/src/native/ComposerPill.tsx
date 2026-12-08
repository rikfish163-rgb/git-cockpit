import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Draft, ShipMode, SurfaceProps } from './entry';
import { BranchIcon, CheckIcon, CloudUploadIcon, PullRequestIcon } from './icons';

const emptyDraft: Draft = { title: '', body: '', prTitle: '', prBody: '' };
export const shipLabels = {
  commit: '提交',
  commit_push: '提交并推送',
  commit_push_pr: '提交、推送并创建 PR',
} satisfies Record<ShipMode, string>;

export function ShipActions({ props, fullDraft = false, onMode }: {
  props: SurfaceProps; fullDraft?: boolean; onMode?: (mode: ShipMode) => void;
}) {
  const [expandedDetails, setExpandedDetails] = useState<boolean>();
  const draft = props.draft ?? emptyDraft;
  const hasExtraDraft = Boolean(draft.body || draft.prTitle || draft.prBody);
  const showDetails = expandedDetails ?? hasExtraDraft;
  return <div class="ship-actions">
    <div class="commit-input-row">
      <input aria-label={fullDraft ? 'Commit 标题' : '提交信息'}
        placeholder={fullDraft ? 'Commit 标题（留空自动生成）' : '提交信息（留空自动生成）'} value={draft.title}
        onInput={event => props.setDraft({ ...draft, title: event.currentTarget.value })} />
      <button type="button" class="commit-gen" disabled={props.busy}
        title="根据改动自动生成提交文案" onClick={() => props.run('draft')}>
        {fullDraft ? '生成文案' : '生成'}
      </button>
      {fullDraft && <button type="button" aria-expanded={showDetails} onClick={() => setExpandedDetails(!showDetails)}>
        {showDetails ? '收起正文' : '正文与 PR'}
      </button>}
    </div>
    {fullDraft && showDetails && <div class="draft">
      <label>Commit 正文
        <textarea value={draft.body} onInput={event => props.setDraft({ ...draft, body: event.currentTarget.value })} />
      </label>
      <label>PR 标题
        <input value={draft.prTitle} onInput={event => props.setDraft({ ...draft, prTitle: event.currentTarget.value })} />
      </label>
      <label>PR 正文
        <textarea value={draft.prBody} onInput={event => props.setDraft({ ...draft, prBody: event.currentTarget.value })} />
      </label>
    </div>}
    <div class="actions">
      {(Object.keys(shipLabels) as ShipMode[]).map(mode =>
        <button key={mode} disabled={props.busy} onClick={() => { onMode?.(mode); void props.ship(mode); }}>
          {mode === 'commit_push' && <CloudUploadIcon />}
          {mode === 'commit_push_pr' && <PullRequestIcon />}
          {shipLabels[mode]}
        </button>)}
    </div>
  </div>;
}

export function Feedback({ props, surface }: { props: SurfaceProps; surface: 'overview' | 'composer' | 'drawer' }) {
  const { confirmation, notice, busy, confirm, cancel } = props;
  if (confirmation?.surface === surface) return <div class="notice" role="alert">
    <span>{confirmation.message}</span>
    <div class="actions"><button disabled={busy} onClick={confirm}><CheckIcon />确认</button>
      <button onClick={cancel}>取消</button></div>
  </div>;
  return notice?.surface === surface ? <p class="notice" role="status">{notice.message}</p> : null;
}

function matchBranch(query: string, name: string) {
  let index = 0;
  for (const char of name.toLowerCase()) if (char === query[index]) index++;
  return index === query.length;
}

export function WorktreePath({ path, focus }: { path: string; focus?: (path: string) => void }) {
  const [feedback, setFeedback] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  const windowsPath = /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  const quoted = windowsPath ? path.replace(/'/g, "''") : path.replace(/'/g, "'\"'\"'");
  const command = `agy --add-dir '${quoted}'`;
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setManualCopy('');
      setFeedback('已复制');
    } catch {
      setManualCopy(value);
      setFeedback('可选中文本手动复制');
    }
  }
  return <div class="worktree-path">
    <code>{path}</code>
    <div class="actions">
      {focus && <button onClick={() => focus(path)}>在工作台聚焦</button>}
      <button onClick={() => void copy(path)}>复制路径</button>
      <button title={command} onClick={() => void copy(command)}>复制打开命令</button>
    </div>
    {manualCopy && <input aria-label="复制内容" readOnly value={manualCopy} onFocus={event => event.currentTarget.select()} />}
    {feedback && <span role="status">{feedback}</span>}
  </div>;
}

export function BranchActions({ props, manage = false }: { props: SurfaceProps; manage?: boolean }) {
  const { snapshot, busy, run, createdPath, focusWorktree } = props;
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<{ name: string; remote: boolean }>();
  const [newBranch, setNewBranch] = useState('');
  const dirty = Boolean(snapshot?.status.counts.total);
  const local = snapshot?.branches.local ?? [];
  const worktreeByBranch = new Map(local.map(branch => [branch.name, branch.worktreePath]));
  const branches = [
    ...local.filter(branch => !branch.isCurrent)
      .map(branch => ({ name: branch.name, path: branch.worktreePath, remote: false })),
    ...(snapshot?.branches.remote ?? []).map(branch => ({
      name: branch.name,
      path: worktreeByBranch.get(branch.branch),
      remote: true,
    })),
  ];
  const target = branches.find(branch => branch.name === selected?.name && branch.remote === selected.remote);
  const matching = branches.filter(branch => matchBranch(query.trim().toLowerCase(), branch.name));

  function switchTo(autoStash: boolean) {
    if (target) void run('switchBranch', { branch: target.name, isRemote: target.remote, autoStash });
  }

  return <div class="branch-actions">
    <input type="search" aria-label="搜索分支" placeholder="模糊搜索分支…" value={query}
      onInput={event => { setQuery(event.currentTarget.value); setSelected(undefined); }} />
    <ul class="branch-list">
      {matching.map(branch => <li key={`${branch.remote}:${branch.name}`}>
        <button class="ellipsis" title={branch.name} aria-pressed={branch === target}
          onClick={() => setSelected(branch)}><BranchIcon /><span class="ellipsis">{branch.name}</span></button>
      </li>)}
      {!matching.length && <li class="muted">没有匹配的分支</li>}
    </ul>
    {target && <div class="actions">
      {dirty && <button disabled={busy || Boolean(target.path)} onClick={() => switchTo(true)}>Auto-Stash 切换</button>}
      <button disabled={busy || Boolean(target.path && !props.canFocusWorktree(target.path))}
        title={target.path && !props.canFocusWorktree(target.path) ? '此 Worktree 尚未绑定到会话' : undefined}
        onClick={() => target.path ? focusWorktree(target.path) :
          run('createWorktree', { branch: target.name, existingBranch: true })}>隔离 Worktree 打开</button>
      <button disabled={busy || Boolean(target.path)} onClick={() => switchTo(false)}>{dirty ? '携带修改切换' : '切换分支'}</button>
      {manage && <>
        <button disabled={busy} onClick={() => run('mergeBranch', { branch: target.name })}>合并到当前分支</button>
        <button disabled={busy} onClick={() => run('rebaseBranch', { onto: target.name })}>Rebase 到此分支</button>
        {!target.remote && <button disabled={busy || Boolean(target.path)}
          onClick={() => run('deleteBranch', { name: target.name })}>删除分支</button>}
      </>}
      {target.path && <WorktreePath key={target.path} path={target.path}
        focus={props.canFocusWorktree(target.path) ? focusWorktree : undefined} />}
    </div>}
    <form class="branch-create" onSubmit={event => {
      event.preventDefault();
      if (newBranch.trim() && !busy) void run('createBranch', { name: newBranch.trim(), checkout: false });
    }}>
      <input aria-label="新分支名称" placeholder="新分支名称" value={newBranch}
        onInput={event => setNewBranch(event.currentTarget.value)} />
      <div class="actions">
        <button disabled={busy || !newBranch.trim()} type="submit">新建分支</button>
        <button disabled={busy || !newBranch.trim()} type="button"
          onClick={() => run('createWorktree', { branch: newBranch.trim() })}>新建隔离 Worktree</button>
      </div>
    </form>
    {createdPath && <WorktreePath key={createdPath} path={createdPath}
      focus={props.canFocusWorktree(createdPath) ? focusWorktree : undefined} />}
  </div>;
}

export function ComposerPill(props: SurfaceProps) {
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const { snapshot } = props;
  const close = () => setOpen(false);

  useLayoutEffect(() => {
    const button = pill.current;
    const panel = popover.current;
    if (!open || !button || !panel) return;
    const doc = button.ownerDocument;
    const win = doc.defaultView!;
    const position = () => {
      const bounds = button.getBoundingClientRect();
      const spaceAbove = Math.max(0, bounds.top - 15);
      const spaceBelow = Math.max(0, win.innerHeight - bounds.bottom - 15);
      panel.style.setProperty('--pop-left', Math.max(8, Math.min(bounds.left, win.innerWidth - panel.offsetWidth - 8)) + 'px');
      if (spaceAbove < 220 && spaceBelow > spaceAbove) {
        panel.dataset.placement = 'bottom';
        panel.style.setProperty('--pop-top', (bounds.bottom + 7) + 'px');
        panel.style.setProperty('--pop-height', spaceBelow + 'px');
      } else {
        delete panel.dataset.placement;
        panel.style.setProperty('--pop-bottom', (win.innerHeight - bounds.top + 7) + 'px');
        panel.style.setProperty('--pop-height', spaceAbove + 'px');
      }
    };
    function outside(event: Event) {
      const path = event.composedPath();
      if (path.includes(button!) || path.includes(panel!)) return;
      close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      if (!event.composedPath().includes(panel!) && !event.composedPath().includes(button!)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      button!.focus();
    }
    // A manual popover reaches the top layer without closing a host auto popover.
    panel.showPopover?.();
    position();
    panel.querySelector('input')?.focus();
    doc.addEventListener('pointerdown', outside, true);
    panel.addEventListener('keydown', escape);
    button.addEventListener('keydown', escape);
    win.addEventListener('resize', position);
    win.addEventListener('scroll', position, true);
    return () => {
      panel.hidePopover?.();
      doc.removeEventListener('pointerdown', outside, true);
      panel.removeEventListener('keydown', escape);
      button.removeEventListener('keydown', escape);
      win.removeEventListener('resize', position);
      win.removeEventListener('scroll', position, true);
    };
  }, [open, Boolean(snapshot)]);

  if (!snapshot) return null;
  const { status } = snapshot;
  return <div class="composer">
    <button ref={pill} class="composer-pill" aria-label={`Git 分支 ${status.head}`} aria-expanded={open}
      aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <BranchIcon /><span class="ellipsis" title={status.head}>{status.head || 'Detached HEAD'}</span>
      {!!status.counts.total && <span class="muted count" title="改动文件数">· {status.counts.total}</span>}
    </button>
    {open && <div ref={popover} class="popover" popover="manual" role="dialog" aria-label="Git 分支与提交">
      <Feedback props={props} surface="composer" />
      <BranchActions key={snapshot.repoRoot} props={{ ...props, focusWorktree: path => {
        pill.current?.focus();
        close();
        props.focusWorktree(path);
      } }} />
      <ShipActions props={props} />
    </div>}
  </div>;
}
