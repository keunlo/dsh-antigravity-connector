#!/usr/bin/env node
/** Fake `dsh` CLI for connector tests. Emits the same NDJSON vocabulary as `dsh --profile headless --json`. */
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const get = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};

if (args.includes('--version')) {
  console.log('stub-0.0.0');
  process.exit(0);
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sessionArg = get('--session-id');
const sessionId = sessionArg || `session-stub-${Math.random().toString(36).slice(2, 10)}`;
const cwd = process.cwd();

const input = createInterface({ input: process.stdin });
let task = '';
input.on('line', (line) => {
  task += `${line}\n`;
});

input.on('close', async () => {
  emit({ type: 'session', sessionId, cwd });
  emit({ type: 'status', phase: 'turn_start', turn: 1 });
  emit({ type: 'status', phase: 'step_start', turn: 1, step: 1 });

  if (/SLOW/i.test(task)) await sleep(20_000);

  emit({ type: 'thinking', text: 'checking the workspace' });
  emit({ type: 'tool_call', callId: 'c1', tool: 'bash', input: { command: 'ls' } });
  emit({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'hello.txt' });
  emit({ type: 'text', text: `working on: ${task.trim().slice(0, 80)}` });

  if (/FAIL/i.test(task)) {
    emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { message: 'stub failure' } } });
    emit({ type: 'final', sessionId, reason: { kind: 'error', error: { message: 'stub failure' } }, text: '' });
    process.exitCode = 1;
    return;
  }

  emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5 } });
  emit({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } });
  emit({ type: 'final', sessionId, reason: { kind: 'completed' }, text: 'STUB-DONE: ' + task.trim() });
});
