[![CI](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml)

# dsh-antigravity-connector

让 **Google Antigravity**（或任何 MCP 客户端）当总指挥，把活交给本机的 **DeepSeek Harness（DSH）** 干。

- macOS / Windows / Linux 通用；Node.js ≥ 18；零运行时依赖
- 每个任务起一个 `dsh --profile headless --json` 进程：任务走 stdin，NDJSON 事件回传，`session_id` 续接多轮
- 4 个工具：`dsh_delegate`、`dsh_status`、`dsh_cancel`、`dsh_doctor`
- 一条命令注册到 Antigravity；合并配置、自动备份，不动其他 MCP 服务
- 用你已装的 DSH，以及它 `headless` profile 里的 provider / model / 凭据；连接器本身不选模型

```
Antigravity ── stdio MCP ──► dsh-connector (Node)
                                  │ spawn
                                  ▼
              dsh --profile headless --json --session-id …  -
                                  │ NDJSON: session / status / text / tool_call / final
                                  ▼
                     Antigravity 自己验收 diff / 测试
```

它**不会**接管你正开着的桌面窗口。DSH 桌面版的 HTTP/Web 面是内部接口，跨版本不稳；这里是用同一份安装、同一个 profile 配置起的后台 headless worker。原因见[为什么是独立进程](#为什么是独立进程)。

## 前置

1. **DeepSeek Harness**：
   - 桌面版（macOS/Windows），并在应用菜单里安装 `dsh` 命令，**或**
   - npm CLI：`npm install -g @deepseek-ai/dsh`
2. **Node.js ≥ 18**（`node --version`）。
3. **给 `headless` profile 配好模型/凭据**。连接器不负责配 provider；如果 `dsh headless "hi"` 报 `MISSING_CREDENTIAL`，看 [docs/providers.md](docs/providers.md)。

## 快速开始

```sh
git clone https://github.com/keunlo/dsh-antigravity-connector.git
cd dsh-antigravity-connector

# 全局注册（所有 Antigravity 项目）
node install.mjs

# 或只给某个工作区注册
node install.mjs --workspace /path/to/repo
```

Windows 同样用 `node install.mjs`；安装器会自动解析并转义路径。不需要 `npm install`。

然后在 Antigravity 里重载：

**Customizations → Installed → MCP Servers → `dsh` → Restart**（或重启 App）。

让 Antigravity 跑一次 `dsh_doctor`，或在终端：

```sh
node server.mjs --doctor
```

看到 `dsh.found: true`、`dsh.version`，以及 `credential_store` 或 `deepseek_env` 为 true 即可。

## 手动配置

打印本机适用的条目：

```sh
node server.mjs --print-config
```

示例（Antigravity 支持 `timeoutSeconds` 和逐工具 `eager`）：

```json
{
  "mcpServers": {
    "dsh": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/abs/path/dsh-antigravity-connector/server.mjs"],
      "timeoutSeconds": 900,
      "tools": {
        "dsh_delegate": { "eager": true },
        "dsh_status": { "eager": true },
        "dsh_cancel": { "eager": true },
        "dsh_doctor": { "eager": true }
      }
    }
  }
}
```

配置位置：

| 范围 | 路径 |
|---|---|
| 全局 | `~/.gemini/config/mcp_config.json`（Windows：`%USERPROFILE%\.gemini\config\mcp_config.json`） |
| 工作区 | `<workspace>/.agents/mcp_config.json` |

`node install.mjs --remove` 删除条目，并保留上一版备份。

## 工具

| 工具 | 作用 |
|---|---|
| `dsh_delegate` | 提交一个 DSH turn。参数：`task`（必填）、`cwd`（仓库绝对路径，强烈建议传）、`session_id`、`permission_mode`、`approval_policy`（`ask`/`never`）、`add_dirs`、`wait_seconds`（默认 240；0 = 立即返回） |
| `dsh_status` | 按 `run_id` 查状态、近期事件、工具调用、最终答复、`session_id` |
| `dsh_cancel` | 杀掉整棵 DSH 进程树 |
| `dsh_doctor` | 环境诊断：dsh 路径/版本、profile、凭据来源、平台、安全限制 |

完成时返回：

```
status: completed
run_id: run-...
session_id: session-...
cwd: /abs/repo
duration: 6.9s
exit_code: 0
tool_calls: 2 (write x1, bash x1)
reason: completed
recent_tool_calls:
  - write: {"file_path":"proof.txt","content":"OK"}
  ...

=== FINAL ===
DONE
```

失败会返回 `isError: true`，并带 `reason`、DSH 报错和 stderr 尾部。

### 长任务

Antigravity 默认 MCP 调用超时 180 秒，安装器写入 `timeoutSeconds: 900`。更长的任务：

```
dsh_delegate(task=..., wait_seconds=0)   -> 立刻返回 run_id
dsh_status(run_id=..., tail=10)          -> 轮询
```

`DSH_CONNECTOR_MAX_RUN_SECONDS`（默认 3600）会强杀超限任务。

### 会话续接

把返回的 `session_id` 传回来，**`cwd` 必须与第一次相同**（DSH 会话按工作目录归属）：

```
dsh_delegate(task="继续修刚才的测试失败，别改其他文件",
             session_id="session-...", cwd="/abs/repo")
```

运行记录在内存里；Antigravity 或连接器重启后，重新 `dsh_delegate` 即可，磁盘上的会话日志仍在。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `DSH_BIN` | 自动 | `dsh` 的路径/命令名。指向 `.js`/`.mjs` 时按 `node <file>` 启动（方便测试）。 |
| `DSH_APP` | 自动 | 桌面版安装目录，用于 Electron-as-Node 回退。 |
| `DSH_HOME` | `~/.dsh` | Harness home（profiles、sessions、凭据）。 |
| `DSH_CONNECTOR_DEFAULT_CWD` | 进程 cwd | 工具调用省略 `cwd` 时的默认目录。 |
| `DSH_CONNECTOR_ALLOWED_ROOTS` | 不限制 | `:`/`;` 分隔的根目录；`cwd` 和 `add_dirs` 必须落在其中。 |
| `DSH_CONNECTOR_MAX_RUN_SECONDS` | `3600` | 单个任务硬超时。 |

写进 MCP 条目的 `env`，或写进 Antigravity 继承的环境。

### `dsh` 查找顺序

1. `DSH_BIN`
2. `PATH` 里的 `dsh`
3. 常见位置（`/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin`、`%APPDATA%\npm` 等）
4. 桌面版回退：用 App 的 Electron 二进制加 `ELECTRON_RUN_AS_NODE=1` 跑内置 CLI（macOS `Contents/Resources/app.asar/...`，Windows/Linux `resources\app.asar\...`）

## 平台差异

| | macOS | Windows | Linux |
|---|---|---|---|
| `dsh` | PATH / 应用菜单命令 / Electron 回退 | PATH / `dsh.cmd` / npm 全局 / Electron 回退 | PATH 或 npm 全局（`npm i -g @deepseek-ai/dsh`） |
| 进程控制 | POSIX 进程组（`SIGTERM` → `SIGKILL`） | `taskkill /pid <pid> /T /F` | POSIX 进程组 |
| `.cmd` shim | 无 | `cmd /d /s /c` + verbatim 引号 | 无 |
| Node 路径 | 优先稳定软链（`/opt/homebrew/bin/node` 等） | `node.exe` 路径 | `node` 路径 |

## 为什么是独立进程

桌面版的 HTTP/Web 服务是内部接口（cookie/token 鉴权、路由非公开），且跨版本会变；让别的 agent 直接驱动你开着的窗口很脆。这个连接器起一个**后台 headless worker**，共享同一份安装、同一个 `DSH_HOME`、同一个 profile 里的 provider/model/凭据；你的桌面会话不受打扰。

如果你一定要任务出现在桌面窗口里，那是另一套不受支持的集成。

## 安全

把任务交给 DSH，等于把本机代码执行和文件修改权交给 MCP 客户端。只接你信得过的客户端。

- 用 `DSH_CONNECTOR_ALLOWED_ROOTS` 限定目录。
- 调研用 `permission_mode: "read-only"`，改动用 `workspace-write`。
- DSH 自己的沙箱和审批规则仍然生效，连接器不会绕过。
- Antigravity 的 `mcp(dsh/*)` 权限规则决定哪些工具免确认。

## 已知限制

- **没有实时 UI**：headless 只有事件流，用 `dsh_status` 跟进度。
- **一次调用一个 turn**：多轮靠 `session_id`；不要并发复用同一会话。
- **事件是投影**：`--json` 对长字符串有 8 KiB 截断，最终答复不截断。
- **运行记录在内存**：连接器重启后 `dsh_status` 看不到旧 run。
- **provider 由 DSH 配置**：连接器不注入模型或 key。

## 排错

| 现象 | 处理 |
|---|---|
| `dsh.found: false` | 装 `dsh`（应用菜单或 npm），或设 `DSH_BIN`。Linux：`npm install -g @deepseek-ai/dsh`。 |
| `MISSING_CREDENTIAL` / `no API key` | 配好 headless profile 的 provider：[docs/providers.md](docs/providers.md)。 |
| Antigravity 里没有工具 | 在 **Customizations → Installed → MCP Servers** 重启；用 `node server.mjs --print-config` 检查 JSON。 |
| `Unknown run_id` | 连接器重启过，重新 `dsh_delegate`。 |
| Windows 找不到 dsh | `DSH_BIN` 指向 `...\dsh.cmd`；连接器会用 `cmd /c` 启动。 |
| 工具调用超时 | 用 `wait_seconds: 0` + `dsh_status`，并提高 `timeoutSeconds`。 |

## 开发

```sh
npm test
```

测试用假 `dsh`（不调模型），覆盖：MCP 握手、delegate、会话续接、异步轮询、取消、失败透传、坏路径、doctor，以及安装器合并/幂等/删除/坏 JSON。

GitHub Actions 在 Ubuntu、macOS、Windows 上以 Node 18/22/24 跑同一套测试。

## License

MIT，见 [LICENSE](LICENSE)。
