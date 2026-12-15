[![CI](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/keunlo/dsh-antigravity-connector/actions/workflows/ci.yml)

# dsh-antigravity-connector

An MCP stdio bridge that lets **Google Antigravity** (or any MCP client) act as the planner while a local **DeepSeek Harness (DSH)** agent does the work.

- macOS, Windows, and Linux; Node.js ≥ 18; zero runtime dependencies
- One `dsh --profile headless --json` process per run: task on stdin, newline-delimited events out, `session_id` for follow-up turns
- Four tools: `dsh_delegate`, `dsh_status`, `dsh_cancel`, `dsh_doctor`
- One-command registration with Antigravity, merge-safe and backed up
- Uses the DSH you already installed and the provider/model/credentials configured for its `headless` profile — the connector never picks a model

```
Antigravity ── stdio MCP ──► dsh-connector (Node)
                                  │ spawn
                                  ▼
              dsh --profile headless --json --session-id …  -
                                  │ NDJSON: session / status / text / tool_call / final
                                  ▼
                     Antigravity verifies the result (diff, tests)
```

The connector does **not** attach to the desktop app window you have open. DSH's desktop web API is internal and version-specific; this runs a separate headless worker against the same installation and profile settings. See [Why a separate process](#why-a-separate-process).

## Requirements

1. **DeepSeek Harness** on the machine:
   - Desktop app (macOS/Windows), with the `dsh` command installed from the app menu, **or**
   - The CLI from npm: `npm install -g @deepseek-ai/dsh`
2. **Node.js ≥ 18** (`node --version`).
3. A model provider configured for the **`headless`** profile. The connector does not configure providers. If `dsh headless "hi"` fails with `MISSING_CREDENTIAL`, read [docs/providers.md](docs/providers.md).

## Quick start

```sh
git clone https://github.com/keunlo/dsh-antigravity-connector.git
cd dsh-antigravity-connector

# Register globally (all Antigravity projects)
node install.mjs

# or register only for one workspace
node install.mjs --workspace /path/to/repo
```

On Windows use the same command (`node install.mjs`); the installer resolves paths and escapes them in JSON. No `npm install` is required.

Then restart the MCP server so Antigravity reloads it:

**Customizations → Installed → MCP Servers → `dsh` → Restart** (or restart Antigravity).

Verify from Antigravity:

> Run `dsh_doctor` and show me the result.

Or from a terminal:

```sh
node server.mjs --doctor
```

`dsh.found: true`, a `dsh.version`, and a credential source (`credential_store` or `deepseek_env`) are what you want.

## Manual configuration

Print an entry tailored to this machine:

```sh
node server.mjs --print-config
```

Example (Antigravity accepts `timeoutSeconds` and per-tool `eager`):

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

Config locations:

| Scope | Path |
|---|---|
| Global (all surfaces) | `~/.gemini/config/mcp_config.json` (Windows: `%USERPROFILE%\.gemini\config\mcp_config.json`) |
| Workspace | `<workspace>/.agents/mcp_config.json` |

`node install.mjs --remove` removes the entry and keeps a backup of the previous file.

## Tools

| Tool | What it does |
|---|---|
| `dsh_delegate` | Starts one DSH turn. Args: `task` (required), `cwd` (absolute repo path, strongly recommended), `session_id`, `permission_mode`, `approval_policy` (`ask`/`never`), `add_dirs`, `wait_seconds` (default 240; `0` returns immediately). |
| `dsh_status` | Reads a run by `run_id`: state, recent events, tool activity, final answer, `session_id`. |
| `dsh_cancel` | Kills the whole DSH process tree. |
| `dsh_doctor` | Environment diagnostics: dsh path/version, profile, credential sources, platform, safety limits. |

A completed run returns a block like:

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

Failures return `isError: true` and include `reason`, DSH errors, and the stderr tail.

### Long runs

Antigravity's default MCP tool timeout is 180 seconds. The installer writes `timeoutSeconds: 900`. For longer jobs:

```
dsh_delegate(task=..., wait_seconds=0)   -> returns run_id immediately
dsh_status(run_id=..., tail=10)          -> poll
```

`DSH_CONNECTOR_MAX_RUN_SECONDS` (default 3600) kills a run that exceeds the cap.

### Sessions

Pass back the returned `session_id` (with the **same `cwd`** — DSH sessions belong to their working directory):

```
dsh_delegate(task="Continue the failing test fix; do not touch other files",
             session_id="session-...", cwd="/abs/repo")
```

Runs are tracked in memory; after an Antigravity or connector restart, start a new `dsh_delegate` call (the session log itself is still on disk).

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `DSH_BIN` | auto | Path/name of `dsh`. A `.js`/`.mjs` path is run as `node <file>` (handy for tests). |
| `DSH_APP` | auto | DeepSeek Harness desktop app directory for the Electron-as-Node fallback. |
| `DSH_HOME` | `~/.dsh` | Harness home (profiles, sessions, credentials). |
| `DSH_CONNECTOR_DEFAULT_CWD` | process cwd | Default `cwd` when a tool call omits it. |
| `DSH_CONNECTOR_ALLOWED_ROOTS` | unrestricted | `:`/`;`-separated roots a run's `cwd` and `add_dirs` must stay inside. |
| `DSH_CONNECTOR_MAX_RUN_SECONDS` | `3600` | Hard cap per run. |

Set these in the MCP entry's `env` object (or in the environment Antigravity inherits).

### `dsh` discovery order

1. `DSH_BIN`
2. `dsh` on `PATH`
3. Common locations (`/usr/local/bin`, `/opt/homebrew/bin`, `~/.local/bin`, `%APPDATA%\npm`, …)
4. Desktop app fallback: the app's Electron binary with `ELECTRON_RUN_AS_NODE=1` and its bundled CLI (`Contents/Resources/app.asar/.../lib/bin.js` on macOS, `resources\app.asar\...` on Windows/Linux)

## Platform notes

| | macOS | Windows | Linux |
|---|---|---|---|
| `dsh` | PATH, app menu command, or Electron fallback | PATH, `dsh.cmd`, npm global, or Electron fallback | PATH or npm global (`npm i -g @deepseek-ai/dsh`) |
| Process control | POSIX process group (`SIGTERM` → `SIGKILL`) | `taskkill /pid <pid> /T /F` | POSIX process group |
| `.cmd` shims | n/a | `cmd /d /s /c` with verbatim quoting | n/a |
| Node path | stable symlink preferred (`/opt/homebrew/bin/node`, …) | `node.exe` path | `node` path |

## Why a separate process

The desktop app's HTTP/Web surface is an internal interface (cookie/token auth, non-public routes) and changes between releases; driving the window you have open from another agent is brittle. This connector runs a **background headless worker** that shares the same installation, the same `DSH_HOME`, and the same profile provider/model/credentials. Your desktop session is not interrupted.

If you need tasks to appear in the desktop window, that requires a different, unsupported integration.

## Security

Delegating to DSH means granting the MCP client the ability to execute code and edit files on this machine. Treat the Antigravity client as trusted code.

- Set `DSH_CONNECTOR_ALLOWED_ROOTS` to bound which directories can be used.
- Use `permission_mode: "read-only"` for investigation, or `workspace-write` for edits.
- DSH's own sandbox and approval rules still apply; the connector does not bypass them.
- Antigravity's `mcp(dsh/*)` permission rules control which tools may run without asking.

## Limitations

- **No live UI.** Headless emits events; follow progress with `dsh_status`.
- **One turn per call.** Use `session_id` for follow-ups; do not reuse a live session concurrently.
- **Events are a projection.** `--json` truncates long strings to 8 KiB; the final answer is not truncated.
- **Run history is in-memory.** `dsh_status` cannot see a run started by a previous connector process.
- **Provider setup is DSH's job.** The connector never injects a model or key.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `dsh.found: false` | Install the `dsh` command (app menu or npm), or set `DSH_BIN`. On Linux, `npm install -g @deepseek-ai/dsh`. |
| `MISSING_CREDENTIAL` / `no API key` | Configure the headless profile's provider: [docs/providers.md](docs/providers.md). |
| Tools don't appear in Antigravity | Restart the server in **Customizations → Installed → MCP Servers**; check the JSON with `node server.mjs --print-config`. |
| `Unknown run_id` | The connector restarted; start a new `dsh_delegate` call. |
| Windows: dsh not found | Point `DSH_BIN` at `...\dsh.cmd`; the connector runs it through `cmd /c`. |
| Tool call times out | Use `wait_seconds: 0` + `dsh_status`, and keep `timeoutSeconds` high. |

## Development

```sh
npm test
```

The suite uses a stub `dsh` (no model calls): MCP handshake, delegate, session resume, async polling, cancel, failure propagation, bad paths, doctor, installer merge/idempotency/remove/invalid JSON.

GitHub Actions runs the same suite on Ubuntu, macOS, and Windows with Node 18/22/24.

## License

MIT — see [LICENSE](LICENSE).
