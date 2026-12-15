#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('hermes-stub 1.0.0');
  process.exit(0);
}
const index = args.indexOf('-z');
const task = index >= 0 ? args[index + 1] : '';
console.log(`HERMES-STUB: ${task}`);
if (/FAIL/i.test(task)) process.exitCode = 1;
