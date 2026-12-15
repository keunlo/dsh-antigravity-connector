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
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildEntry } from './lib/entry.mjs';
import { PARSERS } from './lib/parsers.mjs';
import {
  agentMeta,
  detectAgent,
  externalAdapter,
  listExternalAgents,
  resolveAgentId,
  resolvePermissionMode,
} from './lib/agents.mjs';

const SERVER_NAME = 'dsh-connector';
const SERVER_VERSION = '2.0.0';
const PROTOCOL_VERSION = '2025-06-18';
const IS_WIN = platform() === 'win32';
const IS_MAC = platform() === 'darwin';
const MAX_FINAL = 200_000;
const MAX_EVENTS = 2000;
const MAX_STDERR = 200;
const MAX_RUNS = 50;
const DEFAULT_MAX_RUN_SECONDS = 3600;

const INSTRUCTIONS = [
  'This connector routes work to several local coding agents on this machine: DeepSeek Harness, Codex/ChatGPT, WorkBuddy/CodeBuddy, Claude Code, Gemini CLI, Hermes, and Doubao (豆包).',
  'Call agent_list to see which workers are installed, then delegate complete tasks with agent_delegate(agent=..., task=..., cwd=...) instead of doing the work yourself.',
  'Give each worker a self-contained brief: goal, constraints, absolute paths, acceptance checks, and a request to report what it changed and what it verified.',
  'Long runs: use wait_seconds=0 then poll agent_status. Continue a conversation by passing the returned session_id with the same cwd where the agent supports it.',
  'Verify the worker\'s changes yourself (git diff, tests) before reporting back to the user.',
].join(' ');

const runs = new Map();
const requestRuns = new Map();
let dshCache;

// ---------------------------------------------------------------- utilities

function log(...parts) {
  process.stderr.write(`[dsh-connector] ${parts.join(' ')}\n`);
}

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      run.toolCalls.push({ tool, input: oneLine(JSON.stringify(event.input ?? {}), 300) });
      if (run.toolCalls.length > 200) run.toolCalls.shift();
      eventSink(run, { type: 'tool_call', tool, input: oneLine(JSON.stringify(event.input ?? {}), 300) });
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
      run.errors.push(oneLine(event.message, 500));
      eventSink(run, { type: 'error', message: oneLine(event.message, 500) });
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
  if (typeof run.settle === 'function') run.settle();
}

function startRun(options) {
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
    run.spawnError = `${error.message} (code=${error.code || '-'} path=${error.path || '-'} cmd=${built.command} args=${built.args.join(' ')})`;
    run.endedAt = Date.now();
    registerRun(run);
    run.settled = Promise.resolve();
    return run;
  }
  run.child = child;
  run.settled = new Promise((resolve) => {
    run.settle = resolve;
  });
  registerRun(run);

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
    run.stderr.push(oneLine(line, 2000));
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
    registerRun(run);
    run.settled = Promise.resolve();
    return run;
  }
  run.child = child;
  run.settled = new Promise((resolve) => {
    run.settle = resolve;
  });
  registerRun(run);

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
      const value = oneLine(message, 500);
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
    run.stderr.push(oneLine(line, 2000));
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
}

async function waitRun(run, seconds) {
  if (run.status !== 'running' || seconds <= 0) return;
  await Promise.race([run.settled, sleep(seconds * 1000)]);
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
        `This run is still working. Call dsh_status with run_id "${run.id}" to follow it, or dsh_cancel to stop it.`,
      );
    }
    if (tail > 0 && run.events.length > 0) {
      lines.push('', '=== RECENT EVENTS ===');
      for (const event of run.events.slice(-tail)) lines.push(formatEvent(event));
    }
  }

  if (run.status !== 'completed' && run.errors.length > 0) {
    lines.push('', '=== DSH ERRORS ===');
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

const TOOLS = [
  {
    name: 'dsh_delegate',
    title: 'Delegate a task to DeepSeek Harness',
    description:
      'Hand a complete task to DeepSeek Harness (DSH), a local coding agent, and return its final answer. DSH runs with its own tools (shell, file reads/edits, search, installed skills) inside cwd. ' +
      'Use this for implementation, refactoring, debugging, repo investigation, or any multi-step work you want DSH to perform instead of doing it yourself. ' +
      'Write a self-contained brief: goal, constraints, absolute paths, how to verify, and ask DSH to list what it changed. ' +
      'DSH performs ONE turn per call; pass session_id (and the same cwd) to continue a previous conversation. ' +
      'For long jobs use wait_seconds=0, then poll dsh_status; otherwise this call blocks up to wait_seconds (default 240).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          minLength: 1,
          maxLength: 200000,
          description: 'Complete task brief for DSH, including goal, constraints, absolute paths, and acceptance checks.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory for the run (the repository). Defaults to the MCP server working directory.',
        },
        session_id: {
          type: 'string',
          description: 'DSH session id returned by an earlier dsh_delegate call, to continue that conversation. Must be used with the same cwd.',
        },
        permission_mode: {
          type: 'string',
          description: 'DSH permission preset for this run (for example read-only, workspace-write, danger-full-access). Omit to use the session/default policy.',
        },
        approval_policy: {
          type: 'string',
          enum: ['ask', 'never'],
          description: 'Headless has no approval UI: "never" rejects calls that need human approval; "ask" keeps the default selection.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra absolute directories DSH may write to (repeatable --add-dir), e.g. a shared .git directory.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 1800,
          description: 'How long this call waits for the run before returning "running" (default 240). Use 0 to start asynchronously.',
        },
      },
      required: ['task'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'dsh_status',
    title: 'Follow a DeepSeek Harness run',
    description:
      'Read the state, recent events, tool activity, and final answer of a DSH run started by dsh_delegate. Use after dsh_delegate returns running, or to inspect a long run. ' +
      'Returns the session_id needed to continue the conversation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by dsh_delegate.' },
        tail: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'How many recent events to include (default 8).',
        },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_cancel',
    title: 'Cancel a DeepSeek Harness run',
    description: 'Stop a running DSH process tree. The session log is kept, but an interrupted run may not be resumable.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by dsh_delegate.' },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_doctor',
    title: 'Check the DeepSeek Harness connector environment',
    description:
      'Diagnose the local DSH setup: which dsh binary is used, its version, headless profile presence, credential visibility, platform, and the MCP server runtime. ' +
      'Run this when dsh_delegate reports a startup or authentication problem.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_list',
    title: 'List available worker agents',
    description:
      'List every worker agent this connector can reach on this machine (DeepSeek Harness, Codex/ChatGPT, WorkBuddy/CodeBuddy, Claude Code, Gemini CLI, Hermes, Doubao, aliases), with availability, version, and install/auth hints. ' +
      'Call this first when you need to decide which agent should do the work.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_delegate',
    title: 'Delegate a task to a worker agent',
    description:
      'Hand a complete task to one worker agent and return its final answer. Choose the worker with the agent field: dsh (DeepSeek Harness), codex (OpenAI Codex/ChatGPT), codebuddy (WorkBuddy/CodeBuddy), claude (Claude Code), gemini (Gemini CLI), hermes (Hermes), doubao (豆包). ' +
      'Each agent keeps its own login, model, tools and sandbox; the connector only routes the task. ' +
      'Give a self-contained brief: goal, constraints, absolute paths, acceptance checks, and ask for a report of what changed and what was verified. ' +
      'One turn per call. Pass session_id (and the same cwd) to continue a conversation where the agent supports it. ' +
      'For long jobs use wait_seconds=0 and poll agent_status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: {
          type: 'string',
          description:
            'Worker id. Aliases also work: gpt/chatgpt/openai -> codex, workbuddy/wb -> codebuddy, deepseek -> dsh, claude-code -> claude, google-gemini -> gemini, hermes-agent -> hermes, bytedance/豆包 -> doubao.',
        },
        task: {
          type: 'string',
          minLength: 1,
          maxLength: 200000,
          description: 'Complete task brief for the worker, including goal, constraints, absolute paths, and acceptance checks.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory (the repository). Defaults to DSH_CONNECTOR_DEFAULT_CWD or the MCP server cwd.',
        },
        session_id: {
          type: 'string',
          description: 'Session/conversation id returned by an earlier call, to continue that agent conversation. Must be used with the same cwd.',
        },
        permission_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access', 'plan', 'default'],
          description:
            'Normalized permission level, mapped to each agent’s own flags. workspace-write is the safe default for code edits. Claude/CodeBuddy map to acceptEdits, Codex to --sandbox workspace-write, Gemini to auto_edit.',
        },
        approval_policy: {
          type: 'string',
          enum: ['ask', 'never'],
          description: 'Only used by DeepSeek Harness headless. Other agents decide their own approvals.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra absolute directories the worker may use (mapped to --add-dir / --include-directories where supported).',
        },
        model: {
          type: 'string',
          description: 'Optional model override for agents that accept --model/-m. Omit to use the agent’s configured default.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 3600,
          description: 'How long this call waits before returning "running" (default 240). Use 0 to start asynchronously.',
        },
      },
      required: ['agent', 'task'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'agent_status',
    title: 'Follow a worker-agent run',
    description:
      'Read the state, recent events, tool activity, and final answer of a run started by agent_delegate (or a dsh_* alias). ' +
      'Also returns the session_id needed to continue the conversation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by agent_delegate.' },
        tail: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'How many recent events to include (default 8).',
        },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_cancel',
    title: 'Cancel a worker-agent run',
    description: 'Stop a running worker process tree. The agent session log may remain, but an interrupted run may not be resumable.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by agent_delegate.' },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'agent_doctor',
    title: 'Diagnose worker agents',
    description:
      'Diagnose one worker (agent field) or list every worker’s detection, command, version, capabilities, and install/auth hints. ' +
      'Use when agent_delegate reports that an agent is unavailable or fails to start.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: {
          type: 'string',
          description: 'Optional worker id or alias. Omit to diagnose all workers.',
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function findRun(runId) {
  const run = runs.get(runId);
  if (!run) {
    throw new InputError(
      `Unknown run_id "${runId}". Runs are tracked in memory by this connector process; if Antigravity restarted the MCP server, start a new agent_delegate call.`,
    );
  }
  return run;
}

function envFileHasKey(file) {
  try {
    return /^\s*(?:export\s+)?DEEPSEEK_API_KEY\s*=\s*['"]?[^\s'"#]+/m.test(readFileSync(file, 'utf8'));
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
    credentials: {
      deepseek_env: Boolean((process.env.DEEPSEEK_API_KEY || '').trim()),
      dsh_home_env_file: envFileHasKey(path.join(home, '.env')),
      cwd_env_file: envFileHasKey(path.join(process.cwd(), '.env')),
      credential_store: fileNonEmpty(path.join(home, '.credentials.yaml')),
    },
    headless_profile: null,
    headless_patch: false,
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
  report.headless_profile = existsSync(path.join(home, 'profiles', 'headless'));
  report.headless_patch = fileHas(headlessPatch, '- id:');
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
  return JSON.stringify(report, null, 2);
}

function dshAvailability() {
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
      capabilities: { resume: true, model: false, permission: true },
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
      capabilities: { resume: true, model: false, permission: true },
    };
  }
}

function agentListText() {
  const rows = [dshAvailability(), ...listExternalAgents()];
  const available = rows.filter((row) => row.available);
  const missing = rows.filter((row) => !row.available);
  const lines = ['Worker agents on this machine:', ''];
  for (const row of available) {
    lines.push(`- ${row.id.padEnd(10)} ${row.label}${row.version ? `  ${row.version}` : ''}`);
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
  );
  return lines.join('\n');
}

function hasGeminiApiAuth() {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return true;
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' || process.env.GOOGLE_GENAI_USE_VERTEXAI === '1') return true;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) return true;
  return false;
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
  if (id === 'dsh') return doctorReport();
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

async function callTool(name, args, context = {}) {
  switch (name) {
    case 'agent_list':
      return { content: [{ type: 'text', text: agentListText() }] };
    case 'agent_doctor':
      return { content: [{ type: 'text', text: agentDoctor(args) }] };
    case 'agent_status': {
      const run = findRun(requireString(args.run_id, 'run_id', { max: 64 }));
      const tail = args.tail === undefined || args.tail === null ? 8 : Number(args.tail);
      if (!Number.isInteger(tail) || tail < 0 || tail > 50) throw new InputError('tail must be an integer between 0 and 50');
      return { content: [{ type: 'text', text: formatRun(run, { tail, runningHint: true }) }] };
    }
    case 'agent_cancel': {
      const run = findRun(requireString(args.run_id, 'run_id', { max: 64 }));
      if (run.status !== 'running') {
        return { content: [{ type: 'text', text: `Run ${run.id} is already ${run.status}.` }] };
      }
      killTree(run);
      await waitRun(run, 6);
      return { content: [{ type: 'text', text: formatRun(run, { tail: 5, runningHint: false }) }] };
    }
    case 'agent_delegate': {
      let agentId;
      try {
        agentId = resolveAgentId(args.agent);
      } catch (error) {
        throw new InputError(error.message);
      }
      const task = requireString(args.task, 'task');
      const cwd = args.cwd === undefined || args.cwd === null ? defaultCwd() : absoluteDir(args.cwd, 'cwd');
      const sid = sessionId(args.session_id);
      const extraDirs = addDirs(args.add_dirs);
      const wait = waitSeconds(args.wait_seconds, 240);
      let model = null;
      if (args.model !== undefined && args.model !== null) {
        model = requireString(args.model, 'model', { max: 200 });
        if (model.startsWith('-')) throw new InputError('model must not start with "-"');
      }
      const onEvent = progressHook(context, agentId);

      let run;
      if (agentId === 'dsh') {
        if (model) throw new InputError('DeepSeek Harness does not accept a per-run model; configure the headless profile instead.');
        const mode = permissionMode(args.permission_mode);
        const approval = approvalPolicy(args.approval_policy);
        try {
          run = startRun({ task, cwd, sessionId: sid, permissionMode: mode, approvalPolicy: approval, addDirs: extraDirs, onEvent });
        } catch (error) {
          throw new InputError(error.message);
        }
      } else {
        const adapter = externalAdapter(agentId);
        if (agentId === 'gemini' && !hasGeminiApiAuth() && process.env.DSH_CONNECTOR_ALLOW_GEMINI_OAUTH !== '1') {
          throw new InputError(
            'Gemini CLI is installed, but no API-key/Vertex credentials are visible. Google prohibits third-party tools ' +
              'piggybacking Gemini CLI OAuth and has suspended accounts for it. Set GEMINI_API_KEY (AI Studio) or Vertex ' +
              'credentials, or set DSH_CONNECTOR_ALLOW_GEMINI_OAUTH=1 to accept the risk.',
          );
        }
        if (sid && !adapter.capabilities.resume) {
          throw new InputError(`${adapter.label} does not support session continuation; omit session_id.`);
        }
        const limit = adapter.maxTaskChars || 200_000;
        if (task.length > limit) {
          throw new InputError(
            `${adapter.label} takes the task on its command line, so this task is too long (${task.length} > ${limit} chars). ` +
              'Shorten the brief, put details in a file in cwd, or use agent="dsh"/"codex" which read the task from stdin.',
          );
        }
        let mode;
        try {
          mode = resolvePermissionMode(args.permission_mode);
        } catch (error) {
          throw new InputError(error.message);
        }
        run = startAgentRun(adapter, {
          task,
          cwd,
          sessionId: sid,
          permissionMode: mode,
          approvalPolicy: null,
          addDirs: extraDirs,
          model,
          waitSeconds: wait,
          onEvent,
        });
      }
      if (context.requestId !== undefined) requestRuns.set(String(context.requestId), run.id);
      await waitRun(run, wait);
      if (run.status !== 'running' && context.requestId !== undefined) requestRuns.delete(String(context.requestId));
      return {
        content: [{ type: 'text', text: formatRun(run) }],
        isError: run.status === 'failed' || run.status === 'cancelled',
      };
    }
    case 'dsh_delegate': {
      const task = requireString(args.task, 'task');
      const cwd = args.cwd === undefined || args.cwd === null ? defaultCwd() : absoluteDir(args.cwd, 'cwd');
      const sid = sessionId(args.session_id);
      const mode = permissionMode(args.permission_mode);
      const approval = approvalPolicy(args.approval_policy);
      const extraDirs = addDirs(args.add_dirs);
      const wait = waitSeconds(args.wait_seconds, 240);

      let progressCount = 0;
      const onEvent = context.progressToken === undefined
        ? undefined
        : (event) => {
            if (event.type !== 'tool_call' && event.type !== 'status') return;
            progressCount += 1;
            send({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                progressToken: context.progressToken,
                progress: progressCount,
                message: event.type === 'tool_call' ? `DSH: ${event.tool}` : `DSH: ${event.phase}`,
              },
            });
          };

      let run;
      try {
        run = startRun({ task, cwd, sessionId: sid, permissionMode: mode, approvalPolicy: approval, addDirs: extraDirs, onEvent });
      } catch (error) {
        throw new InputError(error.message);
      }
      if (context.requestId !== undefined) requestRuns.set(String(context.requestId), run.id);
      await waitRun(run, wait);
      if (run.status !== 'running' && context.requestId !== undefined) requestRuns.delete(String(context.requestId));
      return {
        content: [{ type: 'text', text: formatRun(run) }],
        isError: run.status === 'failed' || run.status === 'cancelled',
      };
    }
    case 'dsh_status': {
      const run = findRun(requireString(args.run_id, 'run_id', { max: 64 }));
      const tail = args.tail === undefined || args.tail === null ? 8 : Number(args.tail);
      if (!Number.isInteger(tail) || tail < 0 || tail > 50) throw new InputError('tail must be an integer between 0 and 50');
      return { content: [{ type: 'text', text: formatRun(run, { tail, runningHint: true }) }] };
    }
    case 'dsh_cancel': {
      const run = findRun(requireString(args.run_id, 'run_id', { max: 64 }));
      if (run.status !== 'running') {
        return { content: [{ type: 'text', text: `Run ${run.id} is already ${run.status}.` }] };
      }
      killTree(run);
      await waitRun(run, 6);
      return { content: [{ type: 'text', text: formatRun(run, { tail: 5, runningHint: false }) }] };
    }
    case 'dsh_doctor':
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
    reply(id, {
      protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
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
  DSH_BIN                         Path to the 'dsh' executable (or a .js/.mjs CLI shim).
  DSH_APP                         DeepSeek Harness desktop app directory (Electron fallback).
  DSH_HOME                        Harness home (default: ~/.dsh).
  DSH_CONNECTOR_DEFAULT_CWD       Default working directory for runs (default: process cwd).
  DSH_CONNECTOR_ALLOWED_ROOTS     ${path.delimiter}-separated directories runs may use (default: unrestricted).
  DSH_CONNECTOR_MAX_RUN_SECONDS   Kill a run after this many seconds (default: ${DEFAULT_MAX_RUN_SECONDS}).`;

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
