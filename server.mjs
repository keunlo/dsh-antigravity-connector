#!/usr/bin/env node
/**
 * DSH <-> Antigravity connector.
 *
 * A dependency-free MCP stdio server that lets any MCP client (Google
 * Antigravity, Codex, Claude Code, ...) delegate work to a local DeepSeek
 * Harness installation through `dsh --profile headless --json`.
 *
 * One DSH process per run. The task travels on stdin, the run is observed as
 * newline-delimited JSON events, and `--session-id` provides continuity.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildEntry } from './lib/entry.mjs';
import { TOOLS } from './lib/tool-schemas.mjs';
import { PARSERS } from './lib/parsers.mjs';
import { redactSecrets } from './lib/redact.mjs';
import {
  agentMeta,
  clearAgentCache,
  detectAgent,
  externalAdapter,
  listExternalAgents,
  resolveAgentId,
  routeCandidates,
  resolvePermissionMode,
} from './lib/agents.mjs';

const SERVER_NAME = 'dsh-connector';
const SERVER_VERSION = packageVersion();
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOLS[0];
const IS_WIN = platform() === 'win32';
const IS_MAC = platform() === 'darwin';
const MAX_FINAL = 200_000;
const MAX_EVENTS = 2000;
const MAX_STDERR = 200;
const MAX_RUNS = 50;
const MAX_IDEMPOTENCY_KEYS = 500;
const RUN_ID_PATTERN = /^run-[0-9a-f]{12}$/;
const PRUNE_EVERY = 20;
const DEFAULT_KEEP_RUNS = 500;
const DEFAULT_MAX_RUN_SECONDS = 3600;
const DEFAULT_MAX_CONCURRENT_RUNS = 4;
let persistCounter = 0;

function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const INSTRUCTIONS = [
  'This connector routes work to several local coding agents on this machine: DeepSeek Harness, Codex/ChatGPT, WorkBuddy/CodeBuddy, Claude Code, Gemini CLI, Hermes, and Doubao (豆包).',
  'Call agent_list to see which workers are installed, then delegate complete tasks with agent_delegate(agent=..., task=..., cwd=...) instead of doing the work yourself.',
  'Give each worker a self-contained brief: goal, constraints, absolute paths, acceptance checks, and a request to report what it changed and what it verified.',
  'Long runs: use wait_seconds=0 then poll agent_status. Continue a conversation by passing the returned session_id with the same cwd where the agent supports it.',
  'Verify the worker\'s changes yourself (git diff, tests) before reporting back to the user.',
].join(' ');

const runs = new Map();
const requestRuns = new Map();
const idempotencyKeys = new Map();
let dshCache;

// ---------------------------------------------------------------- utilities

function log(...parts) {
  process.stderr.write(`[dsh-connector] ${parts.join(' ')}\n`);
}

function truncate(text, limit) {
  const s = String(text ?? '');
  return s.length > limit ? `${s.slice(0, limit)}\n... [truncated ${s.length - limit} chars]` : s;
}

function oneLine(text, limit = 300) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}...` : s;
}

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2));
  return value;
}

function isPathLike(value) {
  return value.includes('/') || value.includes('\\') || /^[A-Za-z]:/.test(value);
}

function nodeMode(candidate) {
  if (!/\.(mjs|cjs|js)$/i.test(candidate)) return null;
  return {
    mode: 'node',
    command: process.execPath,
    baseArgs: [candidate],
    env: {},
    label: `${process.execPath} ${candidate}`,
  };
}

function which(command) {
  const probe = spawnSync(IS_WIN ? 'where' : 'which', [command], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (probe.status !== 0) return null;
  const first = (probe.stdout || '').split(/\r?\n/).find((line) => line.trim());
  return first ? first.trim() : null;
}

function winQuote(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * cmd.exe /s /c strips one outer pair of quotes from the command string, so
 * wrap the already-quoted invocation in exactly one extra pair.
 */
function cmdInvocation(command, args) {
  return `"${[command, ...args].map(winQuote).join(' ')}"`;
}

function runSync(command, args, options = {}) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(command)) {
    const line = cmdInvocation(command, args);
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(command, args, options);
}

function spawnCommand(command, args, options) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(command)) {
    const line = cmdInvocation(command, args);
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(command, args, options);
}

function appRoots() {
  const roots = [];
  const configured = (process.env.DSH_APP || '').trim();
  if (configured) roots.push(expandHome(configured));
  if (IS_MAC) {
    roots.push(
      '/Applications/DeepSeek Harness.app',
      path.join(homedir(), 'Applications', 'DeepSeek Harness.app'),
    );
  } else if (IS_WIN) {
    for (const base of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (!base) continue;
      roots.push(path.join(base, 'Programs', 'DeepSeek Harness'));
      roots.push(path.join(base, 'DeepSeek Harness'));
    }
  } else {
    roots.push(
      '/opt/DeepSeek Harness',
      '/opt/deepseek-harness',
      '/usr/lib/deepseek-harness',
      path.join(homedir(), 'Applications', 'DeepSeek Harness'),
      path.join(homedir(), '.local', 'share', 'DeepSeek Harness'),
    );
  }
  return [...new Set(roots)];
}

function electronLayout(root) {
  const candidates = [];
  if (IS_MAC) {
    candidates.push([path.join(root, 'Contents', 'MacOS', 'DeepSeek Harness'), path.join(root, 'Contents', 'Resources')]);
  } else if (IS_WIN) {
    candidates.push([path.join(root, 'DeepSeek Harness.exe'), path.join(root, 'resources')]);
  } else {
    for (const exeName of ['deepseek-harness', 'DeepSeek Harness', 'deepseek-harness-desktop']) {
      candidates.push([path.join(root, exeName), path.join(root, 'resources')]);
    }
  }
  for (const [exe, resources] of candidates) {
    for (const asar of [path.join(resources, 'app.asar'), path.join(resources, 'app')]) {
      // Node cannot stat paths inside app.asar; the archive itself is the check,
      // and the Electron binary resolves the inner path when it runs as Node.
      if (!existsSync(exe) || !existsSync(asar)) continue;
      return {
        exe,
        cli: path.join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
        env: { ELECTRON_RUN_AS_NODE: '1' },
      };
    }
  }
  return null;
}

function resolveDsh() {
  if (dshCache) return dshCache;
  const explicit = (process.env.DSH_BIN || '').trim();

  if (explicit) {
    const candidate = expandHome(explicit);
    if (isPathLike(candidate)) {
      if (!existsSync(candidate)) throw new Error(`DSH_BIN points to a missing file: ${candidate}`);
      dshCache = nodeMode(candidate) ?? { mode: 'direct', command: candidate, baseArgs: [], env: {}, label: candidate };
      return dshCache;
    }
    const found = which(candidate);
    if (!found) throw new Error(`DSH_BIN="${candidate}" is not on PATH`);
    dshCache = nodeMode(found) ?? { mode: 'direct', command: found, baseArgs: [], env: {}, label: found };
    return dshCache;
  }

  const onPath = which('dsh');
  if (onPath) {
    dshCache = nodeMode(onPath) ?? { mode: 'direct', command: onPath, baseArgs: [], env: {}, label: onPath };
    return dshCache;
  }

  const fixed = [];
  if (IS_WIN) {
    for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
      if (base) fixed.push(path.join(base, 'npm', 'dsh.cmd'), path.join(base, 'npm', 'dsh.exe'));
    }
  } else {
    fixed.push(
      '/usr/local/bin/dsh',
      path.join(homedir(), '.local', 'bin', 'dsh'),
      '/opt/deepseek-harness/bin/dsh',
      '/usr/bin/dsh',
    );
    if (IS_MAC) fixed.splice(1, 0, '/opt/homebrew/bin/dsh');
  }
  for (const candidate of fixed) {
    if (!existsSync(candidate)) continue;
    dshCache = nodeMode(candidate) ?? { mode: 'direct', command: candidate, baseArgs: [], env: {}, label: candidate };
    return dshCache;
  }

  for (const root of appRoots()) {
    const layout = electronLayout(root);
    if (!layout) continue;
    dshCache = {
      mode: 'electron',
      command: layout.exe,
      baseArgs: [layout.cli],
      env: layout.env,
      label: `${layout.exe} ${layout.cli}`,
    };
    return dshCache;
  }

  const hint = IS_MAC
    ? 'Install the `dsh` command from the DeepSeek Harness menu ("Manage dsh command"), or `npm install -g @deepseek-ai/dsh`.'
    : IS_WIN
      ? 'Install the `dsh` command from the DeepSeek Harness app menu ("Manage dsh command"), or `npm install -g @deepseek-ai/dsh`.'
      : 'Install it with `npm install -g @deepseek-ai/dsh`.';
  throw new Error(`DeepSeek Harness CLI not found. ${hint} You can also set DSH_BIN to its path, or DSH_APP to the desktop app directory.`);
}

function dshVersion(dsh) {
  try {
    const probe = runSync(dsh.command, [...dsh.baseArgs, '--version'], {
      env: { ...process.env, ...dsh.env },
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    if (probe.status !== 0) return { ok: false, version: null, error: (probe.stderr || '').trim().slice(0, 500) };
    return { ok: true, version: (probe.stdout || '').trim().split(/\r?\n/).pop() };
  } catch (error) {
    return { ok: false, version: null, error: error.message };
  }
}

// ------------------------------------------------------------ configuration

function envInt(name, fallback, min, max) {
  const raw = (process.env[name] || '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new InputError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function maxRunSeconds() {
  return envInt('DSH_CONNECTOR_MAX_RUN_SECONDS', DEFAULT_MAX_RUN_SECONDS, 60, 86_400);
}

function maxConcurrentRuns() {
  return envInt('DSH_CONNECTOR_MAX_CONCURRENT_RUNS', DEFAULT_MAX_CONCURRENT_RUNS, 1, 32);
}

function assertRunCapacity() {
  const running = [...runs.values()].filter((run) => run.status === 'running').length;
  const cap = maxConcurrentRuns();
  if (running >= cap) {
    throw new InputError(
      `Too many running agents (${running}/${cap}). Wait for one to finish, cancel one with agent_cancel, ` +
        'or raise DSH_CONNECTOR_MAX_CONCURRENT_RUNS.',
    );
  }
}

function assertDangerAllowed(mode) {
  if (mode === 'danger-full-access' && process.env.DSH_CONNECTOR_ALLOW_DANGER !== '1') {
    throw new InputError(
      'danger-full-access is blocked. Set DSH_CONNECTOR_ALLOW_DANGER=1 in the MCP server env to allow unrestricted host access, ' +
        'or use workspace-write / read-only.',
    );
  }
}

function stateDirectory() {
  const configured = (process.env.DSH_CONNECTOR_STATE_DIR || '').trim();
  const dir = configured ? expandHome(configured) : path.join(homedir(), '.dsh-connector');
  return path.resolve(dir);
}

/**
 * Run metadata can contain whole final answers, so the state directory is
 * private to the user (0700) and every file is written 0600.
 */
function runsDirectory() {
  const base = stateDirectory();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = path.join(base, 'runs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    // Directories created by an older version (or by umask) may still be 0755.
    // Tighten only our own paths, never a user-configured shared directory.
    if (base === path.join(homedir(), '.dsh-connector')) tightenMode(base);
    tightenMode(dir);
  }
  return dir;
}

function tightenMode(target) {
  try {
    if ((statSync(target).mode & 0o777) !== 0o700) chmodSync(target, 0o700);
  } catch {
    /* best effort: the run still works without it */
  }
}

function persistRun(run) {
  try {
    const dir = runsDirectory();
    const data = {
      id: run.id,
      agent: run.agent,
      agentLabel: run.agentLabel,
      cwd: run.cwd,
      sessionId: run.sessionId ?? null,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt ?? null,
      exitCode: run.exitCode ?? null,
      reason: run.reason ?? null,
      errorKind: run.errorKind ?? null,
      final: run.final ?? null,
      toolCount: run.toolCount ?? 0,
      toolCounts: run.toolCounts ?? {},
      permissionMode: run.permissionMode ?? null,
      model: run.model ?? null,
      idempotencyKey: run.idempotencyKey ?? null,
    };
    const file = path.join(dir, `${run.id}.json`);
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(temporary, file);
    persistCounter += 1;
    if (persistCounter % PRUNE_EVERY === 0) pruneRuns(dir);
  } catch (error) {
    log('could not persist run:', error.message);
  }
}
/** Keep the state directory bounded: drop the oldest run files past the cap. */
function pruneRuns(dir = null) {
  try {
    const target = dir || path.join(stateDirectory(), 'runs');
    if (!existsSync(target)) return;
    const keep = keepRuns();
    const files = readdirSync(target).filter((name) => name.endsWith('.json'));
    if (files.length <= keep) return;
    const stamped = files
      .map((name) => {
        const file = path.join(target, name);
        try {
          return { file, mtime: statSync(file).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtime - b.mtime);
    for (const entry of stamped.slice(0, Math.max(0, stamped.length - keep))) {
      try {
        unlinkSync(entry.file);
      } catch {
        /* another instance may have removed it */
      }
    }
  } catch (error) {
    log('could not prune runs:', error.message);
  }
}

function keepRuns() {
  try {
    return envInt('DSH_CONNECTOR_KEEP_RUNS', DEFAULT_KEEP_RUNS, 10, 100_000);
  } catch {
    return DEFAULT_KEEP_RUNS;
  }
}

/**
 * run_id is caller-supplied, so it is validated as a shape and the resolved
 * file must stay inside the runs directory. Without this, a run_id such as
 * "../../secrets" would read any readable *.json file on the machine.
 */
function validatedRunId(value) {
  const id = requireString(value, 'run_id', { max: 64 });
  if (!RUN_ID_PATTERN.test(id)) {
    throw new InputError('run_id must look like "run-" followed by 12 hex characters (use the id returned by agent_delegate)');
  }
  return id;
}

function loadPersistedRun(runId) {
  try {
    if (!RUN_ID_PATTERN.test(String(runId))) return null;
    const dir = path.join(stateDirectory(), 'runs');
    const file = path.join(dir, `${runId}.json`);
    if (path.dirname(path.resolve(file)) !== path.resolve(dir)) return null;
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || data.id !== runId) return null;
    const lost = data.status === 'running';
    return {
      ...data,
      status: lost ? 'lost' : data.status,
      errorKind: lost ? 'connector_restart' : data.errorKind,
      events: [],
      eventCount: 0,
      toolCalls: [],
      stderr: [],
      stdoutNoise: [],
      errors: [],
      toolCount: data.toolCount ?? 0,
      toolCounts: data.toolCounts ?? {},
    };
  } catch {
    return null;
  }
}

function configuredAllowedRoots() {
  const raw = (process.env.DSH_CONNECTOR_ALLOWED_ROOTS || '').trim();
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .flatMap((part) => part.split(','))
    .map((part) => part.trim())
    .filter(Boolean)
    .map(expandHome);
}

function realDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function assertPathAllowed(dir) {
  const roots = configuredAllowedRoots();
  if (roots.length === 0) return dir;
  const target = realDir(dir);
  for (const root of roots) {
    const base = realDir(root);
    const relative = path.relative(base, target);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return dir;
  }
  throw new InputError(`${dir} is outside DSH_CONNECTOR_ALLOWED_ROOTS (${roots.join(', ')})`);
}

function defaultCwd() {
  const configured = (process.env.DSH_CONNECTOR_DEFAULT_CWD || '').trim();
  if (!configured) return process.cwd();
  return absoluteDir(expandHome(configured), 'DSH_CONNECTOR_DEFAULT_CWD');
}

// ------------------------------------------------------------------- runs

function registerRun(run) {
  runs.set(run.id, run);
  const finished = [...runs.values()].filter((r) => r.status !== 'running');
  while (runs.size > MAX_RUNS && finished.length > 0) {
    runs.delete(finished.shift().id);
  }
}

function eventSink(run, event) {
  if (run.events.length >= MAX_EVENTS) run.events.shift();
  run.events.push(event);
  run.eventCount += 1;
  if (typeof run.onEvent === 'function') {
    try {
      run.onEvent(event);
    } catch {
      /* progress notifications must never break a run */
    }
  }
}

function handleEvent(run, event) {
  switch (event.type) {
    case 'session':
      if (typeof event.sessionId === 'string' && event.sessionId) run.sessionId = event.sessionId;
      if (typeof event.cwd === 'string' && event.cwd) run.dshCwd = event.cwd;
      eventSink(run, { type: 'session', session_id: run.sessionId, cwd: run.dshCwd });
      break;
    case 'status': {
      const reason = event.reason ?? null;
      if (event.phase === 'turn_end') run.reason = reason;
      eventSink(run, {
        type: 'status',
        phase: event.phase,
        turn: event.turn,
        step: event.step,
        usage: event.usage ?? null,
        reason,
      });
      break;
    }
    case 'text':
      eventSink(run, { type: 'text', text: truncate(event.text, 8 * 1024) });
      break;
    case 'thinking':
      eventSink(run, { type: 'thinking', text: truncate(event.text, 4 * 1024) });
      break;
    case 'tool_call': {
      const tool = String(event.tool || 'unknown');
      run.toolCount += 1;
      run.toolCounts[tool] = (run.toolCounts[tool] || 0) + 1;
      run.toolCalls.push({ tool, input: redactSecrets(oneLine(JSON.stringify(event.input ?? {}), 300)) });
      if (run.toolCalls.length > 200) run.toolCalls.shift();
      eventSink(run, { type: 'tool_call', tool, input: redactSecrets(oneLine(JSON.stringify(event.input ?? {}), 300)) });
      break;
    }
    case 'tool_result':
      eventSink(run, {
        type: 'tool_result',
        tool: event.tool ?? null,
        status: event.status ?? null,
        result: oneLine(typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? ''), 300),
      });
      break;
    case 'error':
      run.errors.push(redactSecrets(oneLine(event.message, 500)));
      eventSink(run, { type: 'error', message: redactSecrets(oneLine(event.message, 500)) });
      break;
    case 'final':
      if (typeof event.text === 'string') run.final = truncate(event.text, MAX_FINAL);
      if (event.reason !== undefined) run.reason = event.reason;
      if (typeof event.sessionId === 'string' && event.sessionId) run.sessionId = event.sessionId;
      eventSink(run, { type: 'final', session_id: run.sessionId ?? null, reason: run.reason ?? null });
      break;
    default:
      eventSink(run, { type: String(event.type || 'unknown') });
      break;
  }
}

function classifyError(run, code) {
  if (run.spawnError) return 'spawn';
  if (run.timedOut) return 'timeout';
  if (run.cancelled) return 'cancelled';
  const text = [reasonText(run), run.stderr.slice(-12).join(' '), run.errors.slice(-5).join(' ')]
    .join(' ')
    .slice(0, 12_000);
  if (/authentication required|not logged in|no api key|missing_credential|unauthorized|invalid api key|\b401\b|please use \/login|sign in/i.test(text)) {
    return 'auth';
  }
  if (/rate limit|too many requests|\b429\b|quota|insufficient_quota|额度|余额|exceeded your current quota/i.test(text)) {
    return 'quota_or_rate_limit';
  }
  if (/permission denied|not permitted|approval|eacces|read-only file system|sandbox/i.test(text)) {
    return 'permission';
  }
  // A worker that cannot parse its own config never reaches the model. The
  // usual Windows cause is a UTF-8 BOM (PowerShell 5.1 default) or bad indent.
  if (
    /failed to parse overlay|yamlparseerror|failed to parse [^\s]*\.(ya?ml|json)|is not valid json|unexpected scalar at node end/i.test(
      text,
    )
  ) {
    return 'config';
  }
  if (/context length|maximum context|too many tokens|token limit/i.test(text)) return 'context';
  if (/timed? out|etimedout|\btimeout\b/i.test(text)) return 'timeout';
  if (code === null || code === -1 || code === undefined) return 'crash';
  return 'agent_error';
}

function failureHint(kind, agent) {
  switch (kind) {
    case 'auth':
      return `${agent} is not signed in (or its API key is missing). Sign in once in a terminal, then retry. See docs/workers.md.`;
    case 'quota_or_rate_limit':
      return 'The worker hit a rate limit or quota. Wait and retry later, use another worker, or raise the account quota.';
    case 'permission':
      return 'The worker denied an action or needs approval. Raise permission_mode, approve in its UI, or narrow the task.';
    case 'config':
      return (
        'The worker could not parse its own configuration, so it never started the task. On Windows the usual cause is a UTF-8 BOM ' +
        'or bad indentation. For dsh, re-save ~/.dsh/profiles/headless/cordis.patch.yml as UTF-8 without BOM and retry.'
      );
    case 'context':
      return 'The task/context is too large for this worker. Split the task or point it at files instead of pasting content.';
    case 'timeout':
      return 'Use wait_seconds=0 + agent_status for long jobs, or raise DSH_CONNECTOR_MAX_RUN_SECONDS.';
    case 'spawn':
      return 'The CLI could not be started. Run agent_doctor and check *_BIN / PATH / app bundle.';
    case 'cancelled':
      return 'The run was cancelled.';
    case 'connector_restart':
      return 'The MCP server restarted while this run was live; run tracking was lost. Start a new run; the vendor session id may still be resumable.';
    case 'crash':
      return 'The CLI exited unexpectedly. Run agent_doctor and inspect its stderr tail.';
    default:
      return 'The worker reported an error. Inspect reason/stderr, or retry with a smaller task.';
  }
}

function finishRun(run, code) {
  if (run.status !== 'running') return;
  if (run.timer) {
    clearTimeout(run.timer);
    run.timer = null;
  }
  run.exitCode = code;
  run.endedAt = Date.now();
  const reasonKind = run.reason?.kind ?? (typeof run.reason === 'string' ? run.reason : null);
  if (run.timedOut) {
    if (!run.reason || run.reason.kind === 'signal') {
      run.reason = {
        kind: 'timeout',
        error: { message: `run exceeded DSH_CONNECTOR_MAX_RUN_SECONDS=${run.maxRunSeconds}s` },
      };
    }
    run.status = 'failed';
  } else if (run.cancelled) run.status = 'cancelled';
  else if (code === 0 && reasonKind === 'completed') run.status = 'completed';
  else run.status = 'failed';
  run.errorKind = run.status === 'completed' ? null : classifyError(run, code);
  persistRun(run);
  if (typeof run.settle === 'function') run.settle();
}

function startRun(options) {
  assertRunCapacity();
  const dsh = resolveDsh();
  const args = [...dsh.baseArgs, '--profile', 'headless', '--json'];
  if (options.sessionId) args.push('--session-id', options.sessionId);
  if (options.permissionMode) args.push('--permission-mode', options.permissionMode);
  if (options.approvalPolicy) args.push('--approval-policy', options.approvalPolicy);
  for (const dir of options.addDirs) args.push('--add-dir', dir);
  args.push('-');

  const id = `run-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const env = { ...process.env, ...dsh.env };
  delete env.DSH_PROFILE;
  if (dsh.mode !== 'electron') delete env.ELECTRON_RUN_AS_NODE;
  delete env.DSH_NODE_EXECUTABLE;

  let cap;
  try {
    cap = maxRunSeconds();
  } catch (error) {
    throw new Error(error.message);
  }

  const run = {
    id,
    agent: 'dsh',
    agentLabel: 'DeepSeek Harness',
    cwd: options.cwd,
    sessionId: options.sessionId ?? null,
    permissionMode: options.permissionMode ?? null,
    approvalPolicy: options.approvalPolicy ?? null,
    model: null,
    idempotencyKey: options.idempotencyKey ?? null,
    startedAt: Date.now(),
    endedAt: null,
    status: 'running',
    exitCode: null,
    events: [],
    eventCount: 0,
    toolCount: 0,
    toolCounts: {},
    toolCalls: [],
    stderr: [],
    stdoutNoise: [],
    errors: [],
    final: null,
    reason: null,
    errorKind: null,
    cancelled: false,
    timedOut: false,
    maxRunSeconds: cap,
    timer: null,
    spawnError: null,
    onEvent: options.onEvent,
    dshCwd: null,
  };

  let child;
  try {
    child = spawnCommand(dsh.command, args, {
      cwd: run.cwd,
      env,
      detached: !IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    run.status = 'failed';
    run.spawnError = `${error.message} (code=${error.code || '-'} path=${error.path || '-'} cmd=${dsh.command} args=${args.join(' ')})`;
    run.endedAt = Date.now();
    run.errorKind = 'spawn';
    registerRun(run);
    persistRun(run);
    run.settled = Promise.resolve();
    return run;
  }
  run.child = child;
  run.settled = new Promise((resolve) => {
    run.settle = resolve;
  });
  registerRun(run);
  persistRun(run);

  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      if (run.stdoutNoise.length < 50) run.stdoutNoise.push(oneLine(line, 500));
      return;
    }
    try {
      handleEvent(run, event);
    } catch (error) {
      log('event handling failed:', error.message);
    }
  });

  const stderr = createInterface({ input: child.stderr });
  stderr.on('line', (line) => {
    if (!line.trim()) return;
    if (run.stderr.length >= MAX_STDERR) run.stderr.shift();
    run.stderr.push(redactSecrets(oneLine(line, 2000)));
  });

  child.on('error', (error) => {
    run.spawnError = error.message;
    if (run.status === 'running') finishRun(run, -1);
  });
  child.on('close', (code, signal) => {
    if (signal && run.status === 'running' && !run.cancelled) run.reason = run.reason ?? { kind: 'signal', signal };
    finishRun(run, code);
  });

  // The task travels on stdin: no argv length limit and no process-list leak.
  child.stdin.on('error', () => {});
  child.stdin.end(`${options.task}\n`);

  run.timer = setTimeout(() => {
    if (run.status !== 'running') return;
    run.timedOut = true;
    run.reason = {
      kind: 'timeout',
      error: { message: `run exceeded DSH_CONNECTOR_MAX_RUN_SECONDS=${cap}s` },
    };
    killTree(run);
  }, cap * 1000);
  run.timer.unref?.();

  return run;
}

function startAgentRun(adapter, options) {
  assertRunCapacity();
  const spec = detectAgent(adapter.id);
  if (!spec.available) {
    throw new InputError(`${adapter.label} is not available. ${spec.hint || ''}`);
  }
  let built;
  try {
    built = adapter.build(options, spec);
  } catch (error) {
    throw new InputError(`${adapter.label}: ${error.message}`);
  }

  const id = `run-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const env = { ...process.env, ...spec.env, ...(built.env || {}) };
  delete env.DSH_PROFILE;
  delete env.DSH_NODE_EXECUTABLE;
  if (!(spec.env && spec.env.ELECTRON_RUN_AS_NODE)) delete env.ELECTRON_RUN_AS_NODE;

  let cap;
  try {
    cap = maxRunSeconds();
  } catch (error) {
    throw new InputError(error.message);
  }

  const run = {
    id,
    agent: adapter.id,
    agentLabel: adapter.label,
    cwd: options.cwd,
    sessionId: options.sessionId ?? null,
    permissionMode: options.permissionMode ?? null,
    approvalPolicy: options.approvalPolicy ?? null,
    model: options.model ?? null,
    idempotencyKey: options.idempotencyKey ?? null,
    startedAt: Date.now(),
    endedAt: null,
    status: 'running',
    exitCode: null,
    events: [],
    eventCount: 0,
    toolCount: 0,
    toolCounts: {},
    toolCalls: [],
    stderr: [],
    stdoutText: '',
    stdoutNoise: [],
    lastText: null,
    errors: [],
    final: null,
    reason: null,
    errorKind: null,
    cancelled: false,
    timedOut: false,
    maxRunSeconds: cap,
    timer: null,
    spawnError: null,
    onEvent: options.onEvent,
    dshCwd: null,
  };

  let child;
  try {
    child = spawnCommand(built.command, built.args, {
      cwd: run.cwd,
      env,
      detached: !IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    run.status = 'failed';
    run.spawnError = `${error.message} (code=${error.code || '-'} path=${error.path || '-'} cmd=${built.command} args=${built.args.join(' ')})`;
    run.endedAt = Date.now();
    run.errorKind = 'spawn';
    registerRun(run);
    persistRun(run);
    run.settled = Promise.resolve();
    return run;
  }
  run.child = child;
  run.settled = new Promise((resolve) => {
    run.settle = resolve;
  });
  registerRun(run);
  // Persist the "running" state so a connector restart can report it as lost
  // instead of the run id silently disappearing.
  persistRun(run);

  const hooks = {
    emit: (event) => eventSink(run, event),
    status: (phase) => eventSink(run, { type: 'status', phase }),
    session: (sessionId) => {
      run.sessionId = sessionId;
      eventSink(run, { type: 'session', session_id: sessionId });
    },
    text: (text) => {
      const value = truncate(text, MAX_FINAL);
      run.lastText = value;
      eventSink(run, { type: 'text', text: truncate(text, 8 * 1024) });
    },
    result: (text) => {
      run.final = truncate(text, MAX_FINAL);
    },
    tool: (name) => {
      const tool = String(name || 'tool');
      run.toolCount += 1;
      run.toolCounts[tool] = (run.toolCounts[tool] || 0) + 1;
      run.toolCalls.push({ tool, input: '' });
      if (run.toolCalls.length > 200) run.toolCalls.shift();
      eventSink(run, { type: 'tool_call', tool, input: '' });
    },
    error: (message) => {
      const value = redactSecrets(oneLine(message, 500));
      run.errors.push(value);
      eventSink(run, { type: 'error', message: value });
    },
    reason: (reason) => {
      run.reason = reason;
    },
  };

  const parser = PARSERS[adapter.format];
  const collectOutput = !parser.line;
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    if (!line.trim()) return;
    if (collectOutput) {
      if (run.stdoutText.length < 4 * 1024 * 1024) run.stdoutText += `${line}\n`;
      return;
    }
    try {
      parser.line(line, hooks);
    } catch (error) {
      if (run.stdoutNoise.length < 50) run.stdoutNoise.push(oneLine(line, 500));
      log(`${adapter.id} parser:`, error.message);
    }
  });

  const stderr = createInterface({ input: child.stderr });
  stderr.on('line', (line) => {
    if (!line.trim()) return;
    if (run.stderr.length >= MAX_STDERR) run.stderr.shift();
    run.stderr.push(redactSecrets(oneLine(line, 2000)));
  });

  child.on('error', (error) => {
    run.spawnError = `${error.message} (code=${error.code || '-'} path=${error.path || '-'} cmd=${built.command} args=${built.args.join(' ')})`;
    if (run.status === 'running') finishRun(run, -1);
  });
  child.on('close', (code, signal) => {
    if (signal && run.status === 'running' && !run.cancelled) run.reason = run.reason ?? { kind: 'signal', signal };
    try {
      if (parser.finalize) parser.finalize(run.stdoutText, hooks, code);
    } catch (error) {
      log(`${adapter.id} finalize:`, error.message);
    }
    if (!run.final && run.lastText) run.final = run.lastText;
    if (!run.reason) {
      run.reason =
        code === 0
          ? { kind: 'completed' }
          : {
              kind: 'error',
              error: { message: run.stderr.slice(-3).join(' | ') || `${adapter.label} exited with code ${code}` },
            };
    }
    finishRun(run, code);
  });

  child.stdin.on('error', () => {});
  if (typeof built.stdin === 'string') child.stdin.end(`${built.stdin}\n`);
  else child.stdin.end();

  run.timer = setTimeout(() => {
    if (run.status !== 'running') return;
    run.timedOut = true;
    run.reason = {
      kind: 'timeout',
      error: { message: `run exceeded DSH_CONNECTOR_MAX_RUN_SECONDS=${cap}s` },
    };
    killTree(run);
  }, cap * 1000);
  run.timer.unref?.();

  return run;
}

function killTree(run) {
  const child = run.child;
  run.cancelled = true;
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 15_000,
    });
    if (result.error || result.status !== 0) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
    scheduleForceFinish(run);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, 4000).unref();
  scheduleForceFinish(run);
}

/**
 * A CLI that ignores both SIGTERM and SIGKILL (or a zombie that never emits
 * 'close') must not leave the run stuck in "running" forever.
 */
function scheduleForceFinish(run) {
  setTimeout(() => {
    if (run.status !== 'running') return;
    run.stderr.push('connector: run did not exit after SIGKILL; state forced to cancelled');
    finishRun(run, null);
  }, 15_000).unref?.();
}

async function waitRun(run, seconds) {
  if (run.status !== 'running' || seconds <= 0) return;
  let timer;
  try {
    await Promise.race([
      run.settled,
      new Promise((resolve) => {
        timer = setTimeout(resolve, seconds * 1000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function elapsed(run) {
  const end = run.endedAt ?? Date.now();
  return `${((end - run.startedAt) / 1000).toFixed(1)}s`;
}

function toolSummary(run) {
  if (run.toolCount === 0) return '0';
  const parts = Object.entries(run.toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => `${name} x${count}`);
  return `${run.toolCount} (${parts.join(', ')})`;
}

function reasonText(run) {
  const reason = run.reason;
  if (!reason) return run.spawnError ? `spawn error: ${run.spawnError}` : 'no terminal reason';
  if (typeof reason === 'string') return reason;
  const kind = reason.kind ?? 'unknown';
  const message = reason.error?.message ?? reason.message;
  return message ? `${kind}: ${oneLine(message, 800)}` : kind;
}

function formatRun(run, { tail = 8, runningHint = true } = {}) {
  const lines = [];
  lines.push(`status: ${run.status}`);
  lines.push(`run_id: ${run.id}`);
  if (run.agent) lines.push(`agent: ${run.agentLabel || run.agent}${run.agent === 'dsh' ? '' : ` (${run.agent})`}`);
  if (run.sessionId) lines.push(`session_id: ${run.sessionId}`);
  if (run.model) lines.push(`model: ${run.model}`);
  lines.push(`cwd: ${run.cwd}`);
  if (run.permissionMode) lines.push(`permission_mode: ${run.permissionMode}`);
  if (run.approvalPolicy) lines.push(`approval_policy: ${run.approvalPolicy}`);
  lines.push(`duration: ${elapsed(run)}`);
  if (run.status !== 'running') lines.push(`exit_code: ${run.exitCode}`);
  lines.push(`tool_calls: ${toolSummary(run)}`);
  if (run.status !== 'running' && run.reason) lines.push(`reason: ${reasonText(run)}`);
  if (run.status !== 'completed' && run.errorKind) {
    lines.push(`error_kind: ${run.errorKind}`);
    lines.push(`hint: ${failureHint(run.errorKind, run.agentLabel || run.agent || 'agent')}`);
  }

  const recentCalls = run.toolCalls.slice(-5).map((call) => `  - ${call.tool}: ${call.input}`);
  if (recentCalls.length > 0) {
    lines.push('recent_tool_calls:');
    lines.push(...recentCalls);
  }

  if (run.final !== null) {
    lines.push('', '=== FINAL ===', run.final);
  }

  if (run.status === 'running') {
    if (runningHint) {
      lines.push(
        '',
        `This run is still working. Call agent_status with run_id "${run.id}" to follow it, or agent_cancel to stop it.`,
      );
    }
    if (tail > 0 && run.events.length > 0) {
      lines.push('', '=== RECENT EVENTS ===');
      for (const event of run.events.slice(-tail)) lines.push(formatEvent(event));
    }
  }

  if (run.status !== 'completed' && run.errors.length > 0) {
    lines.push('', '=== AGENT ERRORS ===');
    for (const error of run.errors.slice(-5)) lines.push(`- ${error}`);
  }
  if (run.status !== 'completed' && run.stderr.length > 0) {
    lines.push('', '=== STDERR TAIL ===');
    for (const line of run.stderr.slice(-10)) lines.push(line);
  }
  if (run.spawnError) {
    lines.push('', `=== SPAWN ERROR ===`, run.spawnError);
  }
  if (run.stdoutNoise.length > 0) {
    lines.push('', '=== NON-JSON STDOUT (ignored) ===');
    for (const line of run.stdoutNoise.slice(-5)) lines.push(line);
  }

  return lines.join('\n');
}

function formatEvent(event) {
  switch (event.type) {
    case 'status':
      return `- [status] ${event.phase} turn=${event.turn ?? '-'} step=${event.step ?? '-'}${event.reason ? ` reason=${reasonText({ reason: event.reason })}` : ''}`;
    case 'tool_call':
      return `- [tool] ${event.tool}: ${event.input}`;
    case 'tool_result':
      return `- [result] ${event.tool ?? ''} ${event.status ?? ''}: ${event.result}`;
    case 'text':
      return `- [text] ${oneLine(event.text, 400)}`;
    case 'thinking':
      return `- [thinking] ${oneLine(event.text, 300)}`;
    case 'error':
      return `- [error] ${event.message}`;
    case 'session':
      return `- [session] ${event.session_id ?? ''}`;
    case 'final':
      return '- [final]';
    default:
      return `- [${event.type}]`;
  }
}

// ---------------------------------------------------------------- validation

class InputError extends Error {}

function requireString(value, name, { max = 200_000, allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new InputError(`${name} must be a string`);
  if (!allowEmpty && value.trim().length === 0) throw new InputError(`${name} must not be empty`);
  if (value.length > max) throw new InputError(`${name} is too long (max ${max} chars)`);
  return value;
}

function absoluteDir(value, name) {
  requireString(value, name, { max: 20_000 });
  if (value.startsWith('-')) throw new InputError(`${name} must be a path, not a flag`);
  const resolved = path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new InputError(`${name} does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new InputError(`${name} is not a directory: ${resolved}`);
  return assertPathAllowed(resolved);
}

function sessionId(value) {
  if (value === undefined || value === null) return null;
  const id = requireString(value, 'session_id', { max: 512 });
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
    throw new InputError('session_id may contain only letters, digits, ".", "_", ":", and "-"');
  }
  return id;
}

function permissionMode(value) {
  if (value === undefined || value === null) return null;
  const mode = requireString(value, 'permission_mode', { max: 64 });
  if (mode.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(mode)) throw new InputError('permission_mode is not a valid preset name');
  return mode;
}

function approvalPolicy(value) {
  if (value === undefined || value === null) return null;
  if (value !== 'ask' && value !== 'never') throw new InputError('approval_policy must be "ask" or "never"');
  return value;
}

function addDirs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new InputError('add_dirs must be an array of absolute paths');
  if (value.length > 32) throw new InputError('add_dirs accepts at most 32 entries');
  return value.map((dir, index) => absoluteDir(dir, `add_dirs[${index}]`));
}

function waitSeconds(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1800) throw new InputError('wait_seconds must be an integer between 0 and 1800');
  return n;
}

// ------------------------------------------------------------------- tools

// Tool declarations live in lib/tool-schemas.mjs.


function findRun(runId) {
  const id = validatedRunId(runId);
  const run = runs.get(id);
  if (run) return run;
  const persisted = loadPersistedRun(id);
  if (persisted) return persisted;
  throw new InputError(
    `Unknown run_id "${id}". This connector tracks runs in memory and under ${path.join(stateDirectory(), 'runs')}; start a new agent_delegate call.`,
  );
}

/** Shared by agent_status and its legacy dsh_status alias. */
function statusTool(args) {
  const run = findRun(args.run_id);
  const tail = args.tail === undefined || args.tail === null ? 8 : Number(args.tail);
  if (!Number.isInteger(tail) || tail < 0 || tail > 50) throw new InputError('tail must be an integer between 0 and 50');
  const isError = run.status === 'failed' || run.status === 'cancelled' || run.status === 'lost';
  return { content: [{ type: 'text', text: formatRun(run, { tail, runningHint: true }) }], isError };
}

/** Shared by agent_cancel and its legacy dsh_cancel alias. */
async function cancelTool(args) {
  const run = findRun(args.run_id);
  if (run.status !== 'running') {
    return { content: [{ type: 'text', text: `Run ${run.id} is already ${run.status}.` }] };
  }
  killTree(run);
  await waitRun(run, 6);
  const note =
    run.status === 'running'
      ? '\n\nCancellation was requested but the process has not exited yet; the connector force-finishes it shortly.'
      : '';
  return { content: [{ type: 'text', text: formatRun(run, { tail: 5, runningHint: false }) + note }] };
}

function rememberIdempotency(key, runId) {
  if (!key) return;
  idempotencyKeys.set(key, runId);
  while (idempotencyKeys.size > MAX_IDEMPOTENCY_KEYS) {
    const oldest = idempotencyKeys.keys().next().value;
    idempotencyKeys.delete(oldest);
  }
}

/**
 * Reuse the run recorded for an idempotency_key, if it still exists. Returns
 * null when there is nothing to replay so the caller starts a fresh run.
 */
async function replayIdempotent(key, wait) {
  if (!key) return null;
  const previousId = idempotencyKeys.get(key);
  if (!previousId) return null;
  const previous = runs.get(previousId) || loadPersistedRun(previousId);
  if (!previous) {
    idempotencyKeys.delete(key);
    return null;
  }
  await waitRun(previous, wait);
  const isError = previous.status === 'failed' || previous.status === 'cancelled' || previous.status === 'lost';
  return { content: [{ type: 'text', text: formatRun(previous) }], isError };
}

function rememberRequestRun(context, run) {
  if (context?.requestId === undefined) return;
  requestRuns.set(String(context.requestId), run.id);
  if (run.status !== 'running') requestRuns.delete(String(context.requestId));
}

function envFileHasKey(file) {
  try {
    return /^\s*(?:export\s+)?DEEPSEEK_API_KEY\s*=\s*['"]?[^\s'"#]+/m.test(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
}

/** PowerShell 5.1 writes a BOM by default; dsh's YAML parser rejects it. */
function fileHasBom(file) {
  try {
    const head = readFileSync(file).subarray(0, 3);
    return head.length === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
  } catch {
    return false;
  }
}

function fileHas(file, literal) {
  try {
    return readFileSync(file, 'utf8').includes(literal);
  } catch {
    return false;
  }
}

function fileNonEmpty(file) {
  try {
    return readFileSync(file, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}

function doctorReport() {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
  const headlessPatch = path.join(home, 'profiles', 'headless', 'cordis.patch.yml');
  let maxRun = null;
  try {
    maxRun = maxRunSeconds();
  } catch {
    /* reported through env_options below */
  }
  const report = {
    platform: platform(),
    arch: process.arch,
    node: process.version,
    server: `${SERVER_NAME}@${SERVER_VERSION}`,
    dsh: { found: false, mode: null, path: null, version: null, error: null },
    default_cwd: null,
    allowed_roots: configuredAllowedRoots(),
    max_run_seconds: maxRun,
    max_concurrent_runs: null,
    keep_runs: keepRuns(),
    state_dir: stateDirectory(),
    credentials: {
      deepseek_env: Boolean((process.env.DEEPSEEK_API_KEY || '').trim()),
      dsh_home_env_file: envFileHasKey(path.join(home, '.env')),
      cwd_env_file: envFileHasKey(path.join(process.cwd(), '.env')),
      credential_store: fileNonEmpty(path.join(home, '.credentials.yaml')),
    },
    headless_profile: null,
    headless_patch: false,
    headless_patch_bom: false,
    hints: [],
  };
  try {
    const dsh = resolveDsh();
    report.dsh.found = true;
    report.dsh.mode = dsh.mode;
    report.dsh.path = dsh.label;
    const version = dshVersion(dsh);
    report.dsh.version = version.version;
    report.dsh.error = version.ok ? null : version.error;
  } catch (error) {
    report.dsh.error = error.message;
  }
  try {
    report.default_cwd = defaultCwd();
  } catch (error) {
    report.default_cwd = { error: error.message };
  }
  try {
    report.max_concurrent_runs = maxConcurrentRuns();
  } catch (error) {
    report.max_concurrent_runs = { error: error.message };
  }
  report.headless_profile = existsSync(path.join(home, 'profiles', 'headless'));
  report.headless_patch = fileHas(headlessPatch, '- id:');
  report.headless_patch_bom = fileHasBom(headlessPatch);
  const patchText = (() => {
    try {
      return readFileSync(headlessPatch, 'utf8');
    } catch {
      return '';
    }
  })();
  report.headless_provider = patchText.match(/provider:\s*([^\s#]+)/)?.[1] || null;
  report.headless_model = patchText.match(/\bmodel:\s*([^\s#]+)/)?.[1] || null;
  const headlessModules = path.join(home, 'profiles', 'headless', 'node_modules');
  report.headless_node_modules = existsSync(headlessModules);
  try {
    report.headless_plugins = readdirSync(headlessModules).filter((name) => !name.startsWith('.')).slice(0, 20);
  } catch {
    report.headless_plugins = [];
  }
  if (!report.dsh.found) {
    report.hints.push('Install the dsh command from the DeepSeek Harness app menu, or set DSH_BIN to its path.');
  }
  if (report.dsh.found && !report.dsh.version) {
    report.hints.push('The dsh binary was found but `dsh --version` failed; run it manually to see the error.');
  }
  if (!report.credentials.credential_store && !report.credentials.deepseek_env && !report.credentials.dsh_home_env_file && !report.credentials.cwd_env_file) {
    report.hints.push(
      `No credential source is visible. Configure your provider in the desktop app, or put DEEPSEEK_API_KEY in ${path.join(home, '.env')} / ` +
        'the workspace .env / this MCP server entry’s env.',
    );
  }
  if (report.headless_patch) {
    report.hints.push(
      `The headless profile has a user patch; its provider, model and credentials come from ${headlessPatch}.`,
    );
  }
  if (report.headless_patch_bom) {
    report.hints.push(
      `${headlessPatch} starts with a UTF-8 BOM; dsh will refuse to parse it. Re-save the file as UTF-8 without BOM.`,
    );
  }
  if (typeof report.default_cwd === 'string' && path.parse(report.default_cwd).root === report.default_cwd) {
    report.hints.push(
      'The default cwd is the filesystem root, which is a broad place for a worker to start. Point the MCP entry at a repository, ' +
        'or set DSH_CONNECTOR_DEFAULT_CWD.',
    );
  }
  return JSON.stringify(report, null, 2);
}

function dshAvailability() {
  const capabilities = { resume: true, model: false, permission: true, addDirs: true, approvalPolicy: true };
  try {
    const dsh = resolveDsh();
    const version = dshVersion(dsh);
    return {
      id: 'dsh',
      label: 'DeepSeek Harness',
      available: true,
      command: dsh.label,
      mode: dsh.mode,
      version: version.version,
      error: version.error,
      capabilities,
    };
  } catch (error) {
    return {
      id: 'dsh',
      label: 'DeepSeek Harness',
      available: false,
      command: null,
      mode: null,
      version: null,
      error: error.message,
      capabilities,
    };
  }
}

function capabilityLine(capabilities) {
  if (!capabilities) return '';
  const parts = [];
  if (capabilities.resume) parts.push('resume');
  if (capabilities.model) parts.push('model');
  if (capabilities.addDirs) parts.push('add_dirs');
  if (capabilities.approvalPolicy) parts.push('approval_policy');
  return parts.length > 0 ? `  [${parts.join(', ')}]` : '';
}

function agentListText() {
  const rows = [dshAvailability(), ...listExternalAgents()];
  const available = rows.filter((row) => row.available);
  const missing = rows.filter((row) => !row.available);
  const lines = ['Worker agents on this machine:', ''];
  for (const row of available) {
    lines.push(`- ${row.id.padEnd(10)} ${row.label}${row.version ? `  ${row.version}` : ''}${capabilityLine(row.capabilities)}`);
    if (row.warning) lines.push(`  ! ${row.warning}`);
  }
  if (missing.length > 0) {
    lines.push('', 'Not available:');
    for (const row of missing) {
      lines.push(`- ${row.id.padEnd(10)} ${row.label}: ${row.hint || row.error || 'not installed'}`);
    }
  }
  lines.push(
    '',
    'Usage: agent_delegate(agent="<id>", task="...", cwd="/abs/repo", wait_seconds=0), then agent_status(run_id).',
    'Aliases: gpt/chatgpt/openai -> codex, workbuddy/wb -> codebuddy, deepseek -> dsh, claude-code -> claude, google-gemini -> gemini, hermes-agent -> hermes, bytedance/豆包 -> doubao.',
    'Results are cached per process; pass refresh=true after installing a CLI or signing in.',
  );
  return lines.join('\n');
}

function hasGeminiApiAuth() {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return true;
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' || process.env.GOOGLE_GENAI_USE_VERTEXAI === '1') return true;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) return true;
  return false;
}

function probeAgentHealth(id, spec) {
  if (id === 'codex') {
    const probe = runSync(spec.command, [...spec.baseArgs, 'login', 'status'], {
      env: { ...process.env, ...spec.env },
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    return {
      checked: true,
      ok: probe.status === 0,
      output: (probe.stdout || probe.stderr || '').trim().slice(0, 300),
    };
  }
  if (id === 'doubao') {
    const probe = runSync(spec.command, [...spec.baseArgs, 'status', '--json'], {
      env: { ...process.env, ...spec.env },
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(probe.stdout || '{}');
    } catch {
      parsed = null;
    }
    return {
      checked: true,
      ok: Boolean(parsed?.installed && parsed?.running),
      installed: parsed?.installed ?? null,
      running: parsed?.running ?? null,
      cdp: parsed?.cdpEndpoint ?? null,
      profile: parsed?.profile?.name ?? null,
      output: parsed ? null : (probe.stderr || probe.stdout || '').trim().slice(0, 300),
    };
  }
  if (id === 'gemini') {
    return { checked: true, ok: hasGeminiApiAuth(), auth: hasGeminiApiAuth() ? 'api_key_or_vertex' : 'none', note: hasGeminiApiAuth() ? null : 'Set GEMINI_API_KEY or Vertex credentials; see docs/stability.md.' };
  }
  if (id === 'codebuddy') {
    return { checked: false, note: 'The bundled CLI has its own login. Run it once and use /login; the connector cannot check that non-interactively.' };
  }
  if (id === 'dsh') {
    return { checked: true, ok: true, note: 'Use dsh_doctor for the full DSH profile/credential report.' };
  }
  return { checked: false, note: 'No non-interactive auth probe is available for this worker.' };
}

function agentDoctor(args) {
  if (args.agent === undefined || args.agent === null || args.agent === '') {
    return JSON.stringify(
      {
        platform: platform(),
        node: process.version,
        agents: [dshAvailability(), ...listExternalAgents()],
        note: 'agent_delegate routes each task to the selected agent; each agent keeps its own login and model.',
      },
      null,
      2,
    );
  }
  let id;
  try {
    id = resolveAgentId(args.agent);
  } catch (error) {
    throw new InputError(error.message);
  }
  if (id === 'dsh') {
    const report = JSON.parse(doctorReport());
    if (args.probe) report.health = { checked: true, ok: true, note: 'Use dsh_doctor for the full profile/credential report.' };
    return JSON.stringify(report, null, 2);
  }
  const spec = detectAgent(id);
  const meta = agentMeta(id);
  return JSON.stringify(
    {
      id,
      label: meta.label,
      aliases: meta.aliases,
      available: spec.available,
      command: spec.available ? spec.label : null,
      version: spec.version,
      error: spec.error,
      hint: spec.available ? null : spec.hint,
      capabilities: meta.capabilities,
      format: meta.format,
      warning: meta.warning || null,
      verified: meta.verified || null,
      health: args.probe ? probeAgentHealth(id, spec) : undefined,
    },
    null,
    2,
  );
}

function progressHook(context, label) {
  if (context.progressToken === undefined) return undefined;
  let count = 0;
  return (event) => {
    if (event.type !== 'tool_call' && event.type !== 'status' && event.type !== 'text') return;
    count += 1;
    send({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: context.progressToken,
        progress: count,
        message:
          event.type === 'tool_call'
            ? `${label}: ${event.tool}`
            : event.type === 'status'
              ? `${label}: ${event.phase}`
              : `${label}: writing`,
      },
    });
  };
}

const FALLBACK_KINDS = new Set(['spawn', 'auth', 'quota_or_rate_limit', 'config']);

function launchForAgent(agentId, p) {
  if (agentId === 'dsh') {
    if (p.model) throw new InputError('DeepSeek Harness does not accept a per-run model; configure the headless profile instead.');
    const mode = permissionMode(p.permissionMode);
    assertDangerAllowed(mode);
    return startRun({
      task: p.task,
      cwd: p.cwd,
      sessionId: p.sessionId,
      permissionMode: mode,
      approvalPolicy: p.approvalPolicy,
      addDirs: p.addDirs,
      onEvent: p.onEvent,
      idempotencyKey: p.idempotencyKey,
    });
  }
  const adapter = externalAdapter(agentId);
  if (agentId === 'gemini' && !hasGeminiApiAuth() && process.env.DSH_CONNECTOR_ALLOW_GEMINI_OAUTH !== '1') {
    throw new InputError(
      'Gemini CLI is installed, but no API-key/Vertex credentials are visible. Google prohibits third-party tools ' +
        'piggybacking Gemini CLI OAuth and has suspended accounts for it. Set GEMINI_API_KEY (AI Studio) or Vertex ' +
        'credentials, or set DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1 to accept the risk.',
    );
  }
  if (p.sessionId && !adapter.capabilities.resume) {
    throw new InputError(`${adapter.label} does not support session continuation; omit session_id.`);
  }
  // Silently dropping an option makes a caller believe a directory is writable
  // or an approval policy is active when it is not. Say so instead.
  if (p.addDirs.length > 0 && !adapter.capabilities.addDirs) {
    throw new InputError(
      `${adapter.label} does not accept add_dirs; pass a cwd that already contains everything the task needs, ` +
        'or use agent="dsh"/"claude"/"codebuddy"/"gemini" which do.',
    );
  }
  if (p.approvalPolicy && !adapter.capabilities.approvalPolicy) {
    throw new InputError(
      `approval_policy is a DeepSeek Harness option; ${adapter.label} manages approvals itself. Omit approval_policy or use agent="dsh".`,
    );
  }
  const limit = adapter.maxTaskChars || 200_000;
  if (p.task.length > limit) {
    throw new InputError(
      `${adapter.label} takes the task on its command line, so this task is too long (${p.task.length} > ${limit} chars). ` +
        'Shorten the brief, put details in a file in cwd, or use agent="dsh"/"codex" which read the task from stdin.',
    );
  }
  let mode;
  try {
    mode = resolvePermissionMode(p.permissionMode);
  } catch (error) {
    throw new InputError(error.message);
  }
  assertDangerAllowed(mode);
  return startAgentRun(adapter, {
    task: p.task,
    cwd: p.cwd,
    sessionId: p.sessionId,
    permissionMode: mode,
    approvalPolicy: null,
    addDirs: p.addDirs,
    model: p.model,
    waitSeconds: p.wait,
    onEvent: p.onEvent,
    idempotencyKey: p.idempotencyKey,
  });
}

function delegateParams(args) {
  const task = requireString(args.task, 'task');
  const cwd = args.cwd === undefined || args.cwd === null ? defaultCwd() : absoluteDir(args.cwd, 'cwd');
  const sid = sessionId(args.session_id);
  const extraDirs = addDirs(args.add_dirs);
  const wait = waitSeconds(args.wait_seconds, 240);
  const approval = approvalPolicy(args.approval_policy);
  let model = null;
  if (args.model !== undefined && args.model !== null) {
    model = requireString(args.model, 'model', { max: 200 });
    if (model.startsWith('-')) throw new InputError('model must not start with "-"');
  }
  let idempotencyKey = null;
  if (args.idempotency_key !== undefined && args.idempotency_key !== null) {
    idempotencyKey = requireString(args.idempotency_key, 'idempotency_key', { max: 128 });
  }
  return { task, cwd, sessionId: sid, permissionMode: args.permission_mode, approvalPolicy: approval, addDirs: extraDirs, model, wait, idempotencyKey, onEvent: undefined };
}

function delegateResult(run) {
  return {
    content: [{ type: 'text', text: formatRun(run) }],
    isError: run.status === 'failed' || run.status === 'cancelled',
  };
}

/** Start one worker run, remember it for idempotency/cancellation, and wait. */
async function runDelegate(agentId, params, context) {
  const scoped = { ...params, onEvent: progressHook(context, agentId) };
  const run = launchForAgent(agentId, scoped);
  if (scoped.idempotencyKey) {
    run.idempotencyKey = scoped.idempotencyKey;
    rememberIdempotency(scoped.idempotencyKey, run.id);
    persistRun(run);
  }
  rememberRequestRun(context, run);
  await waitRun(run, scoped.wait);
  if (run.status !== 'running' && context.requestId !== undefined) requestRuns.delete(String(context.requestId));
  return delegateResult(run);
}

async function autoDelegate(params, context) {
  if (params.sessionId) {
    throw new InputError(
      'auto routing cannot resume a session: session ids belong to one worker. Name that worker explicitly, or drop session_id.',
    );
  }
  const available = routeCandidates(params.task).filter((id) => id === 'dsh' || detectAgent(id).available);
  if (available.length === 0) {
    throw new InputError('auto routing found no available worker. Run agent_list / agent_doctor to install or sign in one.');
  }
  const attempts = [];
  let chosen = null;
  for (const id of available.slice(0, 4)) {
    const scoped = { ...params, onEvent: progressHook(context, id) };
    let run;
    try {
      run = launchForAgent(id, scoped);
    } catch (error) {
      attempts.push(`${id}: not started (${oneLine(error.message, 200)})`);
      continue;
    }
    await waitRun(run, scoped.wait);
    attempts.push(`${id}: ${run.status}${run.errorKind ? ` (${run.errorKind})` : ''}`);
    if (run.status === 'running' || run.status === 'completed') {
      chosen = run;
      break;
    }
    // Only fall back before the worker has touched anything.
    if (!FALLBACK_KINDS.has(run.errorKind) || run.toolCount > 0) {
      chosen = run;
      break;
    }
  }
  if (!chosen) throw new InputError(`auto routing failed for all candidates: ${attempts.join('; ')}`);
  if (params.idempotencyKey) {
    chosen.idempotencyKey = params.idempotencyKey;
    rememberIdempotency(params.idempotencyKey, chosen.id);
    persistRun(chosen);
  }
  rememberRequestRun(context, chosen);
  const router = `\n\n=== ROUTER ===\nauto: ${attempts.join(' -> ')}\nchosen: ${chosen.agent}`;
  return {
    content: [{ type: 'text', text: formatRun(chosen) + router }],
    isError: chosen.status === 'failed' || chosen.status === 'cancelled',
  };
}

function clearDetectionCaches() {
  clearAgentCache();
  dshCache = undefined;
}

async function callTool(name, args, context = {}) {
  switch (name) {
    case 'agent_list':
      if (args.refresh) clearDetectionCaches();
      return { content: [{ type: 'text', text: agentListText() }] };
    case 'agent_doctor':
      if (args.refresh) clearDetectionCaches();
      return { content: [{ type: 'text', text: agentDoctor(args) }] };
    case 'agent_status':
    case 'dsh_status':
      return statusTool(args);
    case 'agent_cancel':
    case 'dsh_cancel':
      return cancelTool(args);
    case 'agent_delegate': {
      const requested = requireString(args.agent, 'agent', { max: 64 });
      const params = delegateParams(args);
      const replay = await replayIdempotent(params.idempotencyKey, params.wait);
      if (replay) return replay;
      if (requested.toLowerCase() === 'auto') return autoDelegate(params, context);
      let agentId;
      try {
        agentId = resolveAgentId(requested);
      } catch (error) {
        throw new InputError(error.message);
      }
      return runDelegate(agentId, params, context);
    }
    case 'dsh_delegate': {
      const params = delegateParams(args);
      const replay = await replayIdempotent(params.idempotencyKey, params.wait);
      if (replay) return replay;
      return runDelegate('dsh', params, context);
    }
    case 'dsh_doctor':
      if (args.refresh) dshCache = undefined;
      return { content: [{ type: 'text', text: doctorReport() }] };
    default:
      throw new InputError(`Unknown tool: ${name}`);
  }
}

// -------------------------------------------------------------------- MCP

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function startMcp() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    replyError(null, -32700, 'Parse error');
    return;
  }
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    replyError(message.id ?? null, -32600, 'Invalid Request');
    return;
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    // Answer with a version we actually implement. Echoing an unknown client
    // version would claim support for semantics we have never seen.
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : PROTOCOL_VERSION;
    reply(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS,
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') return;
  if (method === 'ping') {
    reply(id, {});
    return;
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== 'string') {
      replyError(id, -32602, 'tools/call requires a tool name');
      return;
    }
    const context = {
      progressToken: params?._meta?.progressToken,
      requestId: id,
    };
    callTool(name, args, context).then(
      (result) => {
        if (isNotification) return;
        reply(id, result);
      },
      (error) => {
        if (isNotification) return;
        if (error instanceof InputError) {
          reply(id, { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true });
          return;
        }
        log('tool failed:', error?.stack || error?.message || String(error));
        reply(id, { content: [{ type: 'text', text: `Error: ${error.message || String(error)}` }], isError: true });
      },
    );
    return;
  }
  if (method === 'notifications/cancelled') {
    const runId = requestRuns.get(String(params?.requestId));
    if (runId) {
      const run = runs.get(runId);
      if (run && run.status === 'running') killTree(run);
      requestRuns.delete(String(params?.requestId));
    }
    return;
  }
  if (method.startsWith('notifications/')) return;
  replyError(id, -32601, `Method not found: ${method}`);
  });

  rl.on('close', () => {
    for (const run of runs.values()) if (run.status === 'running') killTree(run);
    setTimeout(() => process.exit(0), 250).unref();
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      for (const run of runs.values()) if (run.status === 'running') killTree(run);
      setTimeout(() => process.exit(0), 250).unref();
    });
  }

  process.on('uncaughtException', (error) => {
    log('uncaught exception:', error?.stack || error?.message || String(error));
  });
  process.on('unhandledRejection', (error) => {
    log('unhandled rejection:', error?.stack || error?.message || String(error));
  });

  log(`ready (node ${process.version}, ${platform()})`);
}

const HELP = `dsh-connector ${SERVER_VERSION}

Usage:
  dsh-connector                  Run the MCP stdio server (used by Antigravity).
  dsh-connector --doctor         Print DSH environment diagnostics as JSON.
  dsh-connector --list-agents    List worker agents available on this machine.
  dsh-connector --print-config   Print an Antigravity mcp_config.json entry for this machine.
  dsh-connector --version        Print the version.
  dsh-connector --help           Print this help.

Environment:
  DSH_BIN                          Path to the 'dsh' executable (or a .js/.mjs CLI shim).
  DSH_APP                          DeepSeek Harness desktop app directory (Electron fallback).
  DSH_HOME                         Harness home (default: ~/.dsh).
  DSH_CONNECTOR_DEFAULT_CWD        Default working directory for runs (default: process cwd).
  DSH_CONNECTOR_ALLOWED_ROOTS      ${path.delimiter}-separated directories runs may use (default: unrestricted).
  DSH_CONNECTOR_MAX_RUN_SECONDS    Kill a run after this many seconds (default: ${DEFAULT_MAX_RUN_SECONDS}).
  DSH_CONNECTOR_MAX_CONCURRENT_RUNS  Refuse new runs past this many live ones (default: ${DEFAULT_MAX_CONCURRENT_RUNS}).
  DSH_CONNECTOR_STATE_DIR          Run metadata directory (default: ~/.dsh-connector, mode 0700).
  DSH_CONNECTOR_KEEP_RUNS          How many run files to retain (default: ${DEFAULT_KEEP_RUNS}).
  DSH_CONNECTOR_ALLOW_DANGER=1     Allow permission_mode=danger-full-access.
  DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1  Allow Gemini CLI to use its own OAuth login.

Per-worker overrides: DSH_BIN, CODEX_BIN, CODEBUDDY_BIN/WORKBUDDY_BIN, CLAUDE_BIN,
GEMINI_BIN, HERMES_BIN, DOUBAO_BIN (also AGENT_<ID>_BIN).`;

function runCli() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) return false;
  const mode = argv[0];
  if (mode === '--version' || mode === '-v') {
    console.log(SERVER_VERSION);
    return true;
  }
  if (mode === '--help' || mode === '-h') {
    console.log(HELP);
    return true;
  }
  if (mode === '--doctor') {
    console.log(doctorReport());
    return true;
  }
  if (mode === '--list-agents') {
    console.log(agentListText());
    return true;
  }
  if (mode === '--print-config') {
    const serverPath = realpathSync(fileURLToPath(import.meta.url));
    console.log(JSON.stringify({ mcpServers: { dsh: buildEntry({ serverPath }) } }, null, 2));
    return true;
  }
  console.error(`Unknown argument: ${mode}\n`);
  console.error(HELP);
  process.exitCode = 2;
  return true;
}

if (!runCli()) startMcp();
