#!/usr/bin/env node
/** End-to-end test: MCP client -> connector -> stub dsh. */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const stub = path.join(here, 'stub-dsh.mjs');
const server = path.join(root, 'server.mjs');
const ws = path.join(root, '.test-ws');
const home = path.join(root, '.test-home');

mkdirSync(ws, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(path.join(ws, 'hello.txt'), 'hello\n');

const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const dshBin = process.platform === 'win32' ? path.join(ws, 'stub-dsh.cmd') : stub;
if (process.platform === 'win32') {
  // Exercise the cmd.exe shim path on Windows CI.
  writeFileSync(dshBin, `@echo off\r\n"${process.execPath}" "${stub}" %*\r\n`, 'utf8');
}

const child = spawn(process.execPath, [server], {
  // Keep the connector's process cwd outside the disposable workspace so
  // Windows can delete it while the connector is still shutting down.
  cwd: root,
  env: {
    ...process.env,
    DSH_BIN: dshBin,
    DSH_HOME: home,
    DEEPSEEK_API_KEY: '',
    DSH_CONNECTOR_ALLOWED_ROOTS: ws,
    DSH_CONNECTOR_DEFAULT_CWD: ws,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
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

function rpc(method, params, timeoutMs = 30_000) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
  });
}

function textOf(message) {
  return (message.result?.content ?? []).map((item) => item.text).join('\n');
}

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '0' },
  });
  check('initialize returns server info', init.result?.serverInfo?.name === 'dsh-connector');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  check(
    'tools/list exposes the four tools',
    ['dsh_delegate', 'dsh_status', 'dsh_cancel', 'dsh_doctor'].every((name) => names.includes(name)),
    names.join(','),
  );

  const first = await rpc('tools/call', { name: 'dsh_delegate', arguments: { task: 'hello world' } });
  const firstText = textOf(first);
  check('delegate completes', firstText.includes('status: completed') && firstText.includes('STUB-DONE'), firstText.slice(0, 300));
  check('default cwd comes from DSH_CONNECTOR_DEFAULT_CWD', firstText.includes(`cwd: ${ws}`), firstText.slice(0, 200));
  const session = firstText.match(/session_id: (\S+)/)?.[1];
  check('delegate reports a session id', Boolean(session), session);

  const second = await rpc(
    'tools/call',
    { name: 'dsh_delegate', arguments: { task: 'second turn', session_id: session } },
  );
  check('delegate resumes the same session', textOf(second).includes(`session_id: ${session}`), textOf(second).slice(0, 300));

  const slow = await rpc('tools/call', { name: 'dsh_delegate', arguments: { task: 'SLOW job', wait_seconds: 0 } });
  const slowText = textOf(slow);
  const runId = slowText.match(/run_id: (\S+)/)?.[1];
  check('wait_seconds=0 returns a running handle', slowText.includes('status: running') && Boolean(runId), slowText.slice(0, 300));

  const status = await rpc('tools/call', { name: 'dsh_status', arguments: { run_id: runId, tail: 3 } });
  check('status reports progress', textOf(status).includes('status: running'), textOf(status).slice(0, 300));

  const cancel = await rpc('tools/call', { name: 'dsh_cancel', arguments: { run_id: runId } });
  check(
    'cancel stops the run',
    textOf(cancel).includes('status: cancelled') && cancel.result?.isError !== true,
    textOf(cancel).slice(0, 300),
  );

  const failing = await rpc('tools/call', { name: 'dsh_delegate', arguments: { task: 'FAIL now' } });
  check(
    'failed run is reported with the reason',
    textOf(failing).includes('status: failed') && textOf(failing).includes('stub failure') && failing.result?.isError === true,
    textOf(failing).slice(0, 400),
  );

  const bad = await rpc('tools/call', { name: 'dsh_delegate', arguments: { task: 'x', cwd: '/definitely/missing' } });
  check('missing cwd is rejected', bad.result?.isError === true && textOf(bad).includes('does not exist'), textOf(bad).slice(0, 200));

  const outside = await rpc('tools/call', { name: 'dsh_delegate', arguments: { task: 'x', cwd: root } });
  check(
    'cwd outside DSH_CONNECTOR_ALLOWED_ROOTS is rejected',
    outside.result?.isError === true && textOf(outside).includes('outside DSH_CONNECTOR_ALLOWED_ROOTS'),
    textOf(outside).slice(0, 250),
  );

  const doctor = await rpc('tools/call', { name: 'dsh_doctor', arguments: {} });
  const report = JSON.parse(textOf(doctor));
  check('doctor finds the dsh binary', report.dsh.found === true && report.dsh.version === 'stub-0.0.0', JSON.stringify(report.dsh));
  check('doctor reports credential sources', typeof report.credentials.deepseek_env === 'boolean' && typeof report.credentials.credential_store === 'boolean');
  check('doctor reports the allowed roots and default cwd', report.allowed_roots[0] === ws && report.default_cwd === ws, JSON.stringify({ roots: report.allowed_roots, cwd: report.default_cwd }));

  child.stdin.end();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  console.log(failures.length === 0 ? '\nALL CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
  rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('E2E ERROR:', error.message);
  child.kill();
  process.exit(1);
});
