/// <reference types="vite/client" />
import { render } from 'preact';
import type { ForgeOverview, RepoSnapshot, ShipResult } from '../types';
import { conversationFromPath, findMainComposerAnchor, findOverviewAnchor, hasVisibleNativeMenu, NATIVE_MENU } from './anchors';
import type { Anchor } from './anchors';
import { ComposerPill } from './ComposerPill';
import type { DiffMode } from './diff-mode';
import { NativeDrawer } from './NativeDrawer';
import type { DrawerTab } from './NativeDrawer';
import { OverviewCard } from './OverviewCard';
import { createProtocol, fields, NativeError } from './protocol-client';
import type { NativeBridge } from './protocol-client';
import css from './native.css?inline';

type Params = Record<string, unknown>;
type Surface = 'overview' | 'composer' | 'drawer';
export type ShipMode = 'commit' | 'commit_push' | 'commit_push_pr';
export type { DiffMode } from './diff-mode';
type Notice = { surface: Surface; message: string };
type Confirmation = Notice & { operation: Operation; token: string };
type Operation = { op: string; params: Params; surface: Surface };
export type Draft = { title: string; body: string; prTitle: string; prBody: string };
export type DrawerSelection = { tab: DrawerTab; file?: string; mode?: DiffMode; version: number };

export interface SurfaceProps {
  snapshot?: RepoSnapshot;
  canFocusWorktree: (path: string) => boolean;
  forge?: ForgeOverview;
  busy: boolean;
  notice?: Notice;
  confirmation?: Confirmation;
  draft?: Draft;
  resume?: string;
  resumeShip?: () => void;
  createdPath?: string;
  selectedWorktree?: string;
  createPrUrl?: string;
  diffRevision: number;
  canReturnToBoundRepo: boolean;
  openDrawer: (tab: DrawerTab, file?: string, mode?: DiffMode) => void;
  run: (op: string, params?: Params) => Promise<void>;
  read: <T>(op: string, params?: Params) => Promise<T>;
  ship: (mode: ShipMode) => Promise<void>;
  confirm: () => void;
  cancel: () => void;
  setDraft: (draft: Draft) => void;
  refreshForge: () => void;
  focusWorktree: (path: string) => void;
  returnToBoundRepo: () => void;
}

interface Mount { host: HTMLDivElement; target: HTMLDivElement; stopKeys: (event: KeyboardEvent) => void }
const ROOT = 'data-git-cockpit-root';
const selectors = {
  overview: findOverviewAnchor,
  composer: findMainComposerAnchor,
};
const globals = globalThis as typeof globalThis & {
  __gitCockpitNative?: NativeBridge;
  __gitCockpitNativeHost?: (request: string) => void;
};

function theme() {
  const { documentElement: root, body } = document;
  const explicit = body?.getAttribute('data-agy-theme')?.toLowerCase();
  if (explicit === 'light' || explicit === 'dark') return explicit;
  if (root.classList.contains('dark')) return 'dark';
  for (const element of [body, root]) {
    if (!element) continue;
    const background = getComputedStyle(element).backgroundColor;
    const color = /^rgba?\((\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)(?:[, /]+([\d.]+))?\)$/.exec(background);
    if (color && (color[4] === undefined || Number(color[4]) > 0.1)) {
      const [red, green, blue] = color.slice(1, 4).map(Number);
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue < 128 ? 'dark' : 'light';
    }
  }
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function activeFocus(): HTMLElement | undefined {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLElement ? active : undefined;
}

function isSnapshot(value: unknown): value is RepoSnapshot {
  const data = fields(value);
  const status = fields(data.status);
  const branches = fields(data.branches);
  return typeof data.repoRoot === 'string' && typeof status.head === 'string' &&
    typeof fields(status.counts).total === 'number' && Array.isArray(status.files) &&
    Array.isArray(status.conflicted) && Array.isArray(branches.local) && Array.isArray(branches.remote) &&
    Array.isArray(data.worktrees) && Array.isArray(data.checkpoints) && Array.isArray(data.commits);
}

function isForge(value: unknown): value is ForgeOverview {
  const data = fields(value);
  return typeof data.repoRoot === 'string' && Array.isArray(data.openPrs) &&
    (data.currentPr === null || typeof fields(data.currentPr).number === 'number');
}

function install() {
  globals.__gitCockpitNative?.dispose();
  document.querySelectorAll(`[${ROOT}]`).forEach(node => node.remove());

  const mounts = new Map<Surface, Mount>();
  const browserTheme = matchMedia('(prefers-color-scheme: dark)');
  let conversation: string | null | undefined;
  let routeUrl: string | undefined;
  let frame = 0;
  let bindFrame = 0;
  let disposed = false;
  let snapshot: RepoSnapshot | undefined;
  let forge: ForgeOverview | undefined;
  let boundRepo: string | undefined;
  let focusedRepo: string | undefined;
  let selectedWorktree: string | undefined;
  let createPrUrl: string | undefined;
  let allowedRepos = new Set<string>();
  let forgeRead = 0;
  let snapshotRevision = 0;
  let diffRevision = 0;
  let selection: DrawerSelection | undefined;
  let selectionVersion = 0;
  let prevFocus: HTMLElement | undefined;
  let notice: Notice | undefined;
  let confirmation: Confirmation | undefined;
  let draft: Draft | undefined;
  let resume: string | undefined;
  let resumeOpId: string | undefined;
  let createdPath: string | undefined;
  let busy = false;

  const protocol = createProtocol({
    send: wire => {
      if (typeof globals.__gitCockpitNativeHost !== 'function') throw new Error('原生 Git 桥接尚未连接');
      globals.__gitCockpitNativeHost(wire);
    },
    onPush: push => {
      if (push.event !== 'pushSummary' || !conversation) return;
      const payload = fields(push.data);
      const next = isSnapshot(push.data) ? push.data : payload.snapshot;
      const activeRepo = focusedRepo ?? boundRepo;
      if (isSnapshot(next) && next.repoRoot === activeRepo) {
        snapshotRevision++;
        acceptSnapshot(next);
      } else if (activeRepo && payload.repoRoot === activeRepo) {
        void refreshSnapshot(activeRepo).catch(() => {});
      }
      if (isForge(payload.forge) && payload.forge.repoRoot === snapshot?.repoRoot &&
          (!payload.forge.currentPr || payload.forge.currentPr.headBranch === snapshot.status.head)) {
        forgeRead++;
        forge = payload.forge;
      }
      paint();
    },
    onDispose: cleanup,
  });
  globals.__gitCockpitNative = protocol.bridge;

  function addMount(slot: Surface, anchor: Anchor) {
    const host = document.createElement('div');
    host.setAttribute(ROOT, slot);
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = css;
    const target = document.createElement('div');
    shadow.append(style, target);
    const stopKeys = (event: KeyboardEvent) => {
      escape(event);
      event.stopPropagation();
    };
    target.addEventListener('keydown', stopKeys);
    anchor.parent.insertBefore(host, anchor.before);
    const mount = { host, target, stopKeys };
    mounts.set(slot, mount);
    return mount;
  }

  function removeMount(slot: Surface) {
    const mount = mounts.get(slot);
    if (!mount) return;
    mount.target.removeEventListener('keydown', mount.stopKeys);
    render(null, mount.target);
    mount.host.remove();
    mounts.delete(slot);
  }

  function ensureMount(slot: Surface, anchor: Anchor | null) {
    const current = mounts.get(slot);
    if (!anchor || (current && current.host.parentElement !== anchor.parent)) removeMount(slot);
    if (!anchor) return false;
    const existing = mounts.get(slot);
    const mount = existing ?? addMount(slot, anchor);
    if (slot !== 'drawer' && anchor.before !== mount.host && mount.host.nextElementSibling !== anchor.before) {
      anchor.parent.insertBefore(mount.host, anchor.before);
    }
    return !existing;
  }

  function reconcile() {
    frame = 0;
    if (disposed) return;
    const body = document.body;
    let added = ensureMount('drawer', body ? { parent: body, before: null } : null);
    for (const slot of ['overview', 'composer'] as const) {
      if (ensureMount(slot, snapshot ? selectors[slot]() : null)) added = true;
    }
    if (added) paint();
    else syncTheme();
  }

  function queueReconcile() {
    if (!disposed && !frame) frame = requestAnimationFrame(reconcile);
  }

  function closeDrawer() {
    if (!selection) return;
    selection = undefined;
    paint();
    if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    prevFocus = undefined;
  }

  function openDrawer(tab: DrawerTab, file?: string, mode?: DiffMode) {
    if (!selection) prevFocus = activeFocus();
    selection = { tab, file, mode, version: ++selectionVersion };
    queueReconcile();
    paint();
  }

  function escape(event: KeyboardEvent) {
    if (!selection || event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const path = event.composedPath();
    const insideDrawer = path.includes(mounts.get('drawer')?.host ?? document);
    if (!insideDrawer && (mounts.get('drawer')?.host.hasAttribute('data-native-menu-open') ||
      path.some(node => node instanceof Element && node.matches(
        `${NATIVE_MENU}, [role="dialog"], [aria-modal="true"]`,
      )))) return;
    event.preventDefault();
    event.stopPropagation();
    closeDrawer();
  }

  function acceptSnapshot(next: RepoSnapshot) {
    const changedBranch = snapshot?.repoRoot !== next.repoRoot || snapshot.status.head !== next.status.head;
    snapshot = next;
    queueReconcile();
    if (changedBranch) {
      forge = undefined;
      createPrUrl = undefined;
      draft = undefined;
      resume = undefined;
      resumeOpId = undefined;
      createdPath = undefined;
      void loadForge();
    }
  }

  function acceptResult(value: unknown) {
    const result = fields(value);
    const next = isSnapshot(value) ? value : result.snapshot;
    if (isSnapshot(next)) {
      snapshotRevision++;
      acceptSnapshot(next);
    }
    if (isForge(result.forge)) {
      forgeRead++;
      forge = result.forge;
    }
  }

  function read<T>(op: string, params: Params = {}) {
    const repo = snapshot?.repoRoot ?? focusedRepo ?? boundRepo;
    return protocol.request<T>(op, { ...params, repo });
  }

  async function refreshSnapshot(repo: string, force = false) {
    const generation = protocol.navGen;
    const revision = ++snapshotRevision;
    const data = await protocol.request<unknown>('snapshot', { repo, force });
    if (disposed || generation !== protocol.navGen || revision !== snapshotRevision ||
        repo !== (focusedRepo ?? boundRepo)) return;
    if (!isSnapshot(data)) throw new Error('后端未返回有效的仓库状态');
    acceptSnapshot(data);
    paint();
  }

  async function loadForge(force = false) {
    if (!snapshot) return;
    const { repoRoot, status } = snapshot;
    const version = ++forgeRead;
    try {
      const data = await read<unknown>('forge', { branch: status.head, force });
      if (forgeRead !== version || snapshot?.repoRoot !== repoRoot || snapshot.status.head !== status.head) return;
      if (!isForge(data)) throw new Error('后端未返回有效的 PR / CI 数据');
      forge = data;
      paint();
    } catch (error) {
      if (force && forgeRead === version) {
        notice = { surface: 'drawer', message: String(error instanceof Error ? error.message : error) };
        paint();
      }
    }
  }

  async function changeRepo(path?: string) {
    if (busy || !conversation) return;
    const version = protocol.navGen;
    const repo = path ?? boundRepo;
    selectedWorktree = path;
    if (!repo || !allowedRepos.has(repo)) return;
    if (snapshot?.repoRoot === repo) {
      openDrawer('branches');
      return;
    }
    busy = true;
    openDrawer('branches');
    try {
      const data = await protocol.request('snapshot', { repo, force: true, focus: true });
      if (version !== protocol.navGen) return;
      const next = isSnapshot(data) ? data : fields(data).snapshot;
      if (!isSnapshot(next)) throw new Error('后端未返回有效的 Worktree 状态');
      focusedRepo = path ? next.repoRoot : undefined;
      notice = undefined;
      confirmation = undefined;
      acceptResult(next);
    } catch (error) {
      if (version === protocol.navGen) notice = { surface: 'drawer', message: error instanceof Error ? error.message : String(error) };
    } finally {
      if (version === protocol.navGen) {
        busy = false;
        paint();
      }
    }
  }

  function rememberResume({ details }: NativeError) {
    const { operationId } = details;
    resumeOpId = typeof operationId === 'string' && operationId ? operationId : undefined;
    const step = details.nextStep ?? details.stage;
    const progress = typeof step === 'string' ? `后端报告的阶段为 ${step}。` : '';
    resume = `Ship 未完成。${progress}请先查看当前分支、提交记录和 PR 状态，再决定如何继续。`;
  }

  async function offerConfirmation(error: NativeError, operation: Operation, submittedDraft: Draft | undefined) {
    const { op, params, surface } = operation;
    const version = protocol.navGen;
    let token = error.details.confirmToken;
    let message = error.message;
    if (typeof token !== 'string' || !token) {
      try {
        const response = await read<unknown>('requestConfirm', { targetAction: op, options: params });
        token = fields(response).confirmToken;
      } catch (reason) {
        // The bridge encodes the confirmation challenge as an error envelope.
        if (!(reason instanceof NativeError) || reason.code !== 'CONFIRM_REQUIRED') {
          if (version === protocol.navGen) notice = { surface, message: reason instanceof Error ? reason.message : String(reason) };
          return;
        }
        token = reason.details.confirmToken;
        message = reason.message;
      }
    }
    if (version !== protocol.navGen || (op === 'ship' && draft !== submittedDraft)) return;
    if (typeof token === 'string' && token) confirmation = { surface, operation, token, message };
    else notice = { surface, message };
  }

  async function execute(operation: Operation, token?: string) {
    if (busy || !snapshot || !conversation || disposed) return;
    const { op, params, surface } = operation;
    const version = protocol.navGen;
    const submittedDraft = draft;
    const request = token ? { ...params, confirmToken: token } : params;
    busy = true;
    notice = undefined;
    confirmation = undefined;
    paint();
    try {
      const data = await read<unknown>(op, request);
      if (version !== protocol.navGen) return;
      const result = fields(data);
      if (result.ok === false) {
        throw new NativeError(String(result.message ?? '操作未完成'), String(result.code ?? ''), result);
      }
      acceptResult(data);
      if (op === 'draft') {
        const { title, body, prTitle, prBody } = result;
        if (typeof title !== 'string' || typeof body !== 'string' ||
            typeof prTitle !== 'string' || typeof prBody !== 'string') throw new Error('后端未返回有效的文案');
        draft = { title, body, prTitle, prBody };
      } else if (op === 'createWorktree') {
        if (typeof result.path !== 'string' || !result.path) throw new Error('后端未返回 Worktree 路径');
        createdPath = result.path;
      } else if (op === 'ship') {
        resume = undefined;
        resumeOpId = undefined;
        draft = undefined;
        const pr = (data as ShipResult).pr;
        createPrUrl = pr?.fallbackWebUrl ? pr.url : undefined;
        notice = { surface, message: params.mode === 'commit' ? '已提交' : pr?.fallbackWebUrl ? '已推送，请在 PR 与 CI 中继续创建 PR' :
          params.mode === 'commit_push_pr' && !pr?.created && !pr?.alreadyExists ? 'Ship 已完成，请查看 PR 与 CI' : 'Ship 已完成' };
        void loadForge(true);
      } else if (op === 'createCheckpoint') {
        notice = { surface, message: '快照已创建' };
      } else if (op === 'switchBranch' && result.stashed) {
        notice = { surface, message: `已切换分支，原改动已保存到 Stash${result.stashLabel ? `（${result.stashLabel}）` : ''}` };
      }
      if (op !== 'draft') diffRevision++;
      if (op !== 'draft' && !isSnapshot(result.snapshot) && snapshot) {
        await refreshSnapshot(snapshot.repoRoot, true).catch(reason => {
          if (version === protocol.navGen) {
            notice = { surface, message: `操作已完成，刷新状态失败。${reason instanceof Error ? reason.message : ''}` };
          }
        });
      }
    } catch (error) {
      if (version !== protocol.navGen) return;
      if (error instanceof NativeError && error.code === 'CONFIRM_REQUIRED') {
        await offerConfirmation(error, operation, submittedDraft);
        return;
      }
      if (error instanceof NativeError && error.code === 'STALE_DIFF') {
        diffRevision++;
        notice = { surface, message: 'Diff 已变化，正在刷新。请重新检查片段后操作。' };
        if (snapshot) await refreshSnapshot(snapshot.repoRoot, true).catch(() => {});
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (op === 'ship') {
        if (surface !== 'drawer') openDrawer('changes');
        if (snapshot) await refreshSnapshot(snapshot.repoRoot, true).catch(() => {});
        if (version !== protocol.navGen) return;
        if (error instanceof NativeError && (error.details.operationId || error.details.nextStep || error.details.stage)) {
          rememberResume(error);
        } else {
          resume = undefined;
          resumeOpId = undefined;
        }
        notice = { surface: 'drawer', message };
      } else {
        notice = { surface, message };
      }
    } finally {
      if (version === protocol.navGen) {
        busy = false;
        paint();
      }
    }
  }

  function props(surface: Surface): SurfaceProps {
    return {
      snapshot, forge, busy, notice, confirmation, draft, createdPath, selectedWorktree, createPrUrl, resume, diffRevision,
      canReturnToBoundRepo: Boolean(focusedRepo),
      canFocusWorktree: path => allowedRepos.has(path),
      openDrawer, read,
      run: (op, params = {}) => execute({ op, params, surface }),
      ship: mode => execute({
        op: 'ship', surface,
        params: {
          mode,
          ...(draft && { commitTitle: draft.title, commitBody: draft.body, prTitle: draft.prTitle, prBody: draft.prBody }),
        },
      }),
      resumeShip: resumeOpId ? () => {
        if (resumeOpId) void execute({ op: 'ship', surface: 'drawer', params: { resumeOperationId: resumeOpId } });
      } : undefined,
      confirm: () => {
        if (confirmation) void execute(confirmation.operation, confirmation.token);
      },
      cancel: () => { confirmation = undefined; paint(); },
      setDraft: value => {
        draft = value;
        if (confirmation?.operation.op === 'ship') confirmation = undefined;
        paint();
      },
      refreshForge: () => { void loadForge(true); },
      focusWorktree: path => { void changeRepo(path); },
      returnToBoundRepo: () => { void changeRepo(); },
    };
  }

  function syncTheme() {
    const appearance = theme();
    const drawer = mounts.get('drawer');
    drawer?.host.toggleAttribute('data-native-menu-open', Boolean(selection) && hasVisibleNativeMenu());
    for (const { host } of mounts.values()) {
      if (host.dataset.theme !== appearance) host.dataset.theme = appearance;
    }
  }

  function paint() {
    if (disposed) return;
    syncTheme();
    for (const [slot, { target }] of mounts) {
      if (slot !== 'drawer' && !snapshot) {
        removeMount(slot);
        continue;
      }
      if (slot === 'overview') render(<OverviewCard key={protocol.navGen} {...props(slot)} />, target);
      if (slot === 'composer') render(<ComposerPill key={protocol.navGen} {...props(slot)} />, target);
      if (slot === 'drawer') render(selection ? <NativeDrawer props={props(slot)} selection={selection} close={closeDrawer} /> : null, target);
    }
  }

  function onRoute() {
    const next = conversationFromPath(location.pathname);
    if (location.href === routeUrl) return;
    routeUrl = location.href;
    conversation = next;
    const version = protocol.navigate(next);
    snapshot = undefined;
    forge = undefined;
    focusedRepo = undefined;
    selectedWorktree = undefined;
    createPrUrl = undefined;
    allowedRepos = new Set();
    boundRepo = undefined;
    forgeRead++;
    snapshotRevision++;
    notice = undefined;
    confirmation = undefined;
    draft = undefined;
    resume = undefined;
    resumeOpId = undefined;
    createdPath = undefined;
    busy = false;
    closeDrawer();
    paint();
    queueReconcile();
    cancelAnimationFrame(bindFrame);
    bindFrame = requestAnimationFrame(() => {
      bindFrame = 0;
      void bind();
    });

    async function bind() {
      try {
        const data = await protocol.request('bind');
        applyBinding(data);
      } catch (error) {
        report(error);
      }
    }

    function applyBinding(data: unknown) {
      if (disposed || version !== protocol.navGen) return;
      const result = fields(data);
      const repos: unknown[] = Array.isArray(result.repos) ? result.repos : [];
      allowedRepos = new Set(repos.flatMap(repo => {
        const path = fields(repo).path;
        return typeof path === 'string' ? [path] : [];
      }));
      if (typeof result.activeRepo !== 'string') return;
      boundRepo = result.activeRepo;
      allowedRepos.add(boundRepo);
      void refreshSnapshot(boundRepo).catch(report);
    }

    function report(error: unknown) {
      if (!next || disposed || protocol.navGen !== version) return;
      notice = { surface: 'overview', message: error instanceof Error ? error.message : String(error) };
      paint();
    }
  }

  const { pushState, replaceState } = history;
  const push: History['pushState'] = function (this: History, ...args) { pushState.apply(this, args); onRoute(); };
  const replace: History['replaceState'] = function (this: History, ...args) { replaceState.apply(this, args); onRoute(); };
  history.pushState = push;
  history.replaceState = replace;
  window.addEventListener('popstate', onRoute);
  window.addEventListener('hashchange', onRoute);
  window.addEventListener('resize', queueReconcile);
  window.addEventListener('scroll', queueReconcile, true);
  window.addEventListener('transitionend', queueReconcile);
  window.addEventListener('keydown', escape);
  browserTheme.addEventListener('change', queueReconcile);
  const observer = new MutationObserver(records => {
    if (records.some(record => !(record.target instanceof Element) || !record.target.closest(`[${ROOT}]`))) {
      queueReconcile();
    }
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-modal', 'inert', 'data-state',
      'data-agy-theme', 'data-testid', 'data-agy-powertools-root', 'role'],
  });

  function cleanup() {
    disposed = true;
    observer.disconnect();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(bindFrame);
    window.removeEventListener('popstate', onRoute);
    window.removeEventListener('hashchange', onRoute);
    window.removeEventListener('resize', queueReconcile);
    window.removeEventListener('scroll', queueReconcile, true);
    window.removeEventListener('transitionend', queueReconcile);
    window.removeEventListener('keydown', escape);
    browserTheme.removeEventListener('change', queueReconcile);
    if (history.pushState === push) history.pushState = pushState;
    if (history.replaceState === replace) history.replaceState = replaceState;
    for (const slot of mounts.keys()) removeMount(slot);
    document.querySelectorAll(`[${ROOT}]`).forEach(node => node.remove());
    if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    if (globals.__gitCockpitNative === protocol.bridge) delete globals.__gitCockpitNative;
  }

  onRoute();
  queueReconcile();
}

install();
