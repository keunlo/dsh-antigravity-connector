# Changelog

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
