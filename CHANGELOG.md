# Changelog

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
