#!/usr/bin/env node
/**
 * Hardening tests for v2.2.0: run_id validation, private state, retention,
 * capability honesty, auto/session guard, protocol negotiation, redaction.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../lib/redact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const server = path.join(root, 'server.mjs');
const ws = path.join(root, '.test-hardening');
const home = path.join(root, '.test-hardening-home');
const state = path.join(home, 'state');

mkdirSync(ws, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(path.join(ws, 'hello.txt'), 'hello\n');
// A readable JSON file outside the state directory: a traversal attempt must
// never be able to render it.
writeFileSync(
  path.join(home, 'outside.json'),
  JSON.stringify({ id: '../../outside', status: 'completed', final: 'LEAKED-BYTES', toolCounts: {} }),
);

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
  DSH_CONNECTOR_STATE_DIR: state,
  GEMINI_API_KEY: 'test-key',
};

function connect(env) {
  const child = spawn(process.execPath, [server], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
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
  const init = async (protocolVersion = '2025-06-18') => {
    const response = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'hardening', version: '0' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return response;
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

function runFiles() {
  try {
    return readdirSync(path.join(state, 'runs')).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

async function scenarioProtocolAndTraversal() {
  const client = connect(baseEnv);
  const init = await client.init('2099-01-01');
  check(
    'unsupported protocol version falls back to an implemented one',
    init.result?.protocolVersion === '2025-06-18',
    JSON.stringify(init.result),
  );
  const older = connect(baseEnv);
  const olderInit = await older.init('2025-03-26');
  check('a supported older protocol version is echoed', olderInit.result?.protocolVersion === '2025-03-26');
  await older.close();

  const tools = await client.rpc('tools/list', {});
  check('tools/list still exposes nine tools', tools.result?.tools?.length === 9, String(tools.result?.tools?.length));

  const traversal = await client.rpc('tools/call', { name: 'agent_status', arguments: { run_id: '../../outside' } });
  const traversalText = client.text(traversal);
  check(
    'run_id path traversal is rejected',
    traversal.result?.isError === true && traversalText.includes('run_id must look like') && !traversalText.includes('LEAKED-BYTES'),
    traversalText.slice(0, 300),
  );

  const absolute = await client.rpc('tools/call', { name: 'agent_status', arguments: { run_id: '/etc/passwd' } });
  check('absolute run_id paths are rejected', client.text(absolute).includes('run_id must look like'));

  const missing = await client.rpc('tools/call', { name: 'agent_status', arguments: { run_id: 'run-ffffffffffff' } });
  check('well-formed but unknown run_id reports unknown', client.text(missing).includes('Unknown run_id'));

  await client.close();
}

async function scenarioCapabilities() {
  const client = connect(baseEnv);
  await client.init();

  const addDirs = await delegate(client, 'hermes', 'edit this', { add_dirs: [ws] });
  check(
    'add_dirs is rejected for a worker that cannot honour it',
    addDirs.result?.isError === true && client.text(addDirs).includes('does not accept add_dirs'),
    client.text(addDirs).slice(0, 300),
  );

  const approval = await delegate(client, 'codex', 'edit this', { approval_policy: 'never' });
  check(
    'approval_policy is rejected for a non-DSH worker',
    approval.result?.isError === true && client.text(approval).includes('approval_policy is a DeepSeek Harness option'),
    client.text(approval).slice(0, 300),
  );

  const model = await delegate(client, 'dsh', 'edit this', { model: 'some-model' });
  check(
    'model override is rejected for DSH',
    model.result?.isError === true && client.text(model).includes('does not accept a per-run model'),
    client.text(model).slice(0, 300),
  );

  const first = await delegate(client, 'hermes', 'remember me');
  const session = client.text(first).match(/session_id: (\S+)/)?.[1] ?? 'hermes-session';
  const autoSession = await delegate(client, 'auto', 'implement a widget', { session_id: session });
  check(
    'auto routing refuses to resume a worker-owned session',
    autoSession.result?.isError === true && client.text(autoSession).includes('auto routing cannot resume'),
    client.text(autoSession).slice(0, 300),
  );

  const refresh = await client.rpc('tools/call', { name: 'agent_list', arguments: { refresh: true } });
  check(
    'agent_list accepts refresh and still lists workers',
    client.text(refresh).includes('Worker agents') && client.text(refresh).includes('deepseek'),
    client.text(refresh).slice(0, 200),
  );

  await client.close();
}

async function scenarioStateDirectory() {
  const client = connect(baseEnv);
  await client.init();
  const done = await delegate(client, 'hermes', 'persist me');
  check('a normal run still completes', client.text(done).includes('status: completed'), client.text(done).slice(0, 200));

  const files = runFiles();
  check('run metadata is persisted', files.length > 0, files.join(','));
  if (process.platform !== 'win32') {
    const dirMode = statSync(state).mode & 0o777;
    check('state directory is private (0700)', dirMode === 0o700, dirMode.toString(8));
    const fileMode = files.length > 0 ? statSync(path.join(state, 'runs', files[0])).mode & 0o777 : null;
    check('run files are private (0600)', fileMode === 0o600, String(fileMode && fileMode.toString(8)));
  }
  await client.close();
}

async function scenarioRetention() {
  const env = {
    ...baseEnv,
    DSH_CONNECTOR_STATE_DIR: path.join(home, 'state-retain'),
    DSH_CONNECTOR_KEEP_RUNS: '10',
  };
  const client = connect(env);
  await client.init();
  for (let index = 0; index < 21; index += 1) {
    const result = await delegate(client, 'hermes', `retention ${index}`);
    if (result.result?.isError) {
      check(`retention run ${index} completes`, false, client.text(result).slice(0, 200));
      break;
    }
  }
  const retained = readdirSync(path.join(home, 'state-retain', 'runs')).filter((name) => name.endsWith('.json')).length;
  check('old run files are pruned to the configured cap', retained <= 12, `${retained} files kept`);
  await client.close();
}

async function scenarioRedaction() {
  const samples = [
    ['sk-proj-abcdefghijklmnopqrstuv', 'OpenAI-style key'],
    ['AIzaSyD-abcdefghijklmnopqrstuvwxyz1234567890', 'Google API key'],
    ['ghp_abcdefghijklmnopqrstuvwx', 'GitHub token'],
    ['xoxb-1234567890-abcdefghijkl', 'Slack token'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'JWT'],
    ['-----BEGIN RSA PRIVATE KEY-----', 'private key header'],
    ['GEMINI_API_KEY=plain-text-secret-value', 'generic secret assignment'],
    ['Authorization: Bearer abcdefghijklmnop123456', 'bearer header'],
  ];
  for (const [sample, label] of samples) {
    const redacted = redactSecrets(`prefix ${sample} suffix`);
    check(`${label} is redacted`, redacted.includes('***REDACTED') && !redacted.includes(sample.split('=').pop()), redacted);
  }
  const plain = redactSecrets('please refactor server.mjs and run npm test');
  check('ordinary text is untouched', plain === 'please refactor server.mjs and run npm test', plain);

  const client = connect({ ...baseEnv, HERMES_BIN: path.join(here, 'stub-leaky.mjs') });
  await client.init();
  const failed = await delegate(client, 'hermes', 'leak please');
  const report = client.text(failed);
  check(
    'secrets echoed on stderr are redacted in the report',
    report.includes('***REDACTED') && !report.includes('sk-proj-abcdefghijklmnopqrstuv') && !report.includes('plain-text-secret-value'),
    report.slice(-600),
  );
  await client.close();
}

async function scenarioConfigErrors() {
  const client = connect({ ...baseEnv, HERMES_BIN: path.join(here, 'stub-config-error.mjs') });
  await client.init();
  const failed = await delegate(client, 'hermes', 'this worker cannot even parse its config');
  const report = client.text(failed);
  check(
    'a YAML/JSON parse failure is classified as config',
    report.includes('error_kind: config'),
    report.slice(0, 400),
  );
  check(
    'the config hint names the BOM cause and the patch file',
    report.includes('UTF-8 BOM') && report.includes('cordis.patch.yml'),
    report.slice(-500),
  );
  await client.close();

  // --doctor must flag a BOM in the headless patch, which dsh refuses to parse.
  const bomHome = path.join(home, 'bom-home');
  const patch = path.join(bomHome, 'profiles', 'headless', 'cordis.patch.yml');
  mkdirSync(path.dirname(patch), { recursive: true });
  const runDoctor = async () => {
    const child = spawn(process.execPath, [server, '--doctor'], {
      cwd: root,
      env: { ...baseEnv, DSH_HOME: bomHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (data) => (out += data.toString()));
    await new Promise((resolve) => child.once('close', resolve));
    return JSON.parse(out);
  };

  writeFileSync(patch, `${'\ufeff'}- id: pi-ai\n  config:\n    provider: ark\n`);
  const withBom = await runDoctor();
  check('--doctor reports headless_patch_bom for a BOM file', withBom.headless_patch_bom === true, JSON.stringify(withBom.headless_patch_bom));
  check(
    '--doctor hints that the BOM must be removed',
    (withBom.hints ?? []).some((hint) => hint.includes('UTF-8 BOM')),
    JSON.stringify(withBom.hints),
  );

  writeFileSync(patch, '- id: pi-ai\n  config:\n    provider: ark\n');
  const clean = await runDoctor();
  check('--doctor reports no BOM for a clean file', clean.headless_patch_bom === false, JSON.stringify(clean.headless_patch_bom));
}

try {
  await scenarioProtocolAndTraversal();
  await scenarioCapabilities();
  await scenarioStateDirectory();
  await scenarioRetention();
  await scenarioRedaction();
  await scenarioConfigErrors();
} catch (error) {
  failures.push(`exception: ${error.message}`);
  console.error('HARDENING TEST ERROR:', error.stack);
} finally {
  console.log(failures.length === 0 ? '\nALL HARDENING CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
  rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failures.length === 0 ? 0 : 1);
}
