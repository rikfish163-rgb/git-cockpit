import type {
  CockpitSettings,
  CommandLogEntry,
  DiffResult,
  ForgeOverview,
  RepoEntry,
  RepoSnapshot,
} from './types';
import { toFileUri, type CockpitTransport, type HostCapabilitiesInfo } from './transport.types';

declare global {
  interface Window {
    sidecar?: {
      conversationId?: string;
      fetch: (url: string, options?: RequestInit) => Promise<Response>;
      getWorkspaceUris: () => Promise<string[]>;
      onWorkspaceChange: (listener: (uris: string[]) => void) => () => void;
      agent: {
        sendMessage: (message: string, convId?: string) => Promise<unknown>;
        startConversation: (message: string, title?: string) => Promise<unknown>;
      };
      ui: {
        toggleAuxPane: (req: { tabType: string; uri?: string }) => void;
        toggleConversation: (convId: string) => void;
        addArtifactComment: (payload: {
          uri: string;
          comment: string;
          selection?: string;
          pageTitle?: string;
        }) => void;
        setTabTitle: (title: string | null) => void;
      };
    };
  }
}

class SidecarTransport implements CockpitTransport {
  capabilities: HostCapabilitiesInfo;
  private isHosted: boolean;

  constructor() {
    this.isHosted = Boolean(window.sidecar && window.parent !== window);
    this.capabilities = {
      mode: this.isHosted ? 'sidecar' : 'standalone',
      surface: 'aux_pane',
      canMessageAgent: this.isHosted,
      canStartConversation: this.isHosted,
      canOpenFile: this.isHosted,
      canAttachContext: this.isHosted,
      canOpenLinks: true,
      supportsSse: true,
    };
  }

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(url, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
    }
    return data as T;
  }

  async init(onInitialData: (data: { activeRepo?: string; surface?: 'aux_pane' | 'global' | 'inline' }) => void): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const repoFromUrl = params.get('repo') || '';
    if (repoFromUrl) {
      onInitialData({ activeRepo: repoFromUrl, surface: 'aux_pane' });
    }
  }

  async getWorkspaceUris(): Promise<string[]> {
    if (!window.sidecar?.getWorkspaceUris) return [];
    try {
      return await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise<string[]>((r) => setTimeout(() => r([]), 800)),
      ]);
    } catch {
      return [];
    }
  }

  onWorkspaceChange(cb: (uris: string[]) => void): () => void {
    return window.sidecar?.onWorkspaceChange ? window.sidecar.onWorkspaceChange(cb) : () => {};
  }

  subscribeRepoEvents(
    repo: string,
    handlers: {
      onSnapshot: (snap: RepoSnapshot) => void;
      onLog: (log: CommandLogEntry) => void;
      onState?: (connected: boolean) => void;
    }
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed) return;
      controller = new AbortController();
      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      try {
        const res = await f(`/api/events?repo=${encodeURIComponent(repo)}`, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'text/event-stream' },
        });
        if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
        handlers.onState?.(true);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split('\n\n');
          buffer = chunks.pop() || '';

          for (const block of chunks) {
            let currentEvent = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue;
              if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;
            try {
              const payload = JSON.parse(dataLines.join('\n'));
              if (currentEvent === 'snapshot') handlers.onSnapshot(payload);
              else if (currentEvent === 'log') handlers.onLog(payload);
            } catch {}
          }
        }
      } catch {
        handlers.onState?.(false);
      }
      if (!closed) {
        retryTimer = setTimeout(connect, 2500);
      }
    };

    void connect();

    return () => {
      closed = true;
      handlers.onState?.(false);
      if (retryTimer) clearTimeout(retryTimer);
      try { controller?.abort(); } catch {}
    };
  }

  setTabTitle(title: string | null): void {
    window.sidecar?.ui?.setTabTitle?.(title);
  }

  async openFileInHost(absPath: string): Promise<boolean> {
    if (!window.sidecar?.ui?.toggleAuxPane) return false;
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: toFileUri(absPath) });
    return true;
  }

  async attachToChat(payload: { uri: string; comment: string; selection?: string; pageTitle?: string }): Promise<boolean> {
    if (!window.sidecar?.ui?.addArtifactComment) return false;
    window.sidecar.ui.addArtifactComment(payload);
    return true;
  }

  async sendAgentMessage(message: string): Promise<boolean> {
    if (!this.isHosted || !window.sidecar?.agent?.sendMessage) return false;
    await window.sidecar.agent.sendMessage(message);
    return true;
  }

  async startAgentConversation(message: string, title?: string): Promise<boolean> {
    if (!this.isHosted || !window.sidecar?.agent?.startConversation) return false;
    await window.sidecar.agent.startConversation(message, title);
    return true;
  }

  async openExternalUrl(url: string): Promise<void> {
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  discoverRepos(workspaceUris: string[]) {
    return this.fetchJson<{ repos: RepoEntry[]; settings: CockpitSettings }>('/api/repos', {
      method: 'POST',
      body: JSON.stringify({ workspaceUris }),
    });
  }

  addRepo(path: string) {
    return this.fetchJson<{ ok: boolean; repoRoot: string; settings: CockpitSettings }>('/api/repo/add', {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  }

  togglePinRepo(repo: string) {
    return this.fetchJson<{ ok: boolean; settings: CockpitSettings }>('/api/repo/pin', {
      method: 'POST',
      body: JSON.stringify({ repo }),
    });
  }

  updateSettings(patch: Partial<CockpitSettings>) {
    return this.fetchJson<CockpitSettings>('/api/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    });
  }

  getSnapshot(repo: string, opts?: { etag?: string; force?: boolean }) {
    const qs = new URLSearchParams({ repo });
    if (opts?.etag) qs.set('etag', opts.etag);
    if (opts?.force) qs.set('force', '1');
    return this.fetchJson<RepoSnapshot | { unchanged: true; etag: string }>(`/api/snapshot?${qs.toString()}`);
  }

  getForge(repo: string, branch: string, force = false) {
    const qs = new URLSearchParams({ repo, branch });
    if (force) qs.set('force', '1');
    return this.fetchJson<ForgeOverview>(`/api/forge?${qs.toString()}`);
  }

  getDiff(params: { repo: string; mode: string; filePath?: string; commitHash?: string; baseRef?: string; full?: boolean }) {
    const qs = new URLSearchParams({ repo: params.repo, mode: params.mode });
    if (params.filePath) qs.set('file', params.filePath);
    if (params.commitHash) qs.set('commit', params.commitHash);
    if (params.baseRef) qs.set('base', params.baseRef);
    if (params.full) qs.set('full', '1');
    return this.fetchJson<DiffResult>(`/api/diff?${qs.toString()}`);
  }

  getLogs(repo: string) {
    return this.fetchJson<{ logs: CommandLogEntry[] }>(`/api/logs?repo=${encodeURIComponent(repo)}`);
  }

  getDraft(repo: string, preferredLang = 'auto') {
    return this.fetchJson<{ title: string; body: string; prTitle: string; prBody: string }>('/api/draft', {
      method: 'POST',
      body: JSON.stringify({ repo, preferredLang }),
    });
  }

  mutate(endpoint: string, _actionName: string, body: Record<string, unknown>) {
    return this.fetchJson<Record<string, unknown>>(endpoint, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
}

export function createTransport(): CockpitTransport {
  return new SidecarTransport();
}
