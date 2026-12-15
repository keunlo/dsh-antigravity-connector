# Providers, models, and credentials for headless DSH

The connector always runs:

```sh
dsh --profile headless --json ...
```

Provider, model and credentials therefore belong to the **`headless` profile** (`$DSH_HOME/profiles/headless`). The connector never picks a model and never injects a key.

If a delegated run returns `MISSING_CREDENTIAL` / `no API key`, fix the headless profile, not the connector.

## 1. Official DeepSeek API key

The shipped headless profile reads, in order:

1. `DEEPSEEK_API_KEY` from the launching environment (the MCP entry's `env`, or the environment Antigravity inherits)
2. `<run cwd>/.env`
3. `$DSH_HOME/.env` (default `~/.dsh/.env`)

```sh
printf '\nDEEPSEEK_API_KEY=sk-...\n' >> ~/.dsh/.env
```

An exported empty variable shadows the `.env` fallback, so leave it unset when you rely on the file.

## 2. Reuse the desktop credential store

The shipped headless profile **disables** the managed credential store, its authorization and the DeepSeek account consumer. If your desktop install stores credentials (for example a provider plugin that reads from the credential store), re-enable those rows in the headless user patch:

`$DSH_HOME/profiles/headless/cordis.patch.yml`

```yaml
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
```

The store is `$DSH_HOME/.credentials.yaml`; headless then shares it with the desktop profile.

## 3. Provider plugins (example: Volcengine Ark)

Some providers ship as DSH plugins with their own catalog, protocol and credential lookup. Install the plugin into the **headless** profile (the supported way needs `pnpm`):

```sh
dsh plugin --profile headless add dsh-volcengine-plugin
```

If you cannot use `pnpm`, link the desktop profile's `node_modules` into the headless profile instead (macOS/Linux):

```sh
ln -s ~/.dsh/profiles/desktop/node_modules ~/.dsh/profiles/headless/node_modules
```

Windows:

```bat
mklink /J %USERPROFILE%\.dsh\profiles\headless\node_modules %USERPROFILE%\.dsh\profiles\desktop\node_modules
```

Then select the provider and model in the headless patch:

```yaml
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: volcengine
    model: deepseek-v4-1-flash-economy-261017
- insert:
    - id: llm-volcengine
      name: dsh-volcengine-plugin
      config:
        baseURL: https://ark.cn-beijing.volces.com/api/v3
        protocol: anthropic-messages
        messagesBaseURL: https://ark.cn-beijing.volces.com/api/compatible
        apiKeyEnv: ARK_API_KEY
        refreshSeconds: 60
        requireTools: true
        selectedModels:
          - deepseek-v4-1-flash-economy-261017
          - deepseek-v4-1-flash-261017
```

The model list is provider-specific; keep the model id exactly as the provider catalog exposes it. `apiKeyEnv` names the credential reference; the plugin resolves it from the DSH credential store and falls back to the process environment.

Plugins differ: read the plugin's own `cordis.patch.yml` and README for the exact config keys.

## Verify

```sh
dsh --profile headless --json "Reply with exactly: OK"
node server.mjs --doctor
```

A completed run ends with `"type":"final"`, `"reason":{"kind":"completed"}` and exit code 0. `dsh_doctor` should show `headless_patch: true` when a user patch is present, plus a credential source.
