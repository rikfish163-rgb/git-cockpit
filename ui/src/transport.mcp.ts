import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  CockpitSettings,
  CommandLogEntry,
  DiffResult,
  ForgeOverview,
  RepoEntry,
  RepoSnapshot,
} from './types';
import { toFileUri, type CockpitTransport, type HostCapabilitiesInfo } from './transport.types';

class McpAppTransport implements CockpitTransport {
  private app: App;
  capabilities: HostCapabilitiesInfo = {
    mode: 'mcp',
    surface: 'global',
    canMessageAgent: false,
    canStartConversation: false,
    canOpenFile: true,
    canAttachContext: false,
    canOpenLinks: true,
    supportsSse: false,
  };

  constructor() {
    this.app = new App({ name: 'Git Cockpit', version: '1.0.0' }, {});
  }

  async init(onInitialData: (data: {
    repos?: RepoEntry[];
    activeRepo?: string;
    snapshot?: RepoSnapshot | null;
    settings?: CockpitSettings;
    surface?: 'aux_pane' | 'global' | 'inline';
  }) => void): Promise<void> {
    this.app.ontoolresult = (result) => {
      const sc = result.structuredContent as Record<string, unknown> | undefined;
      if (!sc) return;
      const surface = (sc.surface as 'aux_pane' | 'global' | 'inline') || 'global';
      this.capabilities.surface = surface;
      onInitialData({
        repos: sc.repos as RepoEntry[] | undefined,
        activeRepo: sc.activeRepo as string | undefined,
        snapshot: (sc.snapshot as RepoSnapshot | null) || null,
        settings: sc.settings as CockpitSettings | undefined,
        surface,
      });
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    await this.app.connect();
    const ctx = this.app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = this.app.getHostCapabilities() as Record<string, unknown> | undefined;
    this.capabilities.canMessageAgent = Boolean(caps?.message);
    this.capabilities.canStartConversation = Boolean(caps?.message);
    this.capabilities.canAttachContext = Boolean(caps?.updateModelContext);
    this.capabilities.canOpenLinks = Boolean(caps?.openLinks);
  }

  private async callAction<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    const res = await this.app.callServerTool({
      name: 'git_cockpit_app_action',
      arguments: { action, payload },
    });
    if (res.isError) {
      const txt = res.content?.find((c) => c.type === 'text');
      throw new Error((txt && 'text' in txt ? txt.text : '') || `Action ${action} failed`);
    }
    if (res.structuredContent) {
      return res.structuredContent as T;
    }
    const txt = res.content?.find((c) => c.type === 'text');
    if (txt && 'text' in txt) {
      return JSON.parse(txt.text) as T;
    }
    return {} as T;
  }

  async getWorkspaceUris(): Promise<string[]> {
    return [];
  }

  onWorkspaceChange(): () => void {
    return () => {};
  }

  subscribeRepoEvents(
    repo: string,
    handlers: {
      onSnapshot: (snap: RepoSnapshot) => void;
      onLog: (log: CommandLogEntry) => void;
      onState?: (connected: boolean) => void;
    }
  ): () => void {
    let active = true;
    let lastEtag = '';
    handlers.onState?.(true);

    const tick = async () => {
      if (!active || document.hidden) return;
      try {
        const res = await this.getSnapshot(repo, { etag: lastEtag });
        if ('unchanged' in res && res.unchanged) return;
        const snap = res as RepoSnapshot;
        lastEtag = snap.etag;
        handlers.onSnapshot(snap);
      } catch {}
    };

    const timer = setInterval(tick, 4000);
    return () => {
      active = false;
      clearInterval(timer);
      handlers.onState?.(false);
    };
  }

  setTabTitle(): void {}

  async openFileInHost(absPath: string): Promise<boolean> {
    try {
      const res = await this.app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: toFileUri(absPath) },
        } as unknown as Parameters<App['request']>[0],
        z.object({ isError: z.boolean().optional() }).passthrough()
      );
      return !res?.isError;
    } catch {
      return false;
    }
  }

  async attachToChat(payload: { uri: string; comment: string; selection?: string }): Promise<boolean> {
    if (!this.capabilities.canAttachContext) return false;
    await this.app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `${payload.comment}\nFile: ${payload.uri}\n${payload.selection ? `\n\`\`\`diff\n${payload.selection}\n\`\`\`` : ''}`,
        },
      ],
    });
    return true;
  }

  async sendAgentMessage(message: string): Promise<boolean> {
    if (!this.capabilities.canMessageAgent) return false;
    await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: message }],
    });
    return true;
  }

  async startAgentConversation(message: string): Promise<boolean> {
    if (!this.capabilities.canStartConversation) return false;
    await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: message }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } },
    } as Parameters<App['sendMessage']>[0]);
    return true;
  }

  async openExternalUrl(url: string): Promise<void> {
    if (this.capabilities.canOpenLinks) {
      await this.app.openLink({ url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  discoverRepos(workspaceUris: string[]) {
    return this.callAction<{ repos: RepoEntry[]; settings: CockpitSettings }>('repos', { workspaceUris });
  }

  addRepo(path: string) {
    return this.callAction<{ ok: boolean; repoRoot: string; settings: CockpitSettings }>('repo_add', { path });
  }

  togglePinRepo(repo: string) {
    return this.callAction<{ ok: boolean; settings: CockpitSettings }>('repo_pin', { repo });
  }

  updateSettings(patch: Partial<CockpitSettings>) {
    return this.callAction<CockpitSettings>('settings_update', { patch });
  }

  getSnapshot(repo: string, opts?: { etag?: string; force?: boolean }) {
    return this.callAction<RepoSnapshot | { unchanged: true; etag: string }>('snapshot', {
      repo,
      etag: opts?.etag,
      force: opts?.force,
    });
  }

  getForge(repo: string, branch: string, force = false) {
    return this.callAction<ForgeOverview>('forge', { repo, branch, force });
  }

  getDiff(params: { repo: string; mode: string; filePath?: string; commitHash?: string; baseRef?: string; full?: boolean }) {
    return this.callAction<DiffResult>('diff', params as Record<string, unknown>);
  }

  getLogs(repo: string) {
    return this.callAction<{ logs: CommandLogEntry[] }>('logs', { repo });
  }

  getDraft(repo: string, preferredLang = 'auto') {
    return this.callAction<{ title: string; body: string; prTitle: string; prBody: string }>('draft', {
      repo,
      preferredLang,
    });
  }

  mutate(_endpoint: string, actionName: string, body: Record<string, unknown>) {
    return this.callAction<Record<string, unknown>>(actionName, body);
  }
}

export function createTransport(): CockpitTransport {
  return new McpAppTransport();
}
