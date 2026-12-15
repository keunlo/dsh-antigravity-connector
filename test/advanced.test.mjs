#!/usr/bin/env node
/** Advanced connector tests: resume permissions, idempotency, capacity, persistence, guards. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const server = path.join(root, 'server.mjs');
const ws = path.join(root, '.test-advanced');
const home = path.join(root, '.test-advanced-home');
const argsFile = path.join(home, 'codex-args.jsonl');

mkdirSync(ws, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(path.join(ws, 'hello.txt'), 'hello\n');

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`  PASS  ${name}`);
  else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const baseEnv = {
  ...process.env,
  DSH_BIN: path.join(here, 'stub-dsh.mjs'),
  CODEX_BIN: path.join(here, 'stub-codex.mjs'),
  HERMES_BIN: path.join(here, 'stub-hermes.mjs'),
  CLAUDE_BIN: path.join(here, 'stub-claude.mjs'),
  CODEBUDDY_BIN: path.join(here, 'stub-claude.mjs'),
  GEMINI_BIN: path.join(here, 'stub-gemini.mjs'),
  DOUBAO_BIN: path.join(here, 'stub-doubao.mjs'),
  DSH_HOME: home,
  DSH_CONNECTOR_ALLOWED_ROOTS: ws,
  DSH_CONNECTOR_DEFAULT_CWD: ws,
  DSH_CONNECTOR_STATE_DIR: path.join(home, 'state'),
  GEMINI_API_KEY: 'test-key',
  STUB_ARGS_FILE: argsFile,
};

function connect(env, cwd = root) {
  const child = spawn(process.execPath, [server], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (data) => process.stderr.write(`[connector] ${data}`));
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  const rpc = (method, params, timeoutMs = 90_000) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  };
  const text = (message) => (message.result?.content ?? []).map((item) => item.text).join('\n');
  const init = async () => {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'advanced', version: '0' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  };
  const close = async () => {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  return { child, rpc, text, init, close };
}

async function delegate(client, agent, task, extra = {}) {
  return client.rpc('tools/call', { name: 'agent_delegate', arguments: { agent, task, cwd: ws, wait_seconds: 30, ...extra } });
}

async function scenarioMain() {
  const client = connect(baseEnv);
  await client.init();

  const first = await delegate(client, 'codex', 'first turn');
  const firstText = client.text(first);
  const session = firstText.match(/session_id: (\S+)/)?.[1];
  check('codex baseline completed', firstText.includes('status: completed') && Boolean(session), firstText.slice(0, 300));

  const resumed = await delegate(client, 'codex', 'second turn', { session_id: session, permission_mode: 'read-only' });
  check('codex resume completed', client.text(resumed).includes('status: completed'), client.text(resumed).slice(0, 300));
  const argLines = existsSync(argsFile)
    ? readFileSync(argsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const resumeArgs = argLines.find((args) => args.includes('resume'));
  check(
    'codex resume carries sandbox_mode from permission_mode',
    Boolean(resumeArgs && resumeArgs.join(' ').includes('sandbox_mode="read-only"')),
    resumeArgs ? resumeArgs.join(' ') : 'no resume args recorded',
  );

  const keyed = await delegate(client, 'hermes', 'idempotent task', { idempotency_key: 'key-1' });
  const keyedText = client.text(keyed);
  const keyedRun = keyedText.match(/run_id: (\S+)/)?.[1];
  const keyedAgain = await delegate(client, 'hermes', 'idempotent task', { idempotency_key: 'key-1' });
  check(
    'idempotency_key returns the earlier run',
    Boolean(keyedRun) && client.text(keyedAgain).includes(`run_id: ${keyedRun}`),
    client.text(keyedAgain).slice(0, 300),
  );

  const danger = await delegate(client, 'codex', 'danger', { permission_mode: 'danger-full-access' });
  check(
    'danger-full-access is blocked without opt-in',
    danger.result?.isError === true && client.text(danger).includes('DSH_CONNECTOR_ALLOW_DANGER'),
    client.text(danger).slice(0, 300),
  );

  const auth = await delegate(client, 'claude', 'CLAUDEAUTH please');
  check(
    'auth failures are classified',
    auth.result?.isError === true && client.text(auth).includes('error_kind: auth') && client.text(auth).includes('not signed in'),
    client.text(auth).slice(0, 400),
  );

  const auto = await delegate(client, 'auto', 'implement a small widget');
  check(
    'auto routes coding tasks to codex',
    auto.result?.isError === false && client.text(auto).includes('=== ROUTER ===') && client.text(auto).includes('chosen: codex'),
    client.text(auto).slice(0, 400),
  );

  const fallback = await delegate(client, 'auto', 'AUTH_CODEX implement a widget');
  check(
    'auto falls back after an auth failure',
    fallback.result?.isError === false && client.text(fallback).includes('codex: failed (auth)') && client.text(fallback).includes('chosen: claude'),
    client.text(fallback).slice(0, 500),
  );

  const workbuddy = await delegate(client, 'workbuddy', 'edit this');
  check(
    'workbuddy completes and returns a final answer',
    workbuddy.result?.isError === false && client.text(workbuddy).includes('status: completed') && client.text(workbuddy).includes('CLAUDE-STUB'),
    client.text(workbuddy).slice(0, 300),
  );

  const codexHealth = await client.rpc('tools/call', { name: 'agent_doctor', arguments: { agent: 'codex', probe: true } });
  const codexReport = JSON.parse(client.text(codexHealth));
  check('codex health probe reports login', codexReport.health?.ok === true && /Logged in/i.test(codexReport.health.output || ''), JSON.stringify(codexReport.health));

  const doubaoHealth = await client.rpc('tools/call', { name: 'agent_doctor', arguments: { agent: 'doubao', probe: true } });
  const doubaoReport = JSON.parse(client.text(doubaoHealth));
  check('doubao health probe reports CDP', doubaoReport.health?.ok === true && Boolean(doubaoReport.health.cdp), JSON.stringify(doubaoReport.health));

  const persistedRun = keyedRun;
  await client.close();

  const second = connect(baseEnv);
  await second.init();
  const status = await second.rpc('tools/call', { name: 'agent_status', arguments: { run_id: persistedRun } });
  const statusText = second.text(status);
  check(
    'run state survives a connector restart',
    statusText.includes('status: completed') && statusText.includes(`run_id: ${persistedRun}`),
    statusText.slice(0, 300),
  );
  await second.close();
}

async function scenarioCapacity() {
  const env = { ...baseEnv, DSH_CONNECTOR_MAX_CONCURRENT_RUNS: '1', DSH_CONNECTOR_STATE_DIR: path.join(home, 'state-cap') };
  const client = connect(env);
  await client.init();
  const slow = await delegate(client, 'hermes', 'SLOW task', { wait_seconds: 0 });
  const slowText = client.text(slow);
  const runId = slowText.match(/run_id: (\S+)/)?.[1];
  check('async external run starts', slowText.includes('status: running') && Boolean(runId), slowText.slice(0, 300));

  const second = await delegate(client, 'hermes', 'second task', { wait_seconds: 0 });
  check(
    'concurrency cap rejects a second run',
    second.result?.isError === true && client.text(second).includes('Too many running agents'),
    client.text(second).slice(0, 300),
  );

  const cancelled = await client.rpc('tools/call', { name: 'agent_cancel', arguments: { run_id: runId } });
  check('external cancel works', client.text(cancelled).includes('status: cancelled'), client.text(cancelled).slice(0, 300));
  await client.close();
}

async function scenarioGeminiGuard() {
  const env = { ...baseEnv, DSH_CONNECTOR_STATE_DIR: path.join(home, 'state-gem') };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.GOOGLE_GENAI_USE_VERTEXAI;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.DSH_CONNECTOR_ALLOW_GEMINI_OAUTH;
  const client = connect(env);
  await client.init();
  const gemini = await delegate(client, 'gemini', 'explain');
  check(
    'Gemini refuses to run without API-key/Vertex credentials',
    gemini.result?.isError === true && client.text(gemini).includes('DSH_CONNECTOR_ALLOW_GEMINI_OAUTH'),
    client.text(gemini).slice(0, 300),
  );
  await client.close();
}

try {
  await scenarioMain();
  await scenarioCapacity();
  await scenarioGeminiGuard();
} catch (error) {
  failures.push(`exception: ${error.message}`);
  console.error('ADVANCED TEST ERROR:', error.stack);
} finally {
  console.log(failures.length === 0 ? '\nALL ADVANCED CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
  rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failures.length === 0 ? 0 : 1);
}
