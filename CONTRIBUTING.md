# Contributing

## Setup

No dependencies are required beyond Node.js ≥ 18.

```sh
git clone https://github.com/keunlo/dsh-antigravity-connector.git
cd dsh-antigravity-connector
npm test
```

## Adding a worker

1. Add a spec in `lib/agents.mjs`: `detect`, `build`, `format`,
   `capabilities`, `maxTaskChars`, optional `warning` and `verified`.
2. Reuse or add a parser in `lib/parsers.mjs` for a new output shape.
3. Add a stub CLI under `test/` and cover it in `test/agents.test.mjs` (and
   `test/advanced.test.mjs` for lifecycle/error cases).
4. Update `docs/workers.md`, `docs/verification.md`, README tables, and the
   changelog.
5. Run `npm test`; for a live CLI, also run a small real task and record the
   version/date in `docs/verification.md`.

## Rules

- Keep the MCP server dependency-free; use Node built-ins.
- Every run must be cancellable and bounded by `DSH_CONNECTOR_MAX_RUN_SECONDS`.
- Failures must be classified (`error_kind`) rather than returned as opaque
  text.
- Do not add a worker that requires reusing another product's OAuth token.
- Do not log prompts, credentials, or final answers to stdout; stdout is the
  MCP transport.

## Pull requests

- One change per PR; include a test that fails before the fix.
- `npm test` must pass on Node 18 and the current Node version.
- Update README/docs when behaviour or configuration changes.
