#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('doubao-stub 1.0.0');
  process.exit(0);
}
const command = args[0];
if (command === 'status') {
  console.log(JSON.stringify({ installed: true, running: true, cdpEndpoint: 'http://127.0.0.1:9225', profile: { name: 'stub' } }));
  process.exit(0);
}
const task = command === 'sessions' && args[1] === 'send' ? args[3] : args[2];
console.log(
  JSON.stringify({
    conversationId: command === 'sessions' && args[1] === 'send' ? args[2] : 'doubao-conv-1',
    runId: 'doubao-run-1',
    status: /FAIL/i.test(task || '') ? 'failed' : 'completed',
    reply: { text: `DOUBAO-STUB: ${task}` },
    error: /FAIL/i.test(task || '') ? { message: 'stub doubao failure' } : null,
  }),
);
