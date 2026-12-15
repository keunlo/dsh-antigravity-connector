#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('gemini-stub 1.0.0');
  process.exit(0);
}
const index = args.indexOf('-p');
const task = index >= 0 ? args[index + 1] : '';
console.log(JSON.stringify({ response: `GEMINI-STUB: ${task}`, session_id: 'gemini-session-1', stats: { tokens: 10 } }));
if (/FAIL/i.test(task)) process.exitCode = 1;
