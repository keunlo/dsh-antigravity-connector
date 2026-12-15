#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('claude-stub 1.0.0');
  process.exit(0);
}
const task = args[args.length - 1] || '';
const session = /resume-session/i.test(args.join(' ')) ? 'claude-session-resumed' : 'claude-session-1';
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const fail = /FAIL/i.test(task);
emit({ type: 'system', subtype: 'init', session_id: session });
emit({ type: 'assistant', message: { content: [{ type: 'text', text: `CLAUDE-STUB: ${task}` }, { type: 'tool_use', name: 'Bash' }] } });
emit({
  type: 'result',
  subtype: fail ? 'error' : 'success',
  is_error: fail,
  result: fail ? 'stub claude failure' : `CLAUDE-STUB: ${task}`,
  session_id: session,
});
