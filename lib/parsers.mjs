/** Output parsers that normalize each agent CLI into the connector's run model. */

function safeJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function findString(value, keys, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value === 'string') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findString(item, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const key of keys) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key];
  }
  for (const child of Object.values(value)) {
    const found = findString(child, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function lastJson(stdout) {
  const text = stdout.trim();
  if (!text) return null;
  const whole = safeJson(text);
  if (whole) return whole;
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = safeJson(lines[index]);
    if (parsed) return parsed;
  }
  return null;
}

// ---------------------------------------------------------------- codex

export function codexLine(line, h) {
  const event = safeJson(line);
  if (!event) return;
  switch (event.type) {
    case 'thread.started':
      if (event.thread_id) h.session(String(event.thread_id));
      break;
    case 'turn.started':
      h.status('turn_start');
      break;
    case 'turn.completed':
      h.reason({ kind: 'completed' });
      h.status('turn_end');
      break;
    case 'turn.failed':
      h.reason({
        kind: 'error',
        error: { message: event.error?.message || event.message || 'codex turn failed' },
      });
      break;
    case 'error':
      h.error(event.message || event.error?.message || 'codex error');
      break;
    case 'item.completed': {
      const item = event.item || {};
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        h.text(item.text);
        h.result(item.text);
      } else if (item.type === 'command_execution') {
        h.tool('command');
      } else if (item.type === 'file_change') {
        h.tool('file_change');
      } else if (item.type === 'mcp_tool_call') {
        h.tool(item.name ? `mcp:${item.name}` : 'mcp');
      } else if (item.type === 'web_search') {
        h.tool('web_search');
      }
      break;
    }
    default:
      break;
  }
}

// ------------------------------------------------------- claude / codebuddy

export function claudeLine(line, h) {
  const event = safeJson(line);
  if (!event) return;
  if (event.session_id) h.session(String(event.session_id));
  if (event.type === 'system' && event.subtype === 'init') {
    h.status('init');
    return;
  }
  if (event.type === 'assistant') {
    const content = event.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') h.text(block.text);
        else if (block?.type === 'tool_use' && block.name) h.tool(String(block.name));
      }
    }
    return;
  }
  if (event.type === 'result') {
    if (typeof event.result === 'string' && event.result.trim()) h.result(event.result);
    if (event.is_error === true || event.subtype === 'error') {
      h.reason({
        kind: 'error',
        error: { message: event.result || event.message || 'agent returned an error' },
      });
    } else {
      h.reason({ kind: 'completed' });
    }
    return;
  }
  if (event.type === 'error') {
    h.error(event.message || event.error?.message || 'agent error');
  }
}

// ------------------------------------------------------------------ gemini

export function geminiFinalize(stdout, h, code) {
  const parsed = lastJson(stdout);
  if (!parsed) {
    if (code === 0 && stdout.trim()) h.result(stdout.trim());
    return;
  }
  const sessionId = parsed.session_id || parsed.sessionId;
  if (sessionId) h.session(String(sessionId));
  const error = parsed.error;
  if (error) {
    h.error(typeof error === 'string' ? error : error.message || JSON.stringify(error));
    h.reason({ kind: 'error', error: { message: typeof error === 'string' ? error : error.message || 'gemini error' } });
    return;
  }
  const text = findString(parsed, ['response', 'result', 'text', 'output', 'content']);
  if (text) h.result(text);
}

// ------------------------------------------------------------------ doubao

export function doubaoFinalize(stdout, h, code) {
  const parsed = lastJson(stdout);
  if (!parsed) {
    if (code === 0 && stdout.trim()) h.result(stdout.trim());
    return;
  }
  const conversationId = parsed.conversationId || parsed.conversation_id || parsed.sessionId;
  if (conversationId) h.session(String(conversationId));
  const status = String(parsed.status || parsed.state || '').toLowerCase();
  if (parsed.error) {
    const message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || JSON.stringify(parsed.error);
    h.error(message);
    h.reason({ kind: 'error', error: { message } });
    return;
  }
  if (status === 'waiting_input') {
    h.reason({
      kind: 'error',
      error: { message: 'Doubao is waiting for input in the desktop app; reply there and call agent_status again.' },
    });
    return;
  }
  const text = findString(parsed, ['reply', 'text', 'answer', 'content', 'message', 'result']);
  if (text) h.result(text);
  if (status === 'failed' || status === 'error' || status === 'stopped') {
    h.reason({ kind: 'error', error: { message: `Doubao status: ${status}` } });
  }
}

// -------------------------------------------------------------------- text

export function textFinalize(stdout, h, code) {
  const text = stdout.trim();
  if (text) h.result(text);
  if (code !== 0) h.reason({ kind: 'error', error: { message: 'agent exited with a nonzero status' } });
}

export const PARSERS = {
  'codex-jsonl': { line: codexLine },
  'claude-stream': { line: claudeLine },
  'gemini-json': { finalize: geminiFinalize },
  'doubao-json': { finalize: doubaoFinalize },
  text: { finalize: textFinalize },
};
