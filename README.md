<div align="center">
  <img src="assets/logo.svg" alt="Git Cockpit Logo" width="72" height="72" />
  <h1>Git Cockpit</h1>
  <p>
    <strong>为 Antigravity 2.0 打造的高速 Git / 分支 / Worktree / Hunk Diff / 一键 Commit·Push·PR 工作台插件</strong><br/>
    灵感源自 <strong>T3 Code</strong> 与 <strong>Orca</strong> · 极简单色原生嵌入 · 零 <code>node_modules</code> 独立运行
  </p>

  <p>
    <a href="https://github.com/rikfish163-rgb/git-cockpit/releases"><img src="https://img.shields.io/badge/version-1.0.0-111827?style=flat-square" alt="Version 1.0.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111827?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.0-111827?style=flat-square" alt="Antigravity 2.0" />
    <img src="https://img.shields.io/badge/tests-115%20passing-1f6f54?style=flat-square" alt="115 Tests Passing" />
    <img src="https://img.shields.io/badge/runtime%20deps-0%20node__modules-111827?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="#核心能力">核心能力</a> ·
    <a href="#性能基准">性能基准</a> ·
    <a href="#安装与卸载">安装与卸载</a> ·
    <a href="#配置与环境变量">配置与环境变量</a> ·
    <a href="#原生嵌入与安全隐私边界">安全与隐私边界</a> ·
    <a href="#开源协议">开源协议</a>
  </p>
</div>

---

## 界面预览

### 1. 原生「概览」3 行极简单色列表 & 底部输入栏分支胶囊

仅在「概览」打开且当前会话绑定本地 Git 仓库时挂载，无常驻悬浮条、无杂乱配色，语义色仅保留给 Diff 增删行数（`+N / -M`）。

![Git Cockpit 概览与输入栏分支胶囊预览](docs/assets/preview-overview.svg)

### 2. 侧滑全功能 Git 工作台（Diff / Worktree / PR & CI / 图谱与快照）

顶部预留 `40px` 原生标题栏安全区；合并单行 Commit 输入与生成按钮；支持工作区 / 已暂存 / 对比 Base 自动切换、Hunk 级操作、Worktree 管理、断点续传 Ship 与提交图谱。

![Git Cockpit 侧滑工作台抽屉预览](docs/assets/preview-drawer.svg)

---

## 核心能力

### 三重入口，无缝融入 Antigravity 2.0 工作流
- **原生界面深度嵌入（Shadow DOM）**：右侧「概览」面板 3 行紧凑列表（分支 / 一键提交推送 / 实时 `+N -M` 改动）+ 底部输入栏单色分支胶囊 + 全功能侧滑抽屉。
- **Sidecar 辅助窗格（Aux Pane）**：在 Antigravity 右侧 `+` 菜单打开 **Git Cockpit**，支持无 CDP 时的完整回退与 SSE 实时推送。
- **全局 MCP App 与 Agent 工具**：在左侧栏 **Plugins → Git Cockpit** 打开多仓总控，同时向 Agent 暴露 `git_cockpit_*` 工具（兼容 App / CLI / IDE）。

### T3 Code 风格一键 Ship 流水线
- **极速本地文案生成**：亚 15ms 启发式生成 Conventional Commit 与 PR 标题/正文，自动适配仓库最近提交风格与中英文习惯。
- **三模式一键发布**：**提交** / **提交并推送** / **提交、推送并创建 PR**；自动保护 `main` / `master` / `production` / `release`，支持自动派生特性分支、Draft PR、`Co-Authored-By` 清理与失败后 **继续上次 Ship**（基于 `ship-ops.json` 原子断点日志）。

### Orca 风格 Worktree 与分支工作流
- **脏树切分支三选一**：`Auto-Stash 切换`（带随机 nonce 精确回滚校验）、`隔离 Worktree 打开`、`携带修改切换`。
- **隔离 Worktree 生命周期**：支持 `sibling` / `inside` / `global` 路径策略、仅复制已被 `.gitignore` 忽略的常规共享资产（如 `.env`）、安全移除与清理，以及 `agy --add-dir` 一键启动命令。

### Hunk 级 Diff、非破坏性快照与多平台 Forge
- **精确 Hunk 操作**：所有 Hunk 附带确定性 SHA-256 `hunkId` 校验（防并发改动错位），兼容 `diff.noprefix=true`，带二进制与大文件有界保护。
- **Checkpoint v2 快照**：保存至 `refs/cockpit/checkpoints/*`，完整保留未跟踪文件与暂存/未暂存拆分，不污染 `git stash list`。
- **多 Forge 兼容**：支持 GitHub（`gh`）、GitLab（`glab` + Push Options）、Gitee、Bitbucket、Azure DevOps、Gitea/Forgejo、`~/.ssh/config` 别名与自建企业域名（含 `http:` 与自定义端口）。

---

## 性能基准

在同一本地 Git 仓库（`agy-powertools`，5 轮均值）上的实测耗时：

| 指标 | 实测值 | 对比 / 预算 |
|---|---:|---|
| 传统串行 10 条 `git` 命令 | `17.40 ms` | 1.0× 基线 |
| **原生摘要 `getRepoSummary`（含实时 `diffStats`）** | **`6.59 ms` / `1,172 bytes`** | 仅为 32 KiB 预算的 3.6% |
| Tier-1 并行冷快照（`--no-optional-locks`） | `11.47 ms` | 1.5× 提速 |
| **SWR / ETag 热快照命中** | **`0.058 ms`** | **299× 提速** |
| 本地启发式 Commit / PR 文案生成 | `14.01 ms` | 免 LLM 阻塞 |

---

## 安装与卸载

### 前置条件
- **Antigravity 2.0**（内置 Node.js 运行时，插件运行时**零 `node_modules`**）
- **Git >= 2.23**（推荐 >= 2.36 以启用 `worktree list -z`）
- 可选：`gh`（GitHub PR/CI）或 `glab`（GitLab MR）

### 方式一：下载 GitHub Release 纯净包（推荐）

1. 前往 [Releases](https://github.com/rikfish163-rgb/git-cockpit/releases) 下载 `git-cockpit.zip`。
2. 解压到 Antigravity 全局插件目录：
   ```bash
   mkdir -p ~/.gemini/config/plugins/git-cockpit
   unzip -o git-cockpit.zip -d ~/.gemini/config/plugins/git-cockpit
   ```
3. 校验并启用插件：
   ```bash
   agy plugin validate --strict ~/.gemini/config/plugins/git-cockpit
   agy plugin enable git-cockpit
   ```
4. 如 Antigravity 已在运行，在 **Customizations → Git Cockpit** 将开关关闭再重新打开，即可热重载生效。

### 方式二：通过 `marketplace.json` 校验与分发

仓库根目录随附带精确 `sha256` 校验和的 [`marketplace.json`](marketplace.json)，可供个人或团队私有市场订阅：

```bash
agy plugin validate --strict https://raw.githubusercontent.com/rikfish163-rgb/git-cockpit/main/marketplace.json
```

### 方式三：从源码构建安装

```bash
git clone https://github.com/rikfish163-rgb/git-cockpit.git
cd git-cockpit
pnpm install
node scripts/install.mjs
```

### 卸载

```bash
agy plugin disable git-cockpit
rm -rf ~/.gemini/config/plugins/git-cockpit
```

> [!TIP]
> 卸载不会删除你的任何 Git 仓库数据；如需一并清理插件本地设置与 Ship 断点日志，可额外删除 `~/.gemini/antigravity/plugin_data/git-cockpit`。

---

## 配置与环境变量

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `GIT_COCKPIT_DISABLE_NATIVE_BRIDGE` | 未设置（开启） | 设为 `1` 可**完全关闭**原生界面 CDP 嵌入，仅保留官方 Sidecar Aux Pane 与 MCP App |
| `GIT_COCKPIT_DATA_DIR` | `~/.gemini/antigravity/plugin_data/git-cockpit` | 覆盖插件设置与 `ship-ops.json` 存储目录 |
| `ANTIGRAVITY_CDP_PORT_FILE` | 自动探测系统路径 | 自定义 `DevToolsActivePort` 路径 |

---

## 原生嵌入与安全隐私边界

> [!IMPORTANT]
> 本插件坚持**完全本地运行、零遥测、零云端中转**。以下透明说明原生 UI 嵌入的工作机制与全部安全护栏。

### 1. 原生界面嵌入机制
- **零侵入宿主文件**：不修改 `app.asar`、不改写 Antigravity 安装目录、不手改 `~/.gemini/config/config.json`。
- **本地 CDP 桥接（可选）**：Sidecar 启动后仅监听 `127.0.0.1` 随机端口；当本机存在 Antigravity `DevToolsActivePort` 时，仅向匹配的本地 Hub 页面通过独立 **Shadow DOM** 挂载极简浮层（静态构建强校验 **0 处 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval`**）。
- **SSH 远端 / 无 CDP / 手动关闭时优雅降级**：若检测不到本地 `DevToolsActivePort` 或设置了 `GIT_COCKPIT_DISABLE_NATIVE_BRIDGE=1`，CDP 桥接自动保持静默，所有功能仍可通过 Sidecar Aux Pane 与 MCP App 完整使用。

### 2. 权限与写操作安全边界
- **最小权限 Capability 租约**：原生页面操作严格绑定 `(targetId, mainFrameId, executionContextId, navGen, allowedRoots[])`，租约 35 秒心跳续期，页面导航或断开时自动撤销；`outside-of-project` / 空会话 / 远端会话默认零写权限。
- **高风险二次确认（60s 一次性 `confirmToken`）**：保护分支推送、丢弃更改、删 Stash、恢复快照、或检测到同一仓库存在正在运行中的活跃 Agent 会话（通过 Antigravity `ConversationService` 实查）时，均强制绑定目标状态、风险原因与真实对象 OID 后二次确认。
- **凭据脱敏与默认安全**：永不默认执行裸 `git push --force` 或 `--no-verify`；所有返回至界面的错误信息均自动脱敏 URL 密码、Bearer / GitHub / GitLab / CSRF 令牌；未跟踪文件预览与 Worktree 共享资产复制均执行逐级目录非软链校验与字节上限控制。

---

## 平台与 Forge 兼容状态

> [!NOTE]
> - **Linux**：全部 **115 / 115** 项单元与集成测试及 Antigravity 2.0 实机联调已验证通过。
> - **macOS / Windows / WSL2**：已完成路径、文件描述符（Windows 去除 `/dev/fd` 依赖）、`DevToolsActivePort` 与命令引用适配；尚未在真机完成端到端回归，欢迎提交 Issue 反馈。

---

## 开发与测试

```bash
# 全量构建（TypeScript 校验 + Sidecar UI + Native Overlay + MCP App + MCP Server）
pnpm run build

# 运行全量单进程回归测试（115 项）
pnpm test

# 生成纯净 Release .zip、SHA256SUMS 与 marketplace.json 并严格校验
pnpm run release

# 性能基准测试
pnpm run benchmark
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
