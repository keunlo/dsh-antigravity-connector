# Worker agents

Every worker keeps its own install, login, model and sandbox. The connector only
detects the CLI and routes one task.

Run `node server.mjs --list-agents` or the `agent_list` MCP tool to see the
current machine's state. Set `<ID>_BIN` to point at a CLI that is not on PATH.
Detection is cached per process: call `agent_list(refresh=true)` (or
`agent_doctor(refresh=true)`) after installing a CLI or signing in.

## What each worker accepts

Options that a worker cannot honour are rejected, not silently dropped.

| Worker | `session_id` | `model` | `permission_mode` | `add_dirs` | `approval_policy` |
|---|---|---|---|---|---|
| `dsh` | yes | no (profile) | yes | yes | yes |
| `codex` | yes | yes | yes | no | no |
| `codebuddy` | yes | yes | yes | yes | no |
| `claude` | yes | yes | yes | yes | no |
| `gemini` | no | yes | yes | yes | no |
| `hermes` | yes | yes | only `danger-full-access` | no | no |
| `doubao` | yes | yes | no | no | no |

## dsh — DeepSeek Harness

- Detection: `DSH_BIN` → `dsh` on PATH → common locations → desktop app
  (Electron-as-Node).
- Run: `dsh --profile headless --json`, task on stdin.
- Resume: `--session-id`; sessions are scoped to their working directory.
- Provider/model/credentials: [docs/providers.md](providers.md).
- Verified live: yes (macOS, Volcengine Ark economy profile).

## codex — OpenAI Codex / ChatGPT

- Detection: `CODEX_BIN` → `codex` on PATH → macOS ChatGPT bundle
  (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`).
- Run: `codex exec --json --skip-git-repo-check --sandbox <mode> -c 'approval_policy="never"' -`,
  task on stdin.
- Resume: `codex exec resume <thread_id> --json --skip-git-repo-check ... -`.
  On resume the connector passes the permission mode as
  `-c 'sandbox_mode="read-only|workspace-write|danger-full-access"'` (the
  `--sandbox` flag is not accepted by `exec resume`). Verified live with
  `read-only`.
- Login: the bundled CLI uses the ChatGPT app's sign-in; a standalone CLI uses
  `codex login`.
- Verified live: yes (including resume and resume with `read-only`).

## codebuddy — WorkBuddy / CodeBuddy

- Detection: `CODEBUDDY_BIN` → `codebuddy`/`cbc` on PATH → macOS WorkBuddy app
  (`.../app.asar/cli/dist/codebuddy-lite-wb.mjs`, executed by the app's Electron
  with `ELECTRON_RUN_AS_NODE=1`).
- Run: `-p --output-format stream-json`, task as the prompt, permission mode,
  optional `--model`.
- Resume: `-r <session_id>`.
- Login: **separate from the WorkBuddy app**. Run the CLI once and use
  `/login`; without it the run fails with `Authentication required` (the
  connector reports this as a failed run).
- Verified: detection and the auth-failure path live; a successful authenticated
  run requires your own WorkBuddy login.

## claude — Claude Code

- Detection: `CLAUDE_BIN` → `claude` on PATH → `~/.claude/local/claude`,
  `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `%APPDATA%\npm`.
- Install: `npm install -g @anthropic-ai/claude-code`, then run `claude` once to
  sign in.
- Run: `-p --output-format stream-json`, permission mode, optional `--model`,
  `--add-dir`, task as the prompt.
- Resume: `--resume <session_id>`.
- Verified: adapter and parser are covered by the stub test suite; not live in
  this repository's environment (CLI absent).

## gemini — Gemini CLI

- Detection: `GEMINI_BIN` → `gemini` on PATH → common npm locations.
- Install: `npm install -g @google/gemini-cli`, then authenticate with an **API key** (`GEMINI_API_KEY`) or Vertex AI — see [stability](stability.md) for why OAuth through third-party tools is risky.
- Run: `-p <task> --output-format json`, `--approval-mode`, optional `--model`,
  `--include-directories`.
- Resume: not supported by this adapter; omit `session_id`.
- Guard: without API-key/Vertex credentials the connector refuses to run Gemini unless `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1`.
- Verified: adapter and JSON parser are covered by the stub test suite; not
  live here (CLI absent).

## hermes — Hermes Agent

- Detection: `HERMES_BIN` → `hermes` on PATH → `~/.local/bin/hermes`.
- Run: `hermes -z <task>`; output is plain text, warnings stay on stderr.
- Resume: `--resume <session_id>` if you already know an id; the connector does
  not capture a new session id from this CLI.
- `danger-full-access` adds `--yolo`; other permission modes are not mapped.
- Verified live: yes.

## doubao — Doubao (豆包)

The official `@bytedance/doubao-cli` is currently enterprise-only, so this
adapter uses the community [`doubao-cli`](https://www.npmjs.com/package/doubao-cli).

- Install: `npm install -g doubao-cli` (Node 22+).
- Keep the Doubao desktop app signed in, then expose CDP once:

  ```sh
  doubao status --json        # installed/running/profile
  doubao cdp launch           # restarts the app with a local debugging port
  ```

- Run: `doubao sessions create <task> --wait --json --runtime local
  --workspace <cwd> --timeout 3600`; follow-ups use
  `doubao sessions send <conversationId> <task> --wait --json`.
- Resume: `conversationId` from the JSON result.
- Caveats: the desktop app must stay open and signed in; `waiting_input`
  responses must be answered in the app; the task travels on the command line
  (8,000 character limit).
- Verified live: yes, after `doubao cdp launch` (returns `conversationId` and the
  reply; the conversation is visible in the app).

## Adding another agent

1. Add a spec in `lib/agents.mjs` with `detect`, `build`, `format` and
   `capabilities`.
2. Add a parser in `lib/parsers.mjs` if the CLI has a new output shape.
3. Add a stub + checks in `test/agents.test.mjs`.

Custom forks can usually be wired without code by setting `<ID>_BIN` to their
executable or to a `.mjs` shim.
