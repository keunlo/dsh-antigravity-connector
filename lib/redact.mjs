/**
 * Secret scrubber for everything this connector shows or stores.
 *
 * Run output is the riskiest surface: a worker may echo a token it read from
 * the environment, a config file, or a tool result. Only the *final answer* is
 * left untouched (it is usually code the caller asked for); stderr tails, error
 * messages, tool inputs and persisted run metadata all go through here.
 */

const RULES = [
  // OpenAI / DeepSeek style keys, including Anthropic's sk-ant- prefix.
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-***REDACTED***'],
  // Google API keys (AI Studio / Maps / Gemini).
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, 'AIza***REDACTED***'],
  // GitHub tokens.
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '***REDACTED***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '***REDACTED***'],
  // Slack, Hugging Face, GitLab, npm, PyPI.
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'xox***REDACTED***'],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, 'hf_***REDACTED***'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '***REDACTED***'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, 'npm_***REDACTED***'],
  [/\bpypi-[A-Za-z0-9_-]{30,}\b/g, 'pypi-***REDACTED***'],
  // Cloud access keys.
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***REDACTED***'],
  [/\bASIA[0-9A-Z]{16}\b/g, 'ASIA***REDACTED***'],
  [/(aws_secret_access_key\s*[=:]\s*)['"]?[A-Za-z0-9/+=]{30,}/gi, '$1***REDACTED***'],
  // JWTs and bearer headers.
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '***REDACTED-JWT***'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer ***REDACTED***'],
  // Private key material, whole block or a truncated first line.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***REDACTED PRIVATE KEY***'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '***REDACTED PRIVATE KEY***'],
  // Generic "key = value" assignments for well-known secret names.
  [
    /\b([A-Z0-9_]*(?:API_KEY|APIKEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD))\s*[=:]\s*['"]?[A-Za-z0-9._~+/=-]{8,}/g,
    '$1=***REDACTED***',
  ],
];

export function redactSecrets(text) {
  let value = String(text ?? '');
  for (const [pattern, replacement] of RULES) value = value.replace(pattern, replacement);
  return value;
}
