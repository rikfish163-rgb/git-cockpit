import { useState } from 'preact/hooks';
import type { CockpitSettings } from '../types';

interface SettingsModalProps {
  open: boolean;
  settings: CockpitSettings;
  onClose: () => void;
  onSave: (patch: Partial<CockpitSettings>) => Promise<void>;
}

export function SettingsModal(props: SettingsModalProps) {
  const [wtLoc, setWtLoc] = useState(props.settings.worktreeLocation);
  const [assetsText, setAssetsText] = useState(props.settings.worktreeSharedAssets.join(', '));
  const [linkNm, setLinkNm] = useState(props.settings.worktreeAutoLinkNodeModules);
  const [protectedText, setProtectedText] = useState(props.settings.protectedBranches.join(', '));
  const [autoPullRebase, setAutoPullRebase] = useState(props.settings.shipAutoPullRebase);
  const [customHost, setCustomHost] = useState('');
  const [customType, setCustomType] = useState('gitlab');
  const [customForges, setCustomForges] = useState(props.settings.customForges || []);

  if (!props.open) return null;

  const handleSave = async () => {
    await props.onSave({
      worktreeLocation: wtLoc,
      worktreeSharedAssets: assetsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      worktreeAutoLinkNodeModules: linkNm,
      protectedBranches: protectedText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      shipAutoPullRebase: autoPullRebase,
      customForges,
    });
    props.onClose();
  };

  return (
    <div class="gc-backdrop" onClick={props.onClose}>
      <div class="gc-modal" onClick={(e) => e.stopPropagation()}>
        <div class="gc-modal-hdr">
          <span>⚙ Git Cockpit 设置与多平台兼容配置</span>
          <button class="gc-btn sm ghost" onClick={props.onClose}>
            ✕
          </button>
        </div>

        <div class="gc-modal-body">
          <div>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>Worktree 默认存放路径</div>
            <select
              class="gc-select"
              value={wtLoc}
              onChange={(e) => setWtLoc((e.target as HTMLSelectElement).value as CockpitSettings['worktreeLocation'])}
            >
              <option value="sibling">推荐：仓库旁隐藏目录 (&lt;parent&gt;/.worktrees/&lt;repo&gt;/&lt;slug&gt;)</option>
              <option value="inside">仓库内隐藏目录 (&lt;repo&gt;/.worktrees/&lt;slug&gt;)</option>
              <option value="global">全局目录 (~/.gemini/antigravity/worktrees/&lt;repo&gt;/&lt;slug&gt;)</option>
            </select>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>新建 Worktree 自动同步/共享的未跟踪文件（逗号分隔）</div>
            <input
              class="gc-input"
              value={assetsText}
              onInput={(e) => setAssetsText((e.target as HTMLInputElement).value)}
              placeholder=".env, .env.local, .env.development"
            />
            <label class="gc-check" style={{ marginTop: '6px' }}>
              <input
                type="checkbox"
                checked={linkNm}
                onChange={(e) => setLinkNm((e.target as HTMLInputElement).checked)}
              />
              同时软链 node_modules（Orca 极速冷启动，适用于同依赖分支）
            </label>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>受保护分支列表（提 PR 时自动切特性分支）</div>
            <input
              class="gc-input"
              value={protectedText}
              onInput={(e) => setProtectedText((e.target as HTMLInputElement).value)}
              placeholder="main, master, production, release"
            />
          </div>

          <label class="gc-check">
            <input
              type="checkbox"
              checked={autoPullRebase}
              onChange={(e) => setAutoPullRebase((e.target as HTMLInputElement).checked)}
            />
            Push 被远端拒绝（non-fast-forward）时自动执行 pull --rebase 并重试
          </label>

          <div>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>企业自建 Git 域名映射（无限兼容内网平台）</div>
            <div class="gc-ship-row">
              <input
                class="gc-input"
                placeholder="例如 git.company.internal"
                value={customHost}
                onInput={(e) => setCustomHost((e.target as HTMLInputElement).value)}
              />
              <select
                class="gc-select"
                style={{ width: '110px' }}
                value={customType}
                onChange={(e) => setCustomType((e.target as HTMLSelectElement).value)}
              >
                <option value="gitlab">GitLab</option>
                <option value="github">GitHub Ent</option>
                <option value="gitea">Gitea/Forgejo</option>
                <option value="gitee">Gitee</option>
                <option value="bitbucket">Bitbucket</option>
              </select>
              <button
                class="gc-btn"
                onClick={() => {
                  if (!customHost.trim()) return;
                  setCustomForges((prev) => [
                    ...prev.filter((f) => f.host !== customHost.trim().toLowerCase()),
                    { host: customHost.trim().toLowerCase(), type: customType },
                  ]);
                  setCustomHost('');
                }}
              >
                添加
              </button>
            </div>
            {customForges.length > 0 && (
              <div style={{ marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                {customForges.map((cf) => (
                  <span key={cf.host} class="gc-pill sky">
                    {cf.host} ({cf.type})
                    <button
                      class="gc-btn sm ghost"
                      style={{ padding: '0 2px' }}
                      onClick={() => setCustomForges((prev) => prev.filter((x) => x.host !== cf.host))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div class="gc-card-row" style={{ justifyContent: 'flex-end', marginTop: '6px' }}>
            <button class="gc-btn" onClick={props.onClose}>
              取消
            </button>
            <button class="gc-btn primary" onClick={() => void handleSave()}>
              保存设置
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
