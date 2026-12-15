#!/usr/bin/env node
/** Fake Codex CLI emitting codex --json events. */
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('login')) {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (process.env.STUB_ARGS_FILE) appendFileSync(process.env.STUB_ARGS_FILE, `${JSON.stringify(args)}\n`);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
if (args.includes('--version')) {
  console.log('codex-stub 1.0.0');
  process.exit(0);
}
const resumeIndex = args.indexOf('resume');
const fixed = resumeIndex >= 0 ? args[resumeIndex + 1] : null;
const session = fixed || `codex-session-${Math.random().toString(36).slice(2, 8)}`;
const input = createInterface({ input: process.stdin });
let task = '';
input.on('line', (line) => { task += `${line}\n`; });
input.on('close', () => {
  const fail = /FAIL/i.test(task);
  const auth = /AUTH_CODEX/i.test(task);
  emit({ type: 'thread.started', thread_id: session });
  emit({ type: 'turn.started' });
  if (auth) {
    emit({ type: 'turn.failed', error: { message: 'Authentication required. Please log in.' } });
    return;
  }
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'echo hi' } });
  emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: `CODEX-STUB: ${task.trim().slice(0, 120)}` } });
  if (fail) {
    emit({ type: 'turn.failed', error: { message: 'stub codex failure' } });
    process.exitCode = 1;
    return;
  }
  emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
});
