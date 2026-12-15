# dsh-antigravity-connector

[![CI](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml)

**一个 MCP 入口，让 Google Antigravity（或任何 MCP 客户端）当总指挥，把活分给本机多个 coding agent。**

Antigravity 负责规划与验收，连接器负责把任务路由给你选的 worker：

| Worker | 智能体 | 接入方式 | 状态 |
|---|---|---|---|
| `dsh` | DeepSeek Harness | `dsh --profile headless --json`（原生 NDJSON） | **实机验证** |
| `codex` | OpenAI Codex / ChatGPT | ChatGPT 内置 Codex CLI 或 PATH 里的 `codex` | **实机验证**（含续会话） |
| `hermes` | Hermes Agent | `hermes -z` CLI | **实机验证** |
| `codebuddy` | WorkBuddy / CodeBuddy | WorkBuddy 内置 `codebuddy` CLI（Electron 启动） | 已探测；CLI 需自己 `/login` |
| `doubao` | 豆包 | 社区 `doubao-cli` + 已登录桌面端 | **实机验证**（`doubao cdp launch` 后） |
| `claude` | Claude Code | `claude` CLI | 适配器/解析器已测；装 CLI 即用 |
| `gemini` | Gemini CLI | `gemini` CLI | 适配器/解析器已测；**只能用 API key/Vertex**（OAuth 有守卫） |

别名：`gpt`/`chatgpt`/`openai` → codex，`workbuddy`/`wb` → codebuddy，`deepseek` → dsh，`claude-code` → claude，`google-gemini` → gemini，`hermes-agent` → hermes，`bytedance`/`豆包` → doubao。

- macOS / Windows / Linux；Node.js ≥ 18；零运行时依赖
- 每个任务一个进程；能走 stdin 的走 stdin；各家 JSON 流统一成同一种结果
- 会话续接、异步轮询、取消、逐 agent 诊断
- 每个 agent **保留自己的登录、模型、工具和沙箱**——连接器不选模型、不注入凭据
- 一条命令注册到 Antigravity，自动备份配置
- 旧的 `dsh_delegate` / `dsh_status` / `dsh_cancel` / `dsh_doctor` 仍然可用

```
Antigravity ── stdio MCP ──► dsh-connector
                                │ agent_delegate(agent=..., task=..., cwd=...)
          ┌─────────────────────┼─────────────────────┬──────────────┐
          ▼                     ▼                     ▼              ▼
    DeepSeek Harness       Codex / ChatGPT        WorkBuddy       Hermes / Doubao / Claude / Gemini
          └─────────────────────┴─────────────────────┴──────────────┘
                          最终答复 + session id 回给 Antigravity
```

## 前置

1. **Node.js ≥ 18**。
2. **至少一个 worker CLI** 已安装并登录。用 `agent_list`（或 `node server.mjs --list-agents`）看本机有哪些；没装的会带安装/登录提示。
3. **DeepSeek Harness 用户**：`headless` profile 要配好 provider，见 [docs/providers.md](docs/providers.md)。

## 快速开始

```sh
git clone https://github.com/keunlo/dsh-antigravity-connector.git
cd dsh-antigravity-connector

# 全局注册
node install.mjs

# 或只给某个工作区
node install.mjs --workspace /path/to/repo

# 其它 MCP 客户端
node install.mjs --client claude-desktop
node install.mjs --client cursor
node install.mjs --client vscode --workspace /path/to/repo
```

在 Antigravity 里重载：**Customizations → Installed → MCP Servers → `dsh` → Restart**。

验证：

> 跑 `agent_list`，告诉我哪些 worker 可用。

或终端：

```sh
node server.mjs --list-agents
```

## 工具

| 工具 | 作用 |
|---|---|
| `agent_list` | 列出所有 worker：id、可用性、版本、安装/登录提示、能力；`refresh: true` 重新探测（装完 CLI 后用） |
| `agent_delegate` | 路由一个任务：`agent`（必填；worker id 或 `auto`）、`task`（必填）、`cwd`、`session_id`、`permission_mode`、`add_dirs`、`model`、`idempotency_key`、`wait_seconds` |
| `agent_status` | 按 `run_id` 查状态、事件、工具调用、最终答复、`session_id` |
| `agent_cancel` | 杀掉 worker 进程树 |
| `agent_doctor` | 诊断一个 worker（`agent: "codex"`）或全部；`probe: true` 查 Codex 登录、豆包 CDP、Gemini 凭据；`refresh: true` 清缓存重探 |
| `dsh_*` | 旧的 DeepSeek Harness 专用别名，仍然可用 |

完成时返回统一格式：

```
status: completed
run_id: run-...
agent: OpenAI Codex / ChatGPT (codex)
session_id: 01a2...
cwd: /abs/repo
duration: 15.0s
exit_code: 0
tool_calls: 1 (command x1)
reason: completed

=== FINAL ===
DONE
```

失败返回 `isError: true`，并带 agent 的 reason、`error_kind`（`auth`、`quota_or_rate_limit`、`permission`、`config`、`context`、`timeout`、`spawn`、`crash`、`agent_error`）、可执行提示和 stderr 尾部。

## 路由示例

可以这样指挥 Antigravity：

> 用 `agent_delegate`，`agent="codex"` 改前端；再用 `agent="dsh"` 跑全量测试。都给绝对仓库路径，并要求它们汇报改了哪些文件、跑了哪些 gate。最后你自己 `git diff` 验收。

> `agent="doubao"` 查最新 API 文档，`agent="codex"` 落地改动。

> `agent="hermes"` 对这条失败测试给第二意见，不许改文件。

建议：

- 一个任务一个 worker，一次调用一个 turn。
- 永远传绝对 `cwd`。
- 给完整 brief（目标、约束、验收标准）。
- 让 worker 汇报改了什么、验了什么，然后你自己复核。

## 自动路由

`agent: "auto"` 让连接器自己挑：

- 调研 / 文档 / 新闻 / 查资料 → `doubao`、`hermes`、`codex`
- 审查 / 复盘 / 第二意见 → `hermes`、`codex`、`dsh`
- 实现 / 修复 / 重构 → `codex`、`claude`、`codebuddy`、`dsh`
- 测试 / 校验 → `dsh`、`codex`、`claude`
- 其它 → `codex`、`dsh`、`claude`、`hermes`、`doubao`

不可用的 worker 会跳过。如果 worker 在**动手之前**以 `spawn`、`auth`、`quota_or_rate_limit`、`config` 失败，连接器会换下一个，并报告尝试过程：

```
=== ROUTER ===
auto: codex: failed (auth) -> claude: completed
chosen: claude
```

已经开始调用工具后才失败，不会自动回退——下一个 worker 可能和半成品改动冲突。

## 会话续接

把返回的 `session_id` 原样传回，**`cwd` 保持一致**：

| Worker | 续接方式 |
|---|---|
| `dsh` | `--session-id`（按 cwd 归属） |
| `codex` | `codex exec resume <thread_id>` |
| `codebuddy` / `claude` | `--resume <session_id>` |
| `doubao` | `doubao sessions send <conversationId>` |
| `hermes` | `--resume <session_id>`（连接器不会捕获新 id） |
| `gemini` | 不支持，别传 `session_id` |

适配器不支持续接时，连接器会直接拒绝 `session_id`。

## 权限

`permission_mode` 会映射到各家自己的参数：

| 模式 | Codex | Claude / CodeBuddy | Gemini | DSH | Hermes |
|---|---|---|---|---|---|
| `read-only` | `--sandbox read-only` | `--permission-mode plan` | `--approval-mode plan` | `read-only` | — |
| `workspace-write`（codex 默认） | `--sandbox workspace-write` | `acceptEdits` | `auto_edit` | `workspace-write` | — |
| `danger-full-access` | `--sandbox danger-full-access` | `bypassPermissions` | `yolo` | `danger-full-access` | `--yolo` |
| `plan` | `--sandbox read-only` | `plan` | `plan` | `read-only` | — |
| `default` | workspace-write | agent 默认 | agent 默认 | agent 默认 | — |

`approval_policy` 只对 DSH 生效（headless 没有审批 UI）；传给其它 worker 会直接报错，而不是被静默忽略。

其它选项同理：`add_dirs` 只有 `dsh`/`claude`/`codebuddy`/`gemini` 支持；`model` 除 DSH 外都支持（DSH 请在 headless profile 里配）。不支持的组合会明确报错，不会假装生效。

省略 `permission_mode` 时按 `workspace-write` 处理：Claude/CodeBuddy 映射为 `acceptEdits`，Gemini 映射为 `auto_edit`。

把任务交给 worker 等于把本机代码执行权交给 MCP 客户端。只接可信客户端，并能用 `DSH_CONNECTOR_ALLOWED_ROOTS` / `read-only` 就尽量用。

## 长任务

Antigravity 默认 180 秒超时，安装器写入 `timeoutSeconds: 900`。更长：

```
agent_delegate(agent=..., task=..., wait_seconds=0)  -> run_id
agent_status(run_id=..., tail=10)                    -> 轮询
agent_cancel(run_id)                                 -> 停止
```

`DSH_CONNECTOR_MAX_RUN_SECONDS`（默认 3600）会强杀超时任务。
`DSH_CONNECTOR_MAX_CONCURRENT_RUNS`（默认 4）在并发过多时拒绝新任务。

运行元数据会写到 `DSH_CONNECTOR_STATE_DIR`（默认 `~/.dsh-connector/runs/`），所以 MCP 服务重启后 `agent_status` 仍能查已完成/失败的任务；重启时还在跑的任务标记为 `lost` / `error_kind: connector_restart`。

重复使用 `idempotency_key` 会直接返回之前那次运行，不会重复起 worker。

运行元数据里可能含完整最终答复，所以按私密数据处理：状态目录 `0700`、每个文件 `0600`，并按 `DSH_CONNECTOR_KEEP_RUNS` 清理旧文件。`run_id` 会校验格式（`run-` + 12 位十六进制）且只在状态目录内解析——伪造的 id 读不到机器上其它文件。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `DSH_BIN` | 自动 | DeepSeek Harness 可执行文件 / JS shim |
| `DSH_APP` | 自动 | DSH 桌面版目录（Electron 回退） |
| `DSH_HOME` | `~/.dsh` | DSH home（profiles、凭据、会话） |
| `CODEX_BIN` | 自动 | Codex CLI 路径（覆盖 ChatGPT 内置/PATH） |
| `CODEBUDDY_BIN` | 自动 | CodeBuddy CLI 路径 |
| `CLAUDE_BIN` | 自动 | Claude Code CLI 路径 |
| `GEMINI_BIN` | 自动 | Gemini CLI 路径 |
| `HERMES_BIN` | 自动 | Hermes CLI 路径 |
| `DOUBAO_BIN` | 自动 | doubao CLI 路径 |
| `GEMINI_API_KEY` | — | Gemini CLI 的 AI Studio key；OAuth 守卫需要 |
| `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH` | 未设 | 设为 `1` 绕过 Gemini API key 守卫（先看 docs/stability.md） |
| `DSH_CONNECTOR_DEFAULT_CWD` | 进程 cwd | 省略 `cwd` 时的默认目录 |
| `DSH_CONNECTOR_ALLOWED_ROOTS` | 不限制 | `:`/`;` 分隔的允许根目录 |
| `DSH_CONNECTOR_MAX_RUN_SECONDS` | `3600` | 单个任务硬超时 |
| `DSH_CONNECTOR_MAX_CONCURRENT_RUNS` | `4` | 超过这个并发数就拒绝新任务 |
| `DSH_CONNECTOR_STATE_DIR` | `~/.dsh-connector` | 运行元数据，供重启后 `agent_status` 查询（目录 `0700`） |
| `DSH_CONNECTOR_KEEP_RUNS` | `500` | 保留多少个运行记录文件，超出自动清理 |
| `DSH_CONNECTOR_ALLOW_DANGER` | 未设 | 设为 `1` 才允许 `danger-full-access`，否则直接拒绝 |

单任务长度限制：`doubao` 8,000 字符（argv），`claude`/`codebuddy`/`gemini`/`hermes` 16,000，`dsh`/`codex` 200,000（stdin）。更长的 brief 写进 `cwd` 里的文件。

## 平台说明

| | macOS | Windows | Linux |
|---|---|---|---|
| `dsh` | PATH / 应用命令 / Electron 回退 | PATH / `dsh.cmd` / npm / Electron 回退 | PATH 或 `npm i -g @deepseek-ai/dsh` |
| Codex | ChatGPT 内置或 PATH | PATH / `npm i -g @openai/codex` | PATH / npm |
| WorkBuddy | 自动探测 App 包 | PATH / `CODEBUDDY_BIN` | PATH / `CODEBUDDY_BIN` |
| Claude / Gemini | PATH / npm | PATH / npm | PATH / npm |
| 进程控制 | POSIX 进程组 | `taskkill /T /F` | POSIX 进程组 |
| `.cmd` shim | — | `cmd /d /s /c` + verbatim 引号 | — |

连接器本身跨平台；每个 **worker** 仍需要在对应机器上安装 CLI。macOS 的 App 包会自动探测，其它系统装 CLI 或设 `*_BIN`。

## 稳定性与账号安全

详见 [docs/stability.md](docs/stability.md)。一句话：DSH/Codex/Hermes 实机验证；Claude/Gemini 只测了解析器；WorkBuddy 需要 CLI 自己登录；豆包/WorkBuddy 属社区/桌面桥接。

**Gemini**：Google 明确禁止第三方工具借 Gemini CLI 的 OAuth 访问服务。请用 `GEMINI_API_KEY`（AI Studio）或 Vertex 凭据；没有时连接器会拒绝运行 Gemini，除非设 `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1`。

## Agent 配置与登录

逐家的探测、登录、会话和注意事项见 [docs/workers.md](docs/workers.md)；DeepSeek Harness 的 provider 配置见 [docs/providers.md](docs/providers.md)。

## 为什么是独立进程

连接器不会接管你开着的桌面窗口。DSH 桌面版的 Web API 是内部接口且随版本变化；Codex、WorkBuddy、Claude、豆包各有 CLI 或本地运行时接口。每次委派都是子进程，共享同一份安装和配置，不打断你正在用的窗口。

## 限制

- **不是每个 worker 都在每个系统上实机验证过**。路由层和解析器在 Ubuntu/macOS/Windows 上跑 CI；CLI 本身需要你安装并登录。
- **纯 GUI 应用需要 CLI 桥**：豆包要 `doubao cdp launch` 且桌面端已登录；WorkBuddy 的 CLI 登录和 App 登录是分开的。
- **一次调用一个 turn**；支持续接的用 `session_id`，不要并发复用同一会话。
- **事件详细度不同**：DSH/Codex 有丰富事件流，Hermes 纯文本只有最终答复。
- **安全**：worker 能执行代码、改文件；用权限和允许根目录收边界。

## 验证

`docs/verification.md` 记录了哪些 worker 在什么版本/日期实机验证过，哪些只有 stub 测试。

## 开发

```sh
npm test
```

测试用假 CLI（不调模型）：MCP 生命周期、DSH、Codex + 续接、WorkBuddy、Claude、Gemini、Hermes、Doubao、错误、长度限制、安装器合并/幂等/删除/坏 JSON。

共 110 项检查，其中 `test/hardening.test.mjs` 覆盖 run_id 校验、状态目录权限、保留策略、选项拒绝、协议协商和脱敏。GitHub Actions 在 Ubuntu、macOS、Windows 上以 Node 18/20/22/24 跑同一套测试。

## License

MIT，见 [LICENSE](LICENSE)。
