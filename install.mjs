#!/usr/bin/env node
/**
 * Register dsh-connector with Google Antigravity on macOS, Windows, or Linux.
 *
 * Merges one entry into Antigravity's mcp_config.json, keeps a timestamped
 * backup, and never rewrites other servers.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEntry } from './lib/entry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(HERE, 'server.mjs');

const HELP = `dsh-connector-install

Register this connector with Google Antigravity.

Usage:
  dsh-connector-install [options]
  node install.mjs [options]

Options:
  --config <path>     Write to this mcp_config.json instead of the global one.
  --workspace <dir>   Write to <dir>/.agents/mcp_config.json (workspace-scoped).
  --name <id>         MCP server id (default: dsh).
  --timeout <sec>     Per-tool timeout in seconds (default: 900).
  --node <path>       Node executable recorded in the entry (default: this Node).
  --env KEY=VALUE     Extra env for the server (repeatable).
  --remove            Remove the entry instead of writing it.
  --dry-run           Print the resulting JSON without touching files.
  --help              Print this help.

Global config (all platforms): ~/.gemini/config/mcp_config.json
After writing, restart the server in Antigravity:
  Customizations -> Installed -> MCP Servers -> <name> -> Restart`;

function fail(message) {
  console.error(`dsh-connector-install: ${message}`);
  process.exit(1);
}

function stamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2));
  return value;
}

function parseArgs(argv) {
  const options = {
    config: null,
    workspace: null,
    name: 'dsh',
    timeoutSeconds: 900,
    node: null,
    env: {},
    remove: false,
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) fail(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === '--help' || arg === '-h') {
      console.log(HELP);
      process.exit(0);
    } else if (arg === '--config') options.config = path.resolve(expandHome(value()));
    else if (arg === '--workspace') options.workspace = path.resolve(expandHome(value()));
    else if (arg === '--name') options.name = value();
    else if (arg === '--timeout') {
      const raw = value();
      const seconds = Number(raw);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86_400) fail(`--timeout must be 1..86400, got ${raw}`);
      options.timeoutSeconds = seconds;
    } else if (arg === '--node') {
      const raw = expandHome(value());
      options.node = raw.includes('/') || raw.includes('\\') || /^[A-Za-z]:/.test(raw) ? path.resolve(raw) : raw;
    }
    else if (arg === '--env') {
      const pair = value();
      const separator = pair.indexOf('=');
      if (separator <= 0) fail('--env expects KEY=VALUE');
      options.env[pair.slice(0, separator)] = pair.slice(separator + 1);
    } else if (arg === '--remove') options.remove = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else fail(`unknown option: ${arg}\n\n${HELP}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.name)) fail(`--name must contain only letters, digits, ".", "_", and "-"`);
  return options;
}

const options = parseArgs(process.argv.slice(2));

let configPath;
if (options.workspace) {
  if (!existsSync(options.workspace)) fail(`workspace does not exist: ${options.workspace}`);
  configPath = path.join(options.workspace, '.agents', 'mcp_config.json');
} else {
  configPath = options.config || path.join(homedir(), '.gemini', 'config', 'mcp_config.json');
}

let config = { mcpServers: {} };
let existingMode = 0o644;
const configExists = existsSync(configPath);
if (configExists) {
  const raw = readFileSync(configPath, 'utf8');
  try {
    config = JSON.parse(raw);
  } catch (error) {
    fail(`${configPath} is not valid JSON (${error.message}); refusing to overwrite it`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail(`${configPath} does not contain a JSON object`);
  if (config.mcpServers !== undefined && typeof config.mcpServers !== 'object') fail(`${configPath} has a non-object mcpServers`);
  config.mcpServers = config.mcpServers || {};
  existingMode = statSync(configPath).mode & 0o777;
}

if (options.remove) {
  if (!configExists) {
    console.log(`Nothing to remove: ${configPath} does not exist`);
    process.exit(0);
  }
  delete config.mcpServers[options.name];
} else {
  if (!existsSync(SERVER_PATH)) fail(`server.mjs is missing next to the installer: ${SERVER_PATH}`);
  if (options.node && (options.node.includes('/') || options.node.includes('\\')) && !existsSync(options.node)) {
    fail(`--node does not exist: ${options.node}`);
  }
  config.mcpServers[options.name] = buildEntry({
    name: options.name,
    node: options.node || undefined,
    serverPath: SERVER_PATH,
    timeoutSeconds: options.timeoutSeconds,
    env: options.env,
  });
}

const output = `${JSON.stringify(config, null, 2)}\n`;

if (options.dryRun) {
  process.stdout.write(output);
  process.exit(0);
}

mkdirSync(path.dirname(configPath), { recursive: true });
let backup = null;
if (existsSync(configPath)) {
  backup = `${configPath}.bak.${stamp()}`;
  copyFileSync(configPath, backup);
}
const temporary = `${configPath}.tmp`;
writeFileSync(temporary, output, { mode: existingMode });
renameSync(temporary, configPath);

if (options.remove) {
  console.log(`Removed "${options.name}" from ${configPath}`);
} else {
  console.log(`Wrote "${options.name}" to ${configPath}`);
}
if (backup) console.log(`Backup: ${backup}`);
if (!options.remove) {
  console.log(JSON.stringify({ [options.name]: config.mcpServers[options.name] }, null, 2));
}
console.log(`\nNext: restart the server in Antigravity:`);
console.log(`  Customizations -> Installed -> MCP Servers -> ${options.name} -> Restart`);
