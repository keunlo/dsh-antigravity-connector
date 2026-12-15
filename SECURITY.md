# Security policy

## Threat model

This connector is a **local stdio MCP server**. It has no network listener and
no built-in authentication; the MCP client that launches it (Antigravity,
Claude Desktop, Cursor, VS Code, ...) is trusted.

Delegating a task grants that client the ability to run the selected worker
CLI, which can execute commands and edit files on this machine. That is the
intended function, not a vulnerability.

## Boundaries and controls

- `DSH_CONNECTOR_ALLOWED_ROOTS` limits the `cwd`/`add_dirs` the connector will
  pass to a worker. It is **not** an OS sandbox; each worker applies its own
  sandbox/permission mode.
- `permission_mode` is mapped to each worker's own flags. `danger-full-access`
  is blocked unless `DSH_CONNECTOR_ALLOW_DANGER=1`.
- The connector never reads or forwards Antigravity/Gemini OAuth tokens.
- Stderr, error messages and tool previews are redacted for common credential
  patterns (`sk-…`, `AIza…`, GitHub/Slack/Hugging Face/GitLab/npm tokens, AWS
  access keys, JWTs, PEM blocks, `*_API_KEY=…`). The final answer is not
  redacted, because it is usually the code the caller asked for.
- `run_id` is validated (`run-` + 12 hex characters) and resolved only inside
  the state directory, so a crafted id cannot read other files.
- Run metadata is written to `~/.dsh-connector` (or
  `DSH_CONNECTOR_STATE_DIR`) as `0700` directories and `0600` files, including
  the final answer, and pruned to `DSH_CONNECTOR_KEEP_RUNS`. It may contain
  sensitive task output; keep it on a trusted disk.
- Gemini is refused without API-key/Vertex credentials unless explicitly
  opted in; see `docs/stability.md` for why.

## Reporting

Open a private security advisory on the GitHub repository, or contact the
maintainer listed in `package.json`. Please include the connector version, the
worker CLI version, and a minimal reproduction.
