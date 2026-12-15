#!/usr/bin/env node
/** Installer tests: merge, idempotency, remove, invalid JSON, workspace scope. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const installer = path.join(root, 'install.mjs');
const server = path.join(root, 'server.mjs');
const work = mkdtempSync(path.join(tmpdir(), 'dsh-connector-install-'));

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`  PASS  ${name}`);
  else {
    failures.push(name);
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function run(args) {
  return spawnSync(process.execPath, [installer, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: path.join(work, 'home') },
    windowsHide: true,
  });
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

try {
  const home = path.join(work, 'home');
  mkdirSync(home, { recursive: true });
  const configPath = path.join(work, 'mcp_config.json');
  writeFileSync(
    configPath,
    JSON.stringify({ mcpServers: { keep: { command: 'keep-me' } } }, null, 2),
    'utf8',
  );

  const first = run(['--config', configPath, '--name', 'dsh-test', '--timeout', '120', '--node', process.execPath]);
  check('installer exits 0 on first install', first.status === 0, first.stderr);
  const afterFirst = read(configPath);
  check('installer preserves other servers', afterFirst.mcpServers.keep.command === 'keep-me');
  const entry = afterFirst.mcpServers['dsh-test'];
  check('entry points at this Node', entry.command === process.execPath, entry.command);
  check('entry points at server.mjs', path.basename(entry.args[0]) === 'server.mjs', entry.args[0]);
  check('entry records the timeout', entry.timeoutSeconds === 120);
  check(
    'entry eagers the generic agent tools',
    ['agent_delegate', 'agent_list', 'agent_status', 'agent_cancel', 'agent_doctor'].every((tool) => entry.tools?.[tool]?.eager === true),
  );
  check(
    'installer writes a backup',
    readdirSync(work).some((file) => file.startsWith('mcp_config.json.bak.')),
  );

  const second = run(['--config', configPath, '--name', 'dsh-test', '--timeout', '120', '--node', process.execPath]);
  const afterSecond = read(configPath);
  check('second install is idempotent', second.status === 0 && afterSecond.mcpServers['dsh-test'].timeoutSeconds === 120);

  const printed = spawnSync(process.execPath, [server, '--print-config'], { encoding: 'utf8', windowsHide: true });
  const printedJson = JSON.parse(printed.stdout || '{}');
  check(
    '--print-config emits a usable entry',
    printed.status === 0 && path.basename(printedJson.mcpServers.dsh.args[0]) === 'server.mjs' && printedJson.mcpServers.dsh.timeoutSeconds === 900,
    printed.stderr,
  );

  const removed = run(['--config', configPath, '--name', 'dsh-test', '--remove']);
  const afterRemove = read(configPath);
  check('removal keeps other servers and drops the entry', removed.status === 0 && !afterRemove.mcpServers['dsh-test'] && Boolean(afterRemove.mcpServers.keep));

  const missingRemove = run(['--config', path.join(work, 'nope.json'), '--remove']);
  check('removal on a missing file is a no-op success', missingRemove.status === 0);

  const dry = run(['--config', path.join(work, 'dry.json'), '--name', 'dsh-dry', '--timeout', '900', '--dry-run']);
  check('dry-run prints JSON without writing', dry.status === 0 && JSON.parse(dry.stdout).mcpServers['dsh-dry'] && !existsSync(path.join(work, 'dry.json')));

  const ws = path.join(work, 'repo');
  mkdirSync(ws, { recursive: true });
  const workspaceInstall = run(['--workspace', ws, '--name', 'dsh-ws']);
  check(
    'workspace install lands in .agents/mcp_config.json',
    workspaceInstall.status === 0 && existsSync(path.join(ws, '.agents', 'mcp_config.json')),
  );

  const vscode = run(['--client', 'vscode', '--workspace', ws, '--name', 'dsh-vscode']);
  const vscodeConfig = read(path.join(ws, '.vscode', 'mcp.json'));
  check(
    'VS Code install uses the "servers" key',
    vscode.status === 0 && Boolean(vscodeConfig.servers?.['dsh-vscode']?.command),
    vscode.stderr,
  );

  const broken = path.join(work, 'broken.json');
  writeFileSync(broken, '{ not json', 'utf8');
  const invalid = run(['--config', broken, '--name', 'dsh']);
  check('invalid JSON is refused, not overwritten', invalid.status !== 0 && readFileSync(broken, 'utf8') === '{ not json', invalid.stderr);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(failures.length === 0 ? '\nALL INSTALL CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
