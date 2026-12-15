/** Shared shape for the Antigravity `mcp_config.json` entry. */
import { existsSync, realpathSync } from 'node:fs';

export const EAGER_TOOLS = ['agent_delegate', 'agent_list', 'agent_status', 'agent_cancel', 'agent_doctor'];

/**
 * Prefer a stable package-manager symlink over a versioned Cellar path, so the
 * entry survives a Node upgrade.
 */
export function stableNodePath() {
  const exe = process.execPath;
  if (process.platform === 'win32') return exe;
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && realpathSync(candidate) === realpathSync(exe)) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return exe;
}

export function buildEntry({
  name = 'dsh',
  node = stableNodePath(),
  serverPath,
  timeoutSeconds = 900,
  env,
  eagerTools = EAGER_TOOLS,
} = {}) {
  if (!serverPath) throw new Error('serverPath is required');
  const tools = {};
  for (const tool of eagerTools) tools[tool] = { eager: true };
  const entry = {
    command: node,
    args: [serverPath],
    timeoutSeconds,
  };
  if (env && Object.keys(env).length > 0) entry.env = env;
  entry.tools = tools;
  return entry;
}
