/** MCP tool declarations. Pure data so the runtime stays small. */
export const TOOLS = [
  {
    name: 'dsh_delegate',
    title: 'Delegate a task to DeepSeek Harness',
    description:
      'Hand a complete task to DeepSeek Harness (DSH), a local coding agent, and return its final answer. DSH runs with its own tools (shell, file reads/edits, search, installed skills) inside cwd. ' +
      'Use this for implementation, refactoring, debugging, repo investigation, or any multi-step work you want DSH to perform instead of doing it yourself. ' +
      'Write a self-contained brief: goal, constraints, absolute paths, how to verify, and ask DSH to list what it changed. ' +
      'DSH performs ONE turn per call; pass session_id (and the same cwd) to continue a previous conversation. ' +
      'For long jobs use wait_seconds=0, then poll dsh_status; otherwise this call blocks up to wait_seconds (default 240).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          minLength: 1,
          maxLength: 200000,
          description: 'Complete task brief for DSH, including goal, constraints, absolute paths, and acceptance checks.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory for the run (the repository). Defaults to the MCP server working directory.',
        },
        session_id: {
          type: 'string',
          description: 'DSH session id returned by an earlier dsh_delegate call, to continue that conversation. Must be used with the same cwd.',
        },
        permission_mode: {
          type: 'string',
          description: 'DSH permission preset for this run (for example read-only, workspace-write, danger-full-access). Omit to use the session/default policy.',
        },
        approval_policy: {
          type: 'string',
          enum: ['ask', 'never'],
          description: 'Headless has no approval UI: "never" rejects calls that need human approval; "ask" keeps the default selection.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra absolute directories DSH may write to (repeatable --add-dir), e.g. a shared .git directory.',
        },
        idempotency_key: {
          type: 'string',
          maxLength: 128,
          description: 'Optional retry-safe key. Reusing it returns the earlier run instead of spawning a duplicate agent.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 1800,
          description: 'How long this call waits for the run before returning "running" (default 240). Use 0 to start asynchronously.',
        },
      },
      required: ['task'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'dsh_status',
    title: 'Follow a DeepSeek Harness run',
    description:
      'Read the state, recent events, tool activity, and final answer of a DSH run started by dsh_delegate. Use after dsh_delegate returns running, or to inspect a long run. ' +
      'Returns the session_id needed to continue the conversation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by dsh_delegate.' },
        tail: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'How many recent events to include (default 8).',
        },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_cancel',
    title: 'Cancel a DeepSeek Harness run',
    description: 'Stop a running DSH process tree. The session log is kept, but an interrupted run may not be resumable.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by dsh_delegate.' },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_doctor',
    title: 'Check the DeepSeek Harness connector environment',
    description:
      'Diagnose the local DSH setup: which dsh binary is used, its version, headless profile presence, credential visibility, platform, and the MCP server runtime. ' +
      'Run this when dsh_delegate reports a startup or authentication problem.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Re-resolve the dsh binary before reporting (after installing or moving it).' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_list',
    title: 'List available worker agents',
    description:
      'List every worker agent this connector can reach on this machine (DeepSeek Harness, Codex/ChatGPT, WorkBuddy/CodeBuddy, Claude Code, Gemini CLI, Hermes, Doubao, aliases), with availability, version, and install/auth hints. ' +
      'Call this first when you need to decide which agent should do the work.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Re-probe PATH/app bundles instead of using the cached result (use after installing a CLI or signing in).' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_delegate',
    title: 'Delegate a task to a worker agent',
    description:
      'Hand a complete task to one worker agent and return its final answer. Choose the worker with the agent field: dsh (DeepSeek Harness), codex (OpenAI Codex/ChatGPT), codebuddy (WorkBuddy/CodeBuddy), claude (Claude Code), gemini (Gemini CLI), hermes (Hermes), doubao (豆包). ' +
      'Each agent keeps its own login, model, tools and sandbox; the connector only routes the task. ' +
      'Give a self-contained brief: goal, constraints, absolute paths, acceptance checks, and ask for a report of what changed and what was verified. ' +
      'One turn per call. Pass session_id (and the same cwd) to continue a conversation where the agent supports it. ' +
      'For long jobs use wait_seconds=0 and poll agent_status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: {
          type: 'string',
          description:
            'Worker id, or "auto" to route by task type with fallback. Aliases also work: gpt/chatgpt/openai -> codex, workbuddy/wb -> codebuddy, deepseek -> dsh, claude-code -> claude, google-gemini -> gemini, hermes-agent -> hermes, bytedance/豆包 -> doubao.',
        },
        task: {
          type: 'string',
          minLength: 1,
          maxLength: 200000,
          description: 'Complete task brief for the worker, including goal, constraints, absolute paths, and acceptance checks.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory (the repository). Defaults to DSH_CONNECTOR_DEFAULT_CWD or the MCP server cwd.',
        },
        session_id: {
          type: 'string',
          description:
            'Session/conversation id returned by an earlier call, to continue that agent conversation. Must be used with the same cwd, and cannot be combined with agent="auto" (a session belongs to one worker).',
        },
        permission_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access', 'plan', 'default'],
          description:
            'Normalized permission level, mapped to each agent’s own flags. workspace-write is the safe default for code edits. Claude/CodeBuddy map to acceptEdits, Codex to --sandbox workspace-write, Gemini to auto_edit.',
        },
        approval_policy: {
          type: 'string',
          enum: ['ask', 'never'],
          description:
            'Only used by DeepSeek Harness headless; passing it to another worker is rejected rather than ignored.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Extra absolute directories the worker may use. Supported by dsh, claude, codebuddy and gemini; other workers reject it rather than silently ignoring the extra paths.',
        },
        model: {
          type: 'string',
          description:
            'Optional model override for workers that accept --model/-m (codex, claude, codebuddy, gemini, hermes, doubao). DeepSeek Harness rejects it; configure the headless profile instead.',
        },
        idempotency_key: {
          type: 'string',
          maxLength: 128,
          description: 'Optional retry-safe key. Reusing it returns the earlier run instead of spawning a duplicate agent.',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 1800,
          description: 'How long this call waits before returning "running" (default 240, max 1800). Use 0 to start asynchronously.',
        },
      },
      required: ['agent', 'task'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'agent_status',
    title: 'Follow a worker-agent run',
    description:
      'Read the state, recent events, tool activity, and final answer of a run started by agent_delegate (or a dsh_* alias). ' +
      'Also returns the session_id needed to continue the conversation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by agent_delegate.' },
        tail: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'How many recent events to include (default 8).',
        },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agent_cancel',
    title: 'Cancel a worker-agent run',
    description: 'Stop a running worker process tree. The agent session log may remain, but an interrupted run may not be resumable.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', minLength: 1, description: 'The run_id returned by agent_delegate.' },
      },
      required: ['run_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'agent_doctor',
    title: 'Diagnose worker agents',
    description:
      'Diagnose one worker (agent field) or list every worker’s detection, command, version, capabilities, and install/auth hints. ' +
      'Use when agent_delegate reports that an agent is unavailable or fails to start.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: {
          type: 'string',
          description: 'Optional worker id or alias. Omit to diagnose all workers.',
        },
        probe: {
          type: 'boolean',
          description: 'Run a non-interactive health probe where available (Codex login status, Doubao CDP/status, Gemini credentials).',
        },
        refresh: {
          type: 'boolean',
          description: 'Re-probe PATH/app bundles and run the health probe fresh instead of using the cached detection.',
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];
