# Changelog

## 2.2.1 — 2026-12-15

Windows config-failure release.

- **New `config` error kind:** a worker that dies while parsing its own configuration (YAML/JSON) is no longer reported as a generic `agent_error`. It maps to `error_kind: config` with a hint pointing at the real cause (a UTF-8 BOM or bad indentation) and at dsh's `~/.dsh/profiles/headless/cordis.patch.yml`. This was the exact failure seen on Windows, where `PowerShell 5.1`-written patches start with `EF BB BF` and dsh aborts with `YAMLParseError: Unexpected scalar at node end` in 0.2s.
- **Auto-routing:** `config` is now a safe fallback kind, since the problem belongs to that worker alone.
- **`--doctor` / `agent_doctor`:** new `headless_patch_bom` flag (reads the first three bytes) plus a hint when the headless patch carries a BOM.
- **Tests:** 115 checks (was 110) covering the new classification and both BOM/clean doctor paths.

## 2.2.0 — 2026-12-15

Security and operability release.

- **run_id hardening (security):** run ids must match `run-` + 12 hex characters and are resolved only inside the state directory. A crafted `run_id` such as `../../secrets` could previously read any readable `*.json` file on the machine and render its contents back to the MCP client.
- **Private run state:** the state directory is created `0700`, run files are written `0600`, and old metadata is pruned (`DSH_CONNECTOR_KEEP_RUNS`, default 500, checked every 20 writes).
- **Broader secret redaction:** Google `AIza…`, `sk-ant`, Slack, Hugging Face, GitLab, npm, AWS secret keys, JWTs, PEM blocks and `*_API_KEY=…` assignments are scrubbed in a dedicated, tested module (`lib/redact.mjs`).
- **No silently ignored options:** `add_dirs`, `approval_policy` and `model` are now rejected by workers that cannot honour them instead of being dropped. `add_dirs` support is declared per worker (dsh, claude, codebuddy, gemini).
- **Auto-routing guard:** `agent="auto"` refuses `session_id`, because a session belongs to one worker.
- **Cache refresh:** `agent_list(refresh=true)`, `agent_doctor(refresh=true)` and `dsh_doctor(refresh=true)` re-probe PATH/app bundles after installing a CLI or signing in.
- **Run lifecycle:** external runs persist their `running` state immediately, a watchdog forces `cancelled` if a killed process never exits, and wait timers are cleared instead of lingering.
- **MCP handshake:** unsupported `protocolVersion` values receive an implemented version instead of being echoed; the server version is read from `package.json`.
- **Prompt hygiene:** follow-up hints name `agent_status`/`agent_cancel` for every worker, and the error section is no longer labelled "DSH".
- **Installer:** configs written with `--env` are `0600` and warn that values are stored in plain text.
- **Tests and CI:** 110 checks (was 89), including `test/hardening.test.mjs`; CI matrix back to Node 18/20/22/24 (12 jobs).

## 2.1.0 — 2026-12-15

Hardening and routing release.

- **Codex resume permissions:** resume now passes `sandbox_mode` via `-c`; live-verified with `read-only`.
- **Structured failures:** `error_kind` (auth, quota/rate limit, permission, context, timeout, spawn, crash, agent_error, connector_restart) plus actionable hints; `agent_status` returns `isError` for failed/cancelled/lost runs.
- **Health probes:** `agent_doctor(probe=true)` checks Codex login, Doubao CDP/status, Gemini credentials; `agent_doctor` also reports static DSH headless provider/model/plugins.
- **Auto routing + fallback:** `agent: "auto"` routes by task type and falls back only on spawn/auth/quota failures with no tool activity; reports the router trace.
- **Concurrency + persistence:** `DSH_CONNECTOR_MAX_CONCURRENT_RUNS`, run metadata under `DSH_CONNECTOR_STATE_DIR`, `agent_status` after restart, `lost` runs.
- **Retry safety:** `idempotency_key` returns the earlier run.
- **Safety:** `danger-full-access` requires `DSH_CONNECTOR_ALLOW_DANGER=1`; stderr/tool previews redacted for common secrets.
- **Parsers:** fixture tests for Codex/Claude/Gemini/Doubao/text; retry-safe stubs.
- **Installer:** `--client antigravity|claude-desktop|cursor|vscode|generic`, VS Code `servers` key.
- **Architecture:** tool schemas moved to `lib/tool-schemas.mjs`; dead exports removed.
- **Docs:** `docs/verification.md`, stability/safety updates, CI adds Node 26.

## 2.0.0 — 2026-12-15

Multi-agent bridge: one MCP endpoint, many workers.

- New tools: `agent_list`, `agent_delegate`, `agent_status`, `agent_cancel`, `agent_doctor`.
- Workers: DeepSeek Harness (native), OpenAI Codex/ChatGPT, WorkBuddy/CodeBuddy, Claude Code, Gemini CLI, Hermes, Doubao (豆包).
- Normalized permission modes mapped to each CLI; per-agent model overrides; session continuation where supported.
- Per-agent detection with install/auth hints, version probes, and `*_BIN` overrides.
- Per-agent task length limits (argv-based CLIs) and clear errors.
- Gemini OAuth safety guard: refuses to run without API-key/Vertex credentials unless explicitly opted in; account-safety notes in `docs/stability.md`.
- Legacy `dsh_delegate` / `dsh_status` / `dsh_cancel` / `dsh_doctor` tools remain as aliases.
- Multi-agent stub test suite; live-tested DSH, Codex (incl. resume), Hermes and Doubao on macOS.
- Installer now eagers the generic agent tools; docs split into `docs/workers.md` and `docs/providers.md`.

## 1.0.0 — 2026-12-15

First public release.

- MCP stdio server (`dsh_delegate`, `dsh_status`, `dsh_cancel`, `dsh_doctor`) over `dsh --profile headless --json`.
- macOS, Windows, and Linux support:
  - `dsh` discovery through `DSH_BIN`, `PATH`, common install locations, and the desktop app's Electron-as-Node fallback.
  - Windows `.cmd`/`.bat` shims through `cmd /d /s /c`.
  - POSIX process-group cancellation and Windows `taskkill /T /F`.
- Session continuity through `--session-id`; tasks are delivered on stdin.
- Non-blocking runs (`wait_seconds: 0`) plus polling with `dsh_status`.
- CLI helpers: `--doctor`, `--print-config`, `--version`, `--help`.
- One-command Antigravity registration: `node install.mjs`, with timestamped backups, workspace scope, dry-run, and removal.
- Safety options: `DSH_CONNECTOR_ALLOWED_ROOTS`, `DSH_CONNECTOR_DEFAULT_CWD`, `DSH_CONNECTOR_MAX_RUN_SECONDS`.
- Cross-platform CI matrix (Ubuntu, macOS, Windows; Node 18/22/24).
