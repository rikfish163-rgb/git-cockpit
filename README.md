<div align="center">
  <img src="assets/logo.svg" alt="Git Cockpit Logo" width="72" height="72" />
  <h1>Git Cockpit</h1>
  <p>
    <strong>Antigravity 2.0 原生 Git 工作台：看清代码改动，切换分支与 Worktree，一键提交、推送并创建 PR。</strong><br/>
    极简单色原生嵌入 · 毫秒级实时刷新 · 零 <code>node_modules</code> 独立运行
  </p>

  <p>
    <a href="https://github.com/rikfish163-rgb/git-cockpit/releases"><img src="https://img.shields.io/badge/version-1.0.0-111827?style=flat-square" alt="Version 1.0.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111827?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.0-111827?style=flat-square" alt="Antigravity 2.0" />
    <img src="https://img.shields.io/badge/tests-115%20passing-1f6f54?style=flat-square" alt="115 Tests Passing" />
    <img src="https://img.shields.io/badge/runtime-0%20deps-111827?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#性能实测">性能实测</a> ·
    <a href="#安装与卸载">安装与卸载</a> ·
    <a href="#安全与隐私边界">安全与隐私</a> ·
    <a href="#开源协议">MIT 协议</a>
  </p>
</div>

---

## 界面预览

### 概览 3 行工作台 & 底部输入栏分支胶囊

仅在打开「概览」且当前会话绑定 Git 仓库时显示，无常驻悬浮条；语义色仅用于 Diff 增删行数（`+N / -M`）。

![Git Cockpit 概览与分支胶囊](docs/assets/preview-overview.svg)

### 侧滑全功能工作台（Diff / Worktree / PR & CI / 图谱与快照）

单行提交输入 + 一键生成文案；支持工作区 / 已暂存 / 对比 Base 自动切换、Hunk 级操作与断点续传。

![Git Cockpit 侧滑工作台](docs/assets/preview-drawer.svg)

---

## 核心功能

- **原生深度集成**：右侧「概览」3 行紧凑列表 + 底部输入栏分支胶囊 + 侧滑抽屉，同时提供官方 Sidecar 辅助窗格与 MCP App 全局视图。
- **一键提交、推送与建 PR**：本地自动生成 Commit / PR 文案；支持「提交 / 提交并推送 / 建 PR」三模式；保护分支自动派生特性分支；推送或建 PR 中断后可 **继续上次 Ship**。
- **分支与隔离 Worktree**：工作区有未提交改动时，切分支一键三选一（Auto-Stash 精确回滚 / 隔离 Worktree 打开 / 携带修改切换）；支持安全复制 `.env` 等忽略文件。
- **Hunk 级 Diff 与非破坏性快照**：支持按片段 Stage / Unstage / Discard（SHA-256 防并发漂移，兼容 `diff.noprefix=true`）；独立快照完整保留未跟踪文件与暂存状态，不污染 Stash。
- **多平台 Git 托管兼容**：支持 GitHub（`gh`）、GitLab（`glab` + Push Options）、Gitee、Bitbucket、Azure DevOps、Gitea/Forgejo、`~/.ssh/config` 别名及自建域名。

---

## 性能实测

本地中型 Git 仓库 5 轮均值对比：

| 指标 | 实测耗时 | 说明 |
|---|---:|---|
| 传统串行 10 条 `git` 命令 | `17.40 ms` | 基线 |
| **原生摘要（含实时 `+N/-M`）** | **`6.59 ms`** | 负载 `1,172 bytes`（< 32 KiB 预算） |
| 并行冷快照（`--no-optional-locks`） | `11.47 ms` | 1.5× 提速 |
| **SWR / ETag 热快照命中** | **`0.058 ms`** | **299× 提速** |
| 本地 Commit / PR 文案生成 | `14.01 ms` | 免 LLM 等待 |

---

## 安装与卸载

**前置要求**：Antigravity 2.0、Git >= 2.23（可选 `gh` / `glab`）。

### 方式一：下载 Release 纯净包（推荐）

```bash
# 1. 从 GitHub Releases 下载 git-cockpit.zip 后解压到插件目录
mkdir -p ~/.gemini/config/plugins/git-cockpit
unzip -o git-cockpit.zip -d ~/.gemini/config/plugins/git-cockpit

# 2. 校验并启用
agy plugin validate --strict ~/.gemini/config/plugins/git-cockpit
agy plugin enable git-cockpit
```

> [!TIP]
> 如 Antigravity 正在运行，在 **Customizations → Git Cockpit** 关闭再重新打开开关即可热重载生效。

### 方式二：通过 `marketplace.json` 校验订阅

```bash
agy plugin validate --strict https://raw.githubusercontent.com/rikfish163-rgb/git-cockpit/main/marketplace.json
```

### 方式三：源码构建安装

```bash
git clone https://github.com/rikfish163-rgb/git-cockpit.git
cd git-cockpit && pnpm install && node scripts/install.mjs
```

### 卸载

```bash
agy plugin disable git-cockpit
rm -rf ~/.gemini/config/plugins/git-cockpit
```

---

## 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `GIT_COCKPIT_DISABLE_NATIVE_BRIDGE` | 未设置（开启） | 设为 `1` 关闭原生界面嵌入，仅保留 Sidecar 辅助窗格与 MCP App |
| `GIT_COCKPIT_DATA_DIR` | `~/.gemini/antigravity/plugin_data/git-cockpit` | 自定义配置与断点日志目录 |
| `ANTIGRAVITY_CDP_PORT_FILE` | 自动探测 | 自定义本地 `DevToolsActivePort` 路径 |

---

## 安全与隐私边界

> [!IMPORTANT]
> **纯本地运行、零遥测、零云端中转**，不修改 Antigravity 安装目录、`app.asar` 或 `config.json`。

- **原生嵌入机制（可关闭）**：Sidecar 仅监听 `127.0.0.1` 随机端口，通过本地 `DevToolsActivePort` 向 Hub 页面以独立 **Shadow DOM** 注入浮层（静态检查 0 处 `innerHTML` / `eval`）。SSH 远端或设 `GIT_COCKPIT_DISABLE_NATIVE_BRIDGE=1` 时自动静默降级。
- **最小权限与二次确认**：原生操作绑定会话工作区与 35s 租约，非项目会话零写权限；保护分支推送、丢弃更改、删 Stash 或检测到同仓存在运行中 Agent 时强制 60s 一次性确认。
- **凭据脱敏**：从不默认执行 `git push --force` 或 `--no-verify`；所有返回至界面的错误信息自动脱敏密码与 Token。

---

## 平台兼容与开发

> [!NOTE]
> **Linux** 已通过全部 **115 / 115** 项测试与实机验证；**macOS / Windows / WSL2** 已完成路径与命令适配，欢迎真机反馈。

```bash
pnpm run build     # 构建全部产物
pnpm test          # 运行 115 项回归测试
pnpm run release   # 生成纯净 zip、SHA256SUMS 与 marketplace.json
```

---

## 开源协议

基于 [MIT License](LICENSE) 开源。
