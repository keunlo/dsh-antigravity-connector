/**
 * Agent registry for the multi-agent bridge.
 *
 * DSH is native (the connector speaks its NDJSON directly); the other agents
 * are CLI adapters with a detect/build contract. Nothing here chooses a model:
 * each CLI keeps its own auth, config, and model defaults.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';

const IS_WIN = platform() === 'win32';
const IS_MAC = platform() === 'darwin';
const HOME = homedir();

const cache = new Map();

function which(command) {
  const probe = spawnSync(IS_WIN ? 'where' : 'which', [command], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (probe.status !== 0) return null;
  const line = (probe.stdout || '').split(/\r?\n/).find((value) => value.trim());
  return line ? line.trim() : null;
}

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return HOME;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(HOME, value.slice(2));
  return value;
}

function direct(command) {
  return { mode: 'direct', command, baseArgs: [], env: {} };
}

function commandFor(command) {
  if (/\.(mjs|cjs|js)$/i.test(command)) return nodeScript(command);
  return direct(command);
}

function nodeScript(script) {
  return { mode: 'node', command: process.execPath, baseArgs: [script], env: {} };
}

function electronScript(exe, script) {
  return {
    mode: 'electron',
    command: exe,
    baseArgs: [script],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function probeVersion(spec) {
  try {
    const probe = spawnSync(spec.command, [...spec.baseArgs, '--version'], {
      env: { ...process.env, ...spec.env },
      encoding: 'utf8',
      // Keep --version probes short: agent_list runs up to seven of them.
      timeout: 5_000,
      windowsHide: true,
    });
    const combined = `${probe.stdout || ''}\n${probe.stderr || ''}`;
    if (probe.status !== 0) {
      return { version: null, error: combined.trim().split(/\r?\n/).pop() || null };
    }
    const output = combined.trim().split(/\r?\n/).filter(Boolean);
    const preferred =
      output.find((line) => /hermes agent/i.test(line)) ||
      output.find((line) => /\d+\.\d+\.\d+/.test(line) && !/update|sdk/i.test(line)) ||
      output[output.length - 1];
    return { version: preferred ? preferred.split(' · ')[0].slice(0, 120) : null, error: null };
  } catch (error) {
    return { version: null, error: error.message };
  }
}

function detection(id, spec, hint) {
  if (!spec) {
    return { id, available: false, command: null, baseArgs: [], env: {}, version: null, error: null, hint };
  }
  const version = probeVersion(spec);
  return {
    id,
    available: true,
    mode: spec.mode,
    command: spec.command,
    baseArgs: spec.baseArgs,
    env: spec.env,
    version: version.version,
    error: version.error,
    hint,
    label: [spec.command, ...spec.baseArgs].join(' '),
  };
}

export function detectAgent(id) {
  if (cache.has(id)) return cache.get(id);
  const adapter = AGENTS[id];
  if (!adapter || adapter.native) throw new Error(`unknown agent: ${id}`);
  const result = adapter.detect();
  cache.set(id, result);
  return result;
}

export function clearAgentCache() {
  cache.clear();
}

// --------------------------------------------------------------- permission

export function resolvePermissionMode(value) {
  if (value === undefined || value === null || value === '') return null;
  const allowed = ['read-only', 'workspace-write', 'danger-full-access', 'plan', 'default'];
  if (!allowed.includes(value)) throw new Error(`permission_mode must be one of ${allowed.join(', ')}`);
  return value;
}

function codexSandbox(mode) {
  if (mode === 'read-only' || mode === 'plan') return 'read-only';
  if (mode === 'danger-full-access') return 'danger-full-access';
  return 'workspace-write';
}

function claudePermission(mode) {
  if (mode === 'read-only' || mode === 'plan') return 'plan';
  if (mode === 'danger-full-access') return 'bypassPermissions';
  if (mode === 'workspace-write') return 'acceptEdits';
  if (mode === 'default') return 'default';
  return null;
}

function geminiApproval(mode) {
  if (mode === 'read-only' || mode === 'plan') return 'plan';
  if (mode === 'workspace-write') return 'auto_edit';
  if (mode === 'danger-full-access') return 'yolo';
  return null;
}

// ----------------------------------------------------------------- adapters

const CODEX_MAC = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const WORKBUDDY_MAC = '/Applications/WorkBuddy AI.app';

function detectCodex() {
  const configured = expandHome((process.env.CODEX_BIN || process.env.AGENT_CODEX_BIN || '').trim());
  if (configured && existsSync(configured)) return detection('codex', commandFor(configured), null);
  const onPath = which('codex');
  if (onPath) return detection('codex', commandFor(onPath), null);
  if (IS_MAC && existsSync(CODEX_MAC)) return detection('codex', commandFor(CODEX_MAC), null);
  return detection('codex', null, 'Install Codex CLI (`npm i -g @openai/codex`) or use the ChatGPT app; set CODEX_BIN if it is not on PATH.');
}

function detectCodebuddy() {
  const configured = expandHome((process.env.CODEBUDDY_BIN || process.env.WORKBUDDY_BIN || '').trim());
  if (configured && existsSync(configured)) {
    if (/\.(mjs|cjs|js)$/i.test(configured)) return detection('codebuddy', nodeScript(configured), null);
    return detection('codebuddy', direct(configured), null);
  }
  for (const name of ['codebuddy', 'cbc']) {
    const onPath = which(name);
    if (onPath) return detection('codebuddy', commandFor(onPath), null);
  }
  if (IS_MAC) {
    const electron = path.join(WORKBUDDY_MAC, 'Contents', 'MacOS', 'Electron');
    const cli = path.join(WORKBUDDY_MAC, 'Contents', 'Resources', 'app.asar', 'cli', 'dist', 'codebuddy-lite-wb.mjs');
    if (existsSync(electron) && existsSync(path.join(WORKBUDDY_MAC, 'Contents', 'Resources', 'app.asar'))) {
      return detection('codebuddy', electronScript(electron, cli), 'Run `codebuddy` once in a terminal and sign in with /login; the CLI has its own login, separate from the WorkBuddy app.');
    }
  }
  return detection('codebuddy', null, 'Install WorkBuddy AI (the bundled codebuddy CLI) or `npm i -g codebuddy`; set CODEBUDDY_BIN if needed.');
}

function detectClaude() {
  const configured = expandHome((process.env.CLAUDE_BIN || process.env.AGENT_CLAUDE_BIN || '').trim());
  if (configured && existsSync(configured)) return detection('claude', commandFor(configured), null);
  const onPath = which('claude');
  if (onPath) return detection('claude', commandFor(onPath), null);
  const candidates = [
    path.join(HOME, '.claude', 'local', 'claude'),
    path.join(HOME, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    IS_WIN ? path.join(process.env.APPDATA || '', 'npm', 'claude.cmd') : null,
  ];
  const found = firstExisting(candidates);
  if (found) return detection('claude', commandFor(found), null);
  return detection('claude', null, 'Install Claude Code (`npm i -g @anthropic-ai/claude-code`) and sign in with `claude`; set CLAUDE_BIN if needed.');
}

function detectGemini() {
  const configured = expandHome((process.env.GEMINI_BIN || process.env.AGENT_GEMINI_BIN || '').trim());
  if (configured && existsSync(configured)) return detection('gemini', commandFor(configured), null);
  const onPath = which('gemini');
  if (onPath) return detection('gemini', commandFor(onPath), null);
  const candidates = [
    path.join(HOME, '.local', 'bin', 'gemini'),
    '/usr/local/bin/gemini',
    '/opt/homebrew/bin/gemini',
    IS_WIN ? path.join(process.env.APPDATA || '', 'npm', 'gemini.cmd') : null,
  ];
  const found = firstExisting(candidates);
  if (found) return detection('gemini', commandFor(found), null);
  return detection('gemini', null, 'Install Gemini CLI (`npm i -g @google/gemini-cli`) and sign in; set GEMINI_BIN if needed.');
}

function detectHermes() {
  const configured = expandHome((process.env.HERMES_BIN || process.env.AGENT_HERMES_BIN || '').trim());
  if (configured && existsSync(configured)) return detection('hermes', commandFor(configured), null);
  const onPath = which('hermes');
  if (onPath) return detection('hermes', commandFor(onPath), null);
  const found = firstExisting([path.join(HOME, '.local', 'bin', 'hermes')]);
  if (found) return detection('hermes', commandFor(found), null);
  return detection('hermes', null, 'Install the Hermes agent CLI (it ships with the Hermes app / its installer) so `hermes` is on PATH.');
}

function detectDoubao() {
  const configured = expandHome((process.env.DOUBAO_BIN || process.env.AGENT_DOUBAO_BIN || '').trim());
  if (configured && existsSync(configured)) return detection('doubao', commandFor(configured), null);
  const onPath = which('doubao');
  if (onPath) return detection('doubao', commandFor(onPath), null);
  const found = firstExisting([
    path.join(HOME, '.local', 'bin', 'doubao'),
    '/usr/local/bin/doubao',
    '/opt/homebrew/bin/doubao',
    IS_WIN ? path.join(process.env.APPDATA || '', 'npm', 'doubao.cmd') : null,
  ]);
  if (found) return detection('doubao', commandFor(found), null);
  return detection(
    'doubao',
    null,
    'Install the community CLI (`npm i -g doubao-cli`) and keep the Doubao desktop app signed in; run `doubao cdp launch` once. The official enterprise CLI is not required.',
  );
}

const AGENTS = {
  codex: {
    id: 'codex',
    verified: { live: true, version: 'codex-cli 0.177.0-alpha.2.1', date: '2026-12-15' },
    maxTaskChars: 200000,
    label: 'OpenAI Codex / ChatGPT',
    aliases: ['gpt', 'chatgpt', 'openai', 'codex-cli'],
    capabilities: { resume: true, model: true, permission: true, addDirs: false, approvalPolicy: false },
    format: 'codex-jsonl',
    detect: detectCodex,
    build(options, spec) {
      const args = ['exec'];
      if (options.sessionId) args.push('resume', options.sessionId);
      args.push('--json', '--skip-git-repo-check');
      if (!options.sessionId) args.push('--sandbox', codexSandbox(options.permissionMode));
      else args.push('-c', `sandbox_mode="${codexSandbox(options.permissionMode)}"`);
      args.push('-c', 'approval_policy="never"');
      if (options.model) args.push('-m', options.model);
      args.push('-');
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: options.task };
    },
  },
  codebuddy: {
    id: 'codebuddy',
    verified: { live: false, version: '2.181.0', date: '2026-12-15' },
    maxTaskChars: 16000,
    label: 'WorkBuddy / CodeBuddy',
    warning: 'The bundled CodeBuddy CLI has its own login, separate from the WorkBuddy app. Run it once and use /login.',
    aliases: ['workbuddy', 'codebuddy-cli', 'wb'],
    capabilities: { resume: true, model: true, permission: true, addDirs: true, approvalPolicy: false },
    format: 'claude-stream',
    detect: detectCodebuddy,
    build(options, spec) {
      const args = ['-p', '--output-format', 'stream-json'];
      const permission = claudePermission(options.permissionMode || 'workspace-write');
      if (permission) args.push('--permission-mode', permission);
      if (options.sessionId) args.push('-r', options.sessionId);
      if (options.model) args.push('--model', options.model);
      for (const dir of options.addDirs) args.push('--add-dir', dir);
      args.push(options.task);
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: null };
    },
  },
  claude: {
    id: 'claude',
    verified: { live: false, version: null, date: '2026-12-15' },
    maxTaskChars: 16000,
    label: 'Claude Code',
    aliases: ['claude-code', 'anthropic'],
    capabilities: { resume: true, model: true, permission: true, addDirs: true, approvalPolicy: false },
    format: 'claude-stream',
    detect: detectClaude,
    build(options, spec) {
      const args = ['-p', '--output-format', 'stream-json'];
      const permission = claudePermission(options.permissionMode || 'workspace-write');
      if (permission) args.push('--permission-mode', permission);
      if (options.sessionId) args.push('--resume', options.sessionId);
      if (options.model) args.push('--model', options.model);
      for (const dir of options.addDirs) args.push('--add-dir', dir);
      args.push(options.task);
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: null };
    },
  },
  gemini: {
    id: 'gemini',
    verified: { live: false, version: null, date: '2026-12-15' },
    maxTaskChars: 16000,
    label: 'Gemini CLI',
    warning: 'Google prohibits third-party tools piggybacking Gemini CLI OAuth. Use GEMINI_API_KEY / Vertex auth; without it the connector refuses to run Gemini unless DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1.',
    aliases: ['google-gemini', 'gemini-cli'],
    capabilities: { resume: false, model: true, permission: true, addDirs: true, approvalPolicy: false },
    format: 'gemini-json',
    detect: detectGemini,
    build(options, spec) {
      const args = ['-p', options.task, '--output-format', 'json'];
      const approval = geminiApproval(options.permissionMode || 'workspace-write');
      if (approval) args.push('--approval-mode', approval);
      if (options.model) args.push('--model', options.model);
      for (const dir of options.addDirs) args.push('--include-directories', dir);
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: null };
    },
  },
  hermes: {
    id: 'hermes',
    verified: { live: true, version: 'Hermes Agent v1.0.3', date: '2026-12-15' },
    maxTaskChars: 16000,
    label: 'Hermes Agent',
    aliases: ['hermes-agent'],
    capabilities: { resume: true, model: true, permission: false, addDirs: false, approvalPolicy: false },
    format: 'text',
    detect: detectHermes,
    build(options, spec) {
      const args = ['-z', options.task];
      if (options.permissionMode === 'danger-full-access') args.push('--yolo');
      if (options.model) args.push('-m', options.model);
      if (options.sessionId) args.push('--resume', options.sessionId);
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: null };
    },
  },
  doubao: {
    id: 'doubao',
    verified: { live: true, version: '0.23.4', date: '2026-12-15' },
    maxTaskChars: 8000,
    label: 'Doubao (豆包)',
    warning: 'Community bridge: drives the signed-in desktop app over CDP. Unofficial; app/CLI updates can break it.',
    aliases: ['bytedance', '豆包'],
    capabilities: { resume: true, model: true, permission: false, addDirs: false, approvalPolicy: false },
    format: 'doubao-json',
    detect: detectDoubao,
    build(options, spec) {
      const base = ['--wait', '--json', '--timeout', '3600'];
      if (options.model) base.push('--model', options.model);
      let args;
      if (options.sessionId) {
        args = ['sessions', 'send', options.sessionId, options.task, ...base];
      } else {
        args = [
          'sessions',
          'create',
          options.task,
          ...base,
          '--runtime',
          'local',
          '--workspace',
          options.cwd,
        ];
      }
      return { command: spec.command, args: [...spec.baseArgs, ...args], env: spec.env, stdin: null };
    },
  },
};

const DSH_META = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  aliases: ['deepseek', 'dsh-headless'],
  capabilities: { resume: true, model: false, permission: true, addDirs: true, approvalPolicy: true },
  native: true,
  verified: { live: true, version: '0.3.0-rc.2', date: '2026-12-15' },
};

export function agentMeta(id) {
  if (id === 'dsh') return DSH_META;
  return AGENTS[id] || null;
}

export function resolveAgentId(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('agent is required');
  const key = value.trim().toLowerCase();
  if (key === 'dsh' || DSH_META.aliases.includes(key)) return 'dsh';
  for (const [id, adapter] of Object.entries(AGENTS)) {
    if (id === key || adapter.aliases.includes(key)) return id;
  }
  throw new Error(`unknown agent "${value}". Use agent_list to see available agents.`);
}

export function externalAdapter(id) {
  return AGENTS[id] || null;
}

export function routeCandidates(task) {
  const text = String(task || '').toLowerCase();
  const research = /research|search|look ?up|doc(scription)?s?|documentation|news|compare|对比|调研|查一下|查资料|资料|最新/.test(text);
  const review = /review|audit|second opinion|sanity check|点评|复盘|审查|第二意见/.test(text);
  const testing = /\btest(s)?\b|verify|validation|regression|测试|校验|跑测试/.test(text);
  const coding = /implement|fix|refactor|build|rename|migrate|patch|write|edit|实现|修复|重构|改造|写成|写一个/.test(text);

  let order;
  if (research) order = ['doubao', 'hermes', 'codex', 'dsh', 'claude', 'gemini', 'codebuddy'];
  else if (review) order = ['hermes', 'codex', 'dsh', 'claude', 'doubao', 'gemini', 'codebuddy'];
  else if (coding) order = ['codex', 'claude', 'codebuddy', 'dsh', 'gemini', 'hermes', 'doubao'];
  else if (testing) order = ['dsh', 'codex', 'claude', 'codebuddy', 'hermes', 'doubao', 'gemini'];
  else order = ['codex', 'dsh', 'claude', 'hermes', 'doubao', 'codebuddy', 'gemini'];

  return [...new Set(order)];
}

export function listExternalAgents() {
  return Object.values(AGENTS).map((adapter) => {
    const detected = detectAgent(adapter.id);
    return {
      id: adapter.id,
      label: adapter.label,
      aliases: adapter.aliases,
      available: detected.available,
      version: detected.version,
      command: detected.available ? detected.label : null,
      hint: detected.available ? null : detected.hint,
      warning: adapter.warning || null,
      verified: adapter.verified || null,
      capabilities: adapter.capabilities,
    };
  });
}
