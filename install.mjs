#!/usr/bin/env node
/**
 * Register the connector with an MCP client on macOS, Windows, or Linux.
 *
 * Merges one entry into the client's config, keeps a timestamped backup, and
 * never rewrites other servers or unrelated settings.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEntry } from './lib/entry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(HERE, 'server.mjs');
const IS_WIN = platform() === 'win32';

const HELP = `dsh-connector-install

Register this connector with an MCP client.

Usage:
  dsh-connector-install [options]
  node install.mjs [options]

Options:
  --client <name>     antigravity (default), claude-desktop, cursor, vscode, generic.
  --config <path>     Write to this file instead of the client's default location.
  --workspace <dir>   Antigravity: <dir>/.agents/mcp_config.json
                      VS Code:    <dir>/.vscode/mcp.json
  --name <id>         MCP server id (default: dsh).
  --timeout <sec>     Per-tool timeout in seconds (default: 900).
  --node <path>       Node executable recorded in the entry (default: this Node).
  --env KEY=VALUE     Extra env for the server (repeatable).
  --remove            Remove the entry instead of writing it.
  --dry-run           Print the resulting JSON without touching files.
  --help              Print this help.

Default config paths:
  antigravity      ~/.gemini/config/mcp_config.json
  claude-desktop   macOS: ~/Library/Application Support/Claude/claude_desktop_config.json
                   Windows: %APPDATA%\\Claude\\claude_desktop_config.json
                   Linux: ~/.config/Claude/claude_desktop_config.json
  cursor           ~/.cursor/mcp.json
  vscode           <workspace>/.vscode/mcp.json  (the "servers" key)
  generic          requires --config

After writing, restart the client's MCP server.`;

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
    client: 'antigravity',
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
    } else if (arg === '--client') options.client = value().toLowerCase();
    else if (arg === '--config') options.config = path.resolve(expandHome(value()));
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
    } else if (arg === '--env') {
      const pair = value();
      const separator = pair.indexOf('=');
      if (separator <= 0) fail('--env expects KEY=VALUE');
      options.env[pair.slice(0, separator)] = pair.slice(separator + 1);
    } else if (arg === '--remove') options.remove = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else fail(`unknown option: ${arg}\n\n${HELP}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.name)) fail(`--name must contain only letters, digits, ".", "_", and "-"`);
  const supported = ['antigravity', 'claude-desktop', 'cursor', 'vscode', 'generic'];
  if (!supported.includes(options.client)) fail(`--client must be one of ${supported.join(', ')}`);
  return options;
}

const options = parseArgs(process.argv.slice(2));

function defaultConfigPath() {
  switch (options.client) {
    case 'claude-desktop': {
      if (IS_WIN) return path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
      if (platform() === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      return path.join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
    }
    case 'cursor':
      return path.join(homedir(), '.cursor', 'mcp.json');
    case 'vscode': {
      if (!options.workspace) fail('--client vscode requires --workspace <dir>');
      return path.join(options.workspace, '.vscode', 'mcp.json');
    }
    case 'generic':
      if (!options.config) fail('--client generic requires --config <path>');
      return options.config;
    case 'antigravity':
    default:
      return options.workspace
        ? path.join(options.workspace, '.agents', 'mcp_config.json')
        : path.join(homedir(), '.gemini', 'config', 'mcp_config.json');
  }
}

const rootKey = options.client === 'vscode' ? 'servers' : 'mcpServers';
let configPath;
if (options.config) {
  configPath = options.config;
} else {
  if (options.workspace && !existsSync(options.workspace)) fail(`workspace does not exist: ${options.workspace}`);
  configPath = defaultConfigPath();
}

let config = { [rootKey]: {} };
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
  if (config[rootKey] !== undefined && (typeof config[rootKey] !== 'object' || Array.isArray(config[rootKey]))) {
    fail(`${configPath} has a non-object ${rootKey}`);
  }
  config[rootKey] = config[rootKey] || {};
  existingMode = statSync(configPath).mode & 0o777;
}

if (options.remove) {
  if (!configExists) {
    console.log(`Nothing to remove: ${configPath} does not exist`);
    process.exit(0);
  }
  delete config[rootKey][options.name];
} else {
  if (!existsSync(SERVER_PATH)) fail(`server.mjs is missing next to the installer: ${SERVER_PATH}`);
  if (options.node && (options.node.includes('/') || options.node.includes('\\')) && !existsSync(options.node)) {
    fail(`--node does not exist: ${options.node}`);
  }
  config[rootKey][options.name] = buildEntry({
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
// Values passed with --env usually include credentials; keep such a config
// readable only by its owner instead of inheriting 0644.
const hasEnv = Object.keys(options.env).length > 0;
const writeMode = hasEnv ? 0o600 : existingMode;
const temporary = `${configPath}.tmp`;
writeFileSync(temporary, output, { mode: writeMode });
renameSync(temporary, configPath);

if (options.remove) {
  console.log(`Removed "${options.name}" from ${configPath}`);
} else {
  console.log(`Wrote "${options.name}" to ${configPath}`);
}
if (hasEnv) console.log('Note: --env values are stored in this config file in plain text; keep the file private.');
if (backup) console.log(`Backup: ${backup}`);
if (!options.remove) {
  console.log(JSON.stringify({ [options.name]: config[rootKey][options.name] }, null, 2));
}
const restart = {
  antigravity: `Customizations -> Installed -> MCP Servers -> ${options.name} -> Restart`,
  'claude-desktop': 'Quit and reopen Claude Desktop',
  cursor: 'Reload the window / restart Cursor',
  vscode: 'Reload the VS Code window',
  generic: 'Restart the MCP client',
}[options.client];
console.log(`\nNext: ${restart}`);
