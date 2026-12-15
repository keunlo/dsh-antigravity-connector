#!/usr/bin/env node
/** Direct parser fixtures: prove each vendor stream shape maps to the run model. */
import { PARSERS } from '../lib/parsers.mjs';

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`  PASS  ${name}`);
  else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function makeHooks() {
  const data = { texts: [], tools: [], session: null, reason: null, errors: [], statuses: [] };
  return {
    data,
    emit: () => {},
    session: (id) => {
      data.session = id;
    },
    text: (text) => data.texts.push(text),
    result: (text) => {
      data.final = text;
    },
    tool: (name) => data.tools.push(name),
    error: (message) => data.errors.push(message),
    reason: (reason) => {
      data.reason = reason;
    },
    status: (phase) => data.statuses.push(phase),
  };
}

// Codex JSONL
{
  const h = makeHooks();
  PARSERS['codex-jsonl'].line(JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }), h);
  PARSERS['codex-jsonl'].line(JSON.stringify({ type: 'turn.started' }), h);
  PARSERS['codex-jsonl'].line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } }), h);
  PARSERS['codex-jsonl'].line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'CODEX FINAL' } }), h);
  PARSERS['codex-jsonl'].line(JSON.stringify({ type: 'turn.completed' }), h);
  check('codex: session captured', h.data.session === 'thread-1', h.data.session);
  check('codex: tool counted', h.data.tools.includes('command'), h.data.tools.join(','));
  check('codex: final captured', h.data.final === 'CODEX FINAL', h.data.final);
  check('codex: completed reason', h.data.reason?.kind === 'completed', JSON.stringify(h.data.reason));
}

// Claude / CodeBuddy stream-json
{
  const h = makeHooks();
  PARSERS['claude-stream'].line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-1' }), h);
  PARSERS['claude-stream'].line(
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking out loud' }, { type: 'tool_use', name: 'Bash' }] } }),
    h,
  );
  PARSERS['claude-stream'].line(JSON.stringify({ type: 'result', subtype: 'success', result: 'CLAUDE FINAL', session_id: 'claude-1' }), h);
  check('claude: session captured', h.data.session === 'claude-1', h.data.session);
  check('claude: text captured', h.data.texts.includes('thinking out loud'), h.data.texts.join(','));
  check('claude: tool captured', h.data.tools.includes('Bash'), h.data.tools.join(','));
  check('claude: final captured', h.data.final === 'CLAUDE FINAL', h.data.final);
  check('claude: completed reason', h.data.reason?.kind === 'completed', JSON.stringify(h.data.reason));
}

// Claude error result
{
  const h = makeHooks();
  PARSERS['claude-stream'].line(
    JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Authentication required' }),
    h,
  );
  check('claude: error result maps to error reason', h.data.reason?.kind === 'error' && /Authentication/.test(h.data.reason.error.message), JSON.stringify(h.data.reason));
}

// Gemini JSON
{
  const h = makeHooks();
  PARSERS['gemini-json'].finalize(JSON.stringify({ response: 'GEMINI FINAL', session_id: 'gem-1', stats: {} }), h, 0);
  check('gemini: response mapped to final', h.data.final === 'GEMINI FINAL', h.data.final);
  check('gemini: session captured', h.data.session === 'gem-1', h.data.session);
}

// Doubao JSON with nested reply
{
  const h = makeHooks();
  PARSERS['doubao-json'].finalize(
    JSON.stringify({ conversationId: 'conv-1', runId: 'r1', status: 'completed', reply: { text: 'DOUBAO FINAL' } }),
    h,
    0,
  );
  check('doubao: nested reply mapped to final', h.data.final === 'DOUBAO FINAL', h.data.final);
  check('doubao: conversation id captured', h.data.session === 'conv-1', h.data.session);
}

// Doubao waiting_input
{
  const h = makeHooks();
  PARSERS['doubao-json'].finalize(JSON.stringify({ conversationId: 'conv-2', status: 'waiting_input' }), h, 0);
  check('doubao: waiting_input becomes an actionable error', h.data.reason?.kind === 'error' && /waiting for input/.test(h.data.reason.error.message), JSON.stringify(h.data.reason));
}

// Plain text
{
  const h = makeHooks();
  PARSERS.text.finalize('HERMES FINAL\n', h, 0);
  check('text: stdout becomes final', h.data.final === 'HERMES FINAL', h.data.final);
}

console.log(failures.length === 0 ? '\nALL PARSER CHECKS PASSED' : `\nFAILED: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
