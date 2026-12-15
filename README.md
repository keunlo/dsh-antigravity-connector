# dsh-antigravity-connector

[![CI](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml)

**One MCP endpoint that lets Google Antigravity (or any MCP client) act as the planner and hand work to several local coding agents.**

Antigravity keeps the plan and verifies the result. This connector routes each task to the worker you choose:

| Worker id | Agent | How it is reached | Status |
|---|---|---|---|
| `dsh` | DeepSeek Harness | `dsh --profile headless --json` (native NDJSON) | **Live-tested** |
| `codex` | OpenAI Codex / ChatGPT | bundled ChatGPT Codex CLI or `codex` on PATH | **Live-tested** (incl. resume) |
| `hermes` | Hermes Agent | `hermes -z` CLI | **Live-tested** |
| `codebuddy` | WorkBuddy / CodeBuddy | WorkBuddy's bundled `codebuddy` CLI via Electron | Detected; CLI needs its own `/login` |
| `doubao` | Doubao (豆包) | community `doubao-cli` + signed-in desktop app | **Live-tested** (after `doubao cdp launch`) |
| `claude` | Claude Code | `claude` CLI | Adapter + parser tested; install the CLI |
| `gemini` | Gemini CLI | `gemini` CLI | Adapter + parser tested; **API key/Vertex only** (OAuth guard) |

Aliases: `gpt`/`chatgpt`/`openai` → codex, `workbuddy`/`wb` → codebuddy, `deepseek` → dsh, `claude-code` → claude, `google-gemini` → gemini, `hermes-agent` → hermes, `bytedance`/`豆包` → doubao.

- macOS, Windows, Linux; Node.js ≥ 18; zero runtime dependencies
- One process per run; task on stdin where the CLI supports it; NDJSON/JSON streams normalized into one result shape
- Sessions, async polling, cancellation, per-agent doctor
- Each agent keeps its **own login, model, tools and sandbox** — the connector never chooses a model or injects credentials
- One-command Antigravity registration with config backup
- Legacy `dsh_delegate` / `dsh_status` / `dsh_cancel` / `dsh_doctor` tools still work

```
Antigravity ── stdio MCP ──► dsh-connector
                                │ agent_delegate(agent=..., task=..., cwd=...)
          ┌─────────────────────┼─────────────────────┬──────────────┐
          ▼                     ▼                     ▼              ▼
    DeepSeek Harness       Codex / ChatGPT        WorkBuddy       Hermes / Doubao / Claude / Gemini
          └─────────────────────┴─────────────────────┴──────────────┘
                          final answer + session id back to Antigravity
```

## Requirements

1. **Node.js ≥ 18** (`node --version`).
2. **At least one worker CLI** installed and signed in. Run `agent_list` (or `node server.mjs --list-agents`) to see what this machine has; unavailable workers come with install/auth hints.
3. **DeepSeek Harness users**: the `headless` profile needs a provider. See [docs/providers.md](docs/providers.md).

## Quick start

```sh
git clone https://github.com/keunlo/dsh-antigravity-connector.git
cd dsh-antigravity-connector

# Register globally (all Antigravity projects)
node install.mjs

# Or only for one workspace
node install.mjs --workspace /path/to/repo

# Other MCP clients
node install.mjs --client claude-desktop
node install.mjs --client cursor
node install.mjs --client vscode --workspace /path/to/repo
```

Restart the MCP server:

**Customizations → Installed → MCP Servers → `dsh` → Restart** (or restart Antigravity).

Verify:

> Run `agent_list` and tell me which workers are available.

Or from a terminal:

```sh
node server.mjs --list-agents
```

## Tools

| Tool | What it does |
|---|---|
| `agent_list` | Show every worker: id, availability, version, install/auth hint, capabilities. `refresh: true` re-probes after you install a CLI. |
| `agent_delegate` | Route one task: `agent` (required; a worker id or `auto`), `task` (required), `cwd`, `session_id`, `permission_mode`, `add_dirs`, `model`, `idempotency_key`, `wait_seconds`. Blocks until done or the wait expires. |
| `agent_status` | Read a run by `run_id`: state, events, tool activity, final answer, `session_id`. |
| `agent_cancel` | Kill the worker process tree. |
| `agent_doctor` | Diagnose one worker (`agent: "codex"`) or all workers; `probe: true` checks Codex login, Doubao CDP, Gemini credentials; `refresh: true` clears cached detection. |
| `dsh_delegate`, `dsh_status`, `dsh_cancel`, `dsh_doctor` | Legacy aliases fixed to DeepSeek Harness. |

A completed run returns a normalized block:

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

Failures return `isError: true` plus the agent's reason, `error_kind` (`auth`, `quota_or_rate_limit`, `permission`, `config`, `context`, `timeout`, `spawn`, `crash`, `agent_error`), an actionable hint, and the stderr tail.

## Routing examples

Antigravity can decide like this:

> Use `agent_delegate` with `agent="codex"` to implement the React change, then `agent="dsh"` to run the full test suite. Give both the absolute repo path and ask them to report changed files and gate results. Verify with `git diff` yourself.

> Use `agent="doubao"` to research the latest API docs, then `agent="codex"` to apply the change.

> Use `agent="hermes"` for a second opinion on this failing test; don't let it edit files.

Rules that keep routing sane:

- One worker per task, one turn per call.
- Always pass an absolute `cwd`.
- Give a self-contained brief (goal, constraints, acceptance checks).
- Ask the worker what it changed and what it verified; then verify yourself.

## Auto routing

`agent: "auto"` lets the connector choose:

- research / docs / news / 调研 → `doubao`, `hermes`, `codex`
- review / audit / second opinion → `hermes`, `codex`, `dsh`
- implementation / fix / refactor → `codex`, `claude`, `codebuddy`, `dsh`
- tests / verification → `dsh`, `codex`, `claude`
- everything else → `codex`, `dsh`, `claude`, `hermes`, `doubao`

Unavailable workers are skipped. If a worker fails before doing any work with `spawn`, `auth`, `quota_or_rate_limit` or `config`, the connector tries the next candidate and reports the attempts:

```
=== ROUTER ===
auto: codex: failed (auth) -> claude: completed
chosen: claude
```

A failure after tool calls never falls back (the next worker could conflict with partial edits).

## Sessions

Pass back the returned `session_id` **with the same `cwd`**:

| Worker | Continuation |
|---|---|
| `dsh` | `--session-id` (cwd-scoped) |
| `codex` | `codex exec resume <thread_id>` |
| `codebuddy` / `claude` | `--resume <session_id>` |
| `doubao` | `doubao sessions send <conversationId>` |
| `hermes` | `--resume <session_id>` (the connector does not capture a new id) |
| `gemini` | not supported; omit `session_id` |

The connector rejects `session_id` when the adapter has no resume support.

## Permissions

`permission_mode` is normalized and mapped to each agent's own flags:

| Mode | Codex | Claude / CodeBuddy | Gemini | DSH | Hermes |
|---|---|---|---|---|---|
| `read-only` | `--sandbox read-only` | `--permission-mode plan` | `--approval-mode plan` | `--permission-mode read-only` | — |
| `workspace-write` (default for codex) | `--sandbox workspace-write` | `acceptEdits` | `auto_edit` | `workspace-write` | — |
| `danger-full-access` | `--sandbox danger-full-access` | `bypassPermissions` | `yolo` | `danger-full-access` | `--yolo` |
| `plan` | `--sandbox read-only` | `plan` | `plan` | `read-only` | — |
| `default` | workspace-write | agent default | agent default | agent default | — |

`approval_policy` is only used by DSH (headless has no approval UI). Passing it to another worker is rejected, not ignored.

The same honesty applies to the other per-worker options: `add_dirs` is supported by `dsh`, `claude`, `codebuddy` and `gemini`; `model` by every worker except DSH (configure its headless profile). Unsupported combinations fail with an explanation instead of silently dropping the option.

If `permission_mode` is omitted, the connector applies `workspace-write`; for Claude/CodeBuddy that is `acceptEdits`, for Gemini `auto_edit`.

Delegating to an agent grants the MCP client the ability to execute code on this machine. Treat the client as trusted code; use `DSH_CONNECTOR_ALLOWED_ROOTS` and `read-only` where possible.

## Long runs

Antigravity's default MCP timeout is 180 seconds. The installer writes `timeoutSeconds: 900`. For longer jobs:

```
agent_delegate(agent=..., task=..., wait_seconds=0)  -> run_id
agent_status(run_id=..., tail=10)                    -> poll
agent_cancel(run_id)                                 -> stop
```

`DSH_CONNECTOR_MAX_RUN_SECONDS` (default 3600) kills a run that exceeds the cap.
`DSH_CONNECTOR_MAX_CONCURRENT_RUNS` (default 4) rejects a new run when too many are live.

Run metadata is persisted under `DSH_CONNECTOR_STATE_DIR` (default `~/.dsh-connector/runs/`), so `agent_status` can still read a completed/failed run after the MCP server restarts. Runs that were live during a restart are reported as `lost` / `error_kind: connector_restart`.

Reusing `idempotency_key` returns the earlier run instead of spawning a duplicate worker.

Run metadata may contain whole final answers, so it is private: the state directory is created with mode `0700`, every run file is `0600`, and old files are pruned to `DSH_CONNECTOR_KEEP_RUNS`. `run_id` is validated (`run-` + 12 hex characters) and only resolved inside that directory — a forged id cannot read other files on the machine.

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `DSH_BIN` | auto | DeepSeek Harness executable / JS shim. |
| `DSH_APP` | auto | DSH desktop app directory for the Electron fallback. |
| `DSH_HOME` | `~/.dsh` | DSH home (profiles, credentials, sessions). |
| `CODEX_BIN` | auto | Codex CLI path (overrides the ChatGPT bundle / PATH). |
| `CODEBUDDY_BIN` | auto | CodeBuddy CLI path. |
| `CLAUDE_BIN` | auto | Claude Code CLI path. |
| `GEMINI_BIN` | auto | Gemini CLI path. |
| `HERMES_BIN` | auto | Hermes CLI path. |
| `DOUBAO_BIN` | auto | doubao CLI path. |
| `GEMINI_API_KEY` | — | AI Studio key for Gemini CLI; required by the connector's OAuth guard. |
| `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH` | unset | `1` bypasses the Gemini API-key guard; see docs/stability.md before using. |
| `DSH_CONNECTOR_DEFAULT_CWD` | process cwd | Default `cwd` when a call omits it. |
| `DSH_CONNECTOR_ALLOWED_ROOTS` | unrestricted | `:`/`;`-separated roots the `cwd`/`add_dirs` must stay inside. |
| `DSH_CONNECTOR_MAX_RUN_SECONDS` | `3600` | Hard cap per run. |
| `DSH_CONNECTOR_MAX_CONCURRENT_RUNS` | `4` | Reject new runs above this many live workers. |
| `DSH_CONNECTOR_STATE_DIR` | `~/.dsh-connector` | Run metadata for `agent_status` after restart (created `0700`). |
| `DSH_CONNECTOR_KEEP_RUNS` | `500` | How many run files to retain; older ones are pruned. |
| `DSH_CONNECTOR_ALLOW_DANGER` | unset | `1` permits `permission_mode: danger-full-access`; otherwise it is blocked. |

Per-agent task limits: `doubao` 8,000 chars (argv), `claude`/`codebuddy`/`gemini`/`hermes` 16,000 (argv), `dsh`/`codex` 200,000 (stdin). Longer briefs belong in a file in `cwd`.

## Platform notes

| | macOS | Windows | Linux |
|---|---|---|---|
| `dsh` | PATH, app command, Electron fallback | PATH, `dsh.cmd`, npm, Electron fallback | PATH or `npm i -g @deepseek-ai/dsh` |
| Codex | ChatGPT bundle or PATH | PATH / `npm i -g @openai/codex` | PATH / npm |
| WorkBuddy | bundle found automatically | PATH / `CODEBUDDY_BIN` | PATH / `CODEBUDDY_BIN` |
| Claude / Gemini | PATH / npm | PATH / npm (`%APPDATA%\npm`) | PATH / npm |
| Process control | POSIX process group | `taskkill /T /F` | POSIX process group |
| `.cmd` shims | — | `cmd /d /s /c` + verbatim quoting | — |

The connector is cross-platform; each **worker** still needs its own CLI to exist on that machine. macOS app bundles are auto-detected; elsewhere install the CLI or set the `*_BIN` variable.

## Stability and account safety

See [docs/stability.md](docs/stability.md). Short version: DSH/Codex/Hermes are live-tested; Claude/Gemini are parser-tested but not live here; WorkBuddy needs its own CLI login; Doubao and WorkBuddy are community/desktop bridges.

**Gemini:** Google prohibits third-party tools piggybacking Gemini CLI OAuth. Use `GEMINI_API_KEY` (AI Studio) or Vertex credentials. The connector refuses Gemini without them unless `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1`.

## Agent setup and auth

See [docs/workers.md](docs/workers.md) for per-agent detection, login, session and caveat notes. DeepSeek Harness provider setup is in [docs/providers.md](docs/providers.md).

## Why a separate process

The connector does not attach to the desktop app window you have open. DSH's desktop web API is internal and version-specific; Codex, WorkBuddy, Claude and Doubao expose CLI or local-runtime surfaces instead. Each delegated run is a child process sharing the same install and config, so your open windows are not interrupted.

## Limitations

- **Not every worker is live-tested on every OS.** The routing layer and parsers are covered by CI on Ubuntu/macOS/Windows; the CLIs themselves must be installed and authenticated.
- **GUI-only apps need their CLI bridge.** Doubao needs `doubao cdp launch` and the app signed in; WorkBuddy's CLI has a separate login from the app.
- **One turn per call.** Use `session_id` where supported; don't reuse a live session concurrently.
- **Event detail varies.** DSH and Codex expose rich streams; plain-text agents (Hermes) report only the final answer.
- **Security.** A delegated worker can run code and edit files; scope it with permissions and allowed roots.

## Verification

`docs/verification.md` records what was live-tested, on which versions and dates, versus what is covered only by stub tests.

## Development

```sh
npm test
```

The suite uses stub CLIs (no model calls): MCP lifecycle, DSH, Codex + resume, WorkBuddy, Claude, Gemini, Hermes, Doubao, errors, task limits, installer merge/idempotency/remove/invalid JSON.

110 checks in total, including `test/hardening.test.mjs` (run_id validation, private state, retention, option rejection, protocol negotiation, redaction). GitHub Actions runs the same suite on Ubuntu, macOS, and Windows with Node 18/20/22/24.

## License

MIT — see [LICENSE](LICENSE).
