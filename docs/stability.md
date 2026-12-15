# Stability, testing, and account safety

## What has actually been tested

Two different things are being tested:

1. **The connector's routing layer** — MCP lifecycle, spawning, JSON/stream
   parsing, sessions, cancellation, errors, installer. This runs in CI on
   Ubuntu, macOS, and Windows with Node 18/20/22/24 against **stub CLIs**.
2. **The real vendor CLIs** — only those installed and authenticated on the
   development machine were exercised end to end.

| Worker | Transport | Evidence |
|---|---|---|
| `dsh` | native NDJSON | live-tested (macOS), plus CI stubs |
| `codex` | official Codex CLI JSONL | live-tested (macOS), including `exec resume` and resume with `sandbox_mode=read-only` |
| `hermes` | official Hermes CLI text | live-tested (macOS) |
| `doubao` | community `doubao-cli` + CDP | live-tested (macOS) after `doubao cdp launch` |
| `codebuddy` | WorkBuddy's bundled CLI | detection + auth-failure path live; **a successful run needs your own CLI login** |
| `claude` | official Claude Code CLI | adapter + parser covered by stubs; **not live-tested here** (CLI absent) |
| `gemini` | official Gemini CLI | adapter + parser covered by stubs; **not live-tested here** (CLI absent) |

There has been no multi-hour soak test and no real-CLI test on Windows/Linux.
Treat the first real run of any new worker as a smoke test.

Version 2.1 added structured `error_kind` + hints, health probes
(`agent_doctor(probe=true)`), auto routing with auth/quota/spawn fallback,
run persistence under `~/.dsh-connector`, a concurrency cap, idempotency keys,
a `danger-full-access` opt-in, secret redaction in stderr/tool previews, parser
fixtures, multi-client installation, and an extracted tool-schema module.

Version 2.2 hardens the edges around that: validated `run_id`s (a traversal
attempt could previously read arbitrary `*.json` files), `0700`/`0600` state
with retention, a wider redaction rule set, rejection of options a worker
cannot honour, an `auto`+`session_id` guard, cache refresh for new installs,
a cancel watchdog, and protocol-version negotiation.

## Stability tiers

- **Tier A — official CLI, live-tested here:** `dsh`, `codex`, `hermes`.
  These use stable documented non-interactive modes.
- **Tier B — official CLI, parser-tested only:** `claude`, `gemini`.
  Flags and output schemas are covered by tests but the vendor CLI itself was
  not installed on this machine. CLI updates can change the stream format.
- **Tier C — community bridges:** `doubao` (CDP + community CLI), `codebuddy`
  (Tencent's bundled Claude-style CLI). These are useful but unofficial; app or
  CLI updates can break them, and their terms should be reviewed by you.

## Known weak points

- Vendor CLIs auto-update and can change flags or event names. `agent_doctor`
  and `agent_list` show the detected version; re-run the stub suite and one
  small live task after an update.
- Sessions are tied to the CLI that created them. Resuming across a different
  `cwd` (or after a vendor-side logout) fails.
- Run state is persisted as metadata only; events and tool traces are in memory.
  Restarting the MCP server marks live runs as `lost`, but completed runs stay
  queryable.
- GUI bridges (Doubao CDP, WorkBuddy app bundle) depend on the desktop app
  staying open and signed in. Doubao's CDP port is only active after
  `doubao cdp launch`.
- Concurrent use of the same agent session is unsupported; DSH even refuses it.
- Long tasks need `wait_seconds: 0` + `agent_status`; a blocked approval prompt
  in an interactive CLI can look like a hang.

## Gemini account safety

This matters more than connector stability:

- Google's Gemini CLI documentation says directly accessing Gemini Code Assist
  services with third-party software/tools — for example using Gemini CLI OAuth
  through another agent — violates applicable terms and **may lead to account
  suspension or termination**.
  ([License and terms](https://geminicli.com/docs/resources/tos-privacy),
  [FAQ](https://geminicli.com/docs/resources/faq))
- Google's guidance for third-party coding agents is to use an **API key
  (AI Studio) or Vertex AI**, not product OAuth logins.
  ([Quotas and pricing](https://geminicli.com/docs/resources/quota-and-pricing/))
- Antigravity's own terms/FAQ likewise prohibit feeding Antigravity or Gemini
  CLI OAuth credentials into non-Google tools.

What this connector does and does not do:

- It **does not** read, copy or forward Antigravity/Gemini OAuth tokens.
- It **runs the official `gemini` CLI as a child process**; the CLI performs its
  own auth. That is the same pattern as any script or CI job driving the CLI.
- Nevertheless, orchestrating a Google-account-logged-in Gemini CLI through a
  third-party MCP server is exactly the gray area Google has been enforcing.

Because of that, the connector now **refuses to run Gemini without visible
API-key/Vertex credentials**:

```
GEMINI_API_KEY=...        # AI Studio key, recommended
GOOGLE_API_KEY=...        # equivalent
GOOGLE_GENAI_USE_VERTEXAI=true + GOOGLE_APPLICATION_CREDENTIALS=...
```

Set `DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1` only if you have read the terms and
accept the risk. Do **not** reuse Antigravity OAuth credentials for this.

The safest choice is: use Gemini with an API key, or skip Gemini and use the
other workers.

## Account safety for the other workers

- **Codex/ChatGPT:** official CLI, non-interactive mode is documented. Uses your
  ChatGPT/OpenAI auth.
- **Claude Code:** official CLI; `-p` is the documented automation mode.
- **DeepSeek Harness:** official headless profile.
- **Hermes:** local CLI with your configured providers.
- **WorkBuddy / Doubao:** community/desktop bridges; review Tencent/ByteDance
  terms if account loss would matter. Use a separate or non-critical account
  when experimenting.

## Practical recommendations

1. Start every worker with `permission_mode: "read-only"`; switch to
   `workspace-write` only after a smoke test.
2. Use one task per call, one session per worker, no concurrent reuse.
3. Keep `DSH_CONNECTOR_ALLOWED_ROOTS` narrow.
4. After a vendor update: `agent_list` → `agent_doctor` → one small live task.
5. For Gemini: API key, never OAuth piggybacking.
