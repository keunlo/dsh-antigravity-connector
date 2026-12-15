#!/usr/bin/env node
/** Multi-agent routing tests against stub CLIs (no model calls). */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const server = path.join(root, 'server.mjs');
const ws = path.join(root, '.test-agents');
const home = path.join(root, '.test-agents-home');

mkdirSync(ws, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(path.join(ws, 'hello.txt'), 'hello\n');

const stubs = {
  DSH_BIN: path.join(here, 'stub-dsh.mjs'),
  CODEX_BIN: path.join(here, 'stub-codex.mjs'),
  HERMES_BIN: path.join(here, 'stub-hermes.mjs'),
  CLAUDE_BIN: path.join(here, 'stub-claude.mjs'),
  CODEBUDDY_BIN: path.join(here, 'stub-claude.mjs'),
  GEMINI_BIN: path.join(here, 'stub-gemini.mjs'),
  DOUBAO_BIN: path.join(here, 'stub-doubao.mjs'),
};

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`  PASS  ${name}`);
  else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const child = spawn(process.execPath, [server], {
  cwd: root,
  env: {
    ...process.env,
    ...stubs,
    DSH_HOME: home,
    DSH_CONNECTOR_ALLOWED_ROOTS: ws,
    DSH_CONNECTOR_DEFAULT_CWD: ws,
    GEMINI_API_KEY: 'test-key-not-used',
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

function rpc(method, params, timeoutMs = 60_000) {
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

async function delegate(agent, task, extra = {}) {
  return rpc('tools/call', { name: 'agent_delegate', arguments: { agent, task, cwd: ws, wait_seconds: 30, ...extra } });
}

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agents-e2e', version: '0' },
  });
  check('initialize returns server info', init.result?.serverInfo?.name === 'dsh-connector');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  check(
    'tools/list exposes generic agent tools',
    ['agent_delegate', 'agent_list', 'agent_status', 'agent_cancel', 'agent_doctor'].every((name) => names.includes(name)),
    names.join(','),
  );

  const agents = textOf(await rpc('tools/call', { name: 'agent_list', arguments: {} }));
  for (const id of ['dsh', 'codex', 'codebuddy', 'claude', 'gemini', 'hermes', 'doubao']) {
    check(`agent_list shows ${id} as available`, agents.includes(`- ${id}`), agents.slice(0, 400));
  }

  const codex = await delegate('codex', 'build something');
  const codexText = textOf(codex);
  check(
    'codex delegate completes with a session',
    codexText.includes('status: completed') && codexText.includes('session_id: codex-session') && codexText.includes('CODEX-STUB'),
    codexText.slice(0, 400),
  );
  check('codex reports tool activity', codexText.includes('command x1'), codexText.slice(0, 400));

  const session = codexText.match(/session_id: (\S+)/)?.[1];
  const resumed = await delegate('codex', 'continue', { session_id: session });
  const resumedText = textOf(resumed);
  check('codex resumes the same session', resumedText.includes(`session_id: ${session}`), resumedText.slice(0, 300));

  const hermes = await delegate('hermes', 'summarize');
  check('hermes text output becomes the final answer', textOf(hermes).includes('HERMES-STUB: summarize'), textOf(hermes).slice(0, 300));

  const claude = await delegate('claude', 'review this');
  const claudeText = textOf(claude);
  check(
    'claude stream-json is parsed',
    claudeText.includes('status: completed') && claudeText.includes('CLAUDE-STUB: review this') && claudeText.includes('session_id: claude-session-1'),
    claudeText.slice(0, 400),
  );

  const codebuddy = await delegate('workbuddy', 'edit this');
  check('workbuddy alias routes to codebuddy', textOf(codebuddy).includes('agent: WorkBuddy / CodeBuddy (codebuddy)'), textOf(codebuddy).slice(0, 300));

  const gemini = await delegate('gemini', 'explain');
  check(
    'gemini json output is parsed',
    textOf(gemini).includes('GEMINI-STUB: explain') && textOf(gemini).includes('session_id: gemini-session-1'),
    textOf(gemini).slice(0, 300),
  );

  const doubao = await delegate('豆包', 'search');
  const doubaoText = textOf(doubao);
  check(
    'doubao json output and conversation id are parsed',
    doubaoText.includes('DOUBAO-STUB: search') && doubaoText.includes('session_id: doubao-conv-1'),
    doubaoText.slice(0, 300),
  );

  const failed = await delegate('claude', 'FAIL please');
  check(
    'agent-side errors surface as failures',
    failed.result?.isError === true && textOf(failed).includes('status: failed') && textOf(failed).includes('stub claude failure'),
    textOf(failed).slice(0, 300),
  );

  const unknown = await delegate('nobody', 'x');
  check('unknown agent is rejected with a hint', unknown.result?.isError === true && textOf(unknown).includes('unknown agent'), textOf(unknown).slice(0, 200));

  const tooLong = await delegate('doubao', 'x'.repeat(9000));
  check('per-agent task length limits are enforced', tooLong.result?.isError === true && textOf(tooLong).includes('too long'), textOf(tooLong).slice(0, 200));

  const doctor = await rpc('tools/call', { name: 'agent_doctor', arguments: { agent: 'codex' } });
  const report = JSON.parse(textOf(doctor));
  check('agent_doctor reports codex detection', report.available === true && report.id === 'codex', JSON.stringify(report).slice(0, 300));

  const dshAlias = await delegate('deepseek', 'hello');
  check('agent_delegate routes the dsh alias', textOf(dshAlias).includes('agent: DeepSeek Harness'), textOf(dshAlias).slice(0, 300));

  child.stdin.end();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  console.log(failures.length === 0 ? '\nALL AGENT CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
  rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('AGENT E2E ERROR:', error.message);
  child.kill();
  process.exit(1);
});
