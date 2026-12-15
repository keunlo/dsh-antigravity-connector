# Verification matrix

Last updated: 2026-12-15, connector v2.2.0.

Two levels of verification:

1. **Routing/parser tests** — `npm test` with stub CLIs, no model calls. Runs in
   CI on Ubuntu, macOS, and Windows with Node 18/20/22/24 (110 checks).
2. **Live CLI runs** — the worker's real CLI, authenticated on the development
   machine (macOS arm64, Node 26.15.0).

| Worker | Version used | Live? | What was proven |
|---|---|---|---|
| `dsh` | DeepSeek Harness 0.3.0-rc.2 (Volcengine Ark `deepseek-v4-1-flash-economy-261017`) | yes | session creation, NDJSON events, file write + self-check (`write`+`bash`, 9.2s), alias call (2.4s), exact MCP config spawn (1.9s) |
| `codex` | codex-cli 0.177.0-alpha.2.1 (ChatGPT bundle) | yes | basic run (15.9s), `exec resume` same thread (10.5s), resume with `sandbox_mode=read-only` accepted (23.0s) |
| `hermes` | Hermes Agent v1.0.3+162 | yes | one-shot `-z` text output (7.5s) |
| `doubao` | doubao-cli 0.23.4 + Doubao 2.40.20 desktop | yes | `doubao cdp launch`, `sessions create --wait --json --runtime local --workspace`, reply + `conversationId` (4.5s) |
| `codebuddy` | WorkBuddy 2.181.0 bundled CLI | partial | detection, CLI spawn via Electron-as-Node, auth failure surfaced as `failed` (success path needs your own `/login`) |
| `claude` | CLI absent on this machine | no | adapter build + `stream-json` parser covered by stub fixtures only |
| `gemini` | CLI absent on this machine | no | adapter build + JSON parser + OAuth guard covered by stub fixtures only |

Stub coverage (`test/`):

- parser fixtures for codex/claude/gemini/doubao/text
- agent routing: dsh, codex + resume, codebuddy, claude, gemini, hermes, doubao
- auth failure classification, dangerous-mode guard, Gemini OAuth guard
- idempotency, concurrency cap, async + cancel, persistence across restart
- installer merge/idempotency/remove/invalid JSON/VS Code `servers` key
- MCP lifecycle, DSH native runs, allowed roots, doctor
- v2.2 hardening: `run_id` traversal rejection, `0700`/`0600` state, retention
  pruning, `add_dirs`/`approval_policy`/`model` rejection, `auto`+`session_id`
  guard, cache refresh, protocol negotiation, redaction of leaked secrets

Not covered:

- real Claude/Gemini success runs
- real CLIs on Windows/Linux (CI uses stubs there)
- multi-hour soak, real parallel runs, vendor rate-limit behavior

v2.1 final smoke (same day, after the hardening changes): `agent="auto"` routed
to Codex and completed in 11.4s, `agent="deepseek"` in 2.0s, `agent="doubao"`
in 4.0s (conversation `38460553914397954`).

v2.2 smoke (2026-12-15, after the security refactor): `agent="dsh"` with
`permission_mode="read-only"` completed in 2.4s and its run stayed queryable
from a fresh process (`run-d35e1bc72f58`); `agent="auto"` routed to Codex and
completed in 14.7s (`run-566799429b52`), router output `auto: codex: completed`.
Run files were created `-rw-------` and the runs directory `drwx------`.

Reproduce a live smoke on a machine with the CLI installed:

```sh
node server.mjs --list-agents
node server.mjs --doctor
# then, from Antigravity:
#   agent_doctor(agent="codex", probe=true)
#   agent_delegate(agent="codex", task="Reply exactly: OK", cwd="/abs/repo")
```
