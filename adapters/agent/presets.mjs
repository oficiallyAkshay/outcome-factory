// Coding-agent CLI presets. Data only: a command, its arguments (each CLI reads the prompt from stdin),
// the output format ("stream-json" or "text"), and the flag for each setting (null: the CLI has none),
// and the environment variables the CLI needs beyond the basics (the agent child gets nothing else of the engine's).
// What Claude Code reads from the environment. KEY_VARS pick the billing (an API key beats the subscription login), so the
// engine imports them with care (claude-env.mjs). ROUTING_VARS say where and how it reaches Claude: its config folder, a
// gateway, Bedrock or Vertex, a proxy.
export const KEY_VARS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];
export const ROUTING_VARS = [
  'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SHELL', 'XDG_CONFIG_HOME',
];

export const PRESETS = {
  'claude-code': {
    cmd: 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose'], output: 'stream-json',
    model: '--model', maxTurns: '--max-turns', permissionMode: '--permission-mode', // default | acceptEdits | plan | bypassPermissions
    env: [...KEY_VARS, ...ROUTING_VARS],
  },
  codex: {
    cmd: 'codex', args: ['exec', '-'], output: 'text',
    model: '--model', maxTurns: null, permissionMode: '--sandbox', // read-only | workspace-write | danger-full-access
    env: ['OPENAI_API_KEY', 'CODEX_HOME'],
  },
  'gemini-cli': {
    cmd: 'gemini', args: [], output: 'text',
    model: '--model', maxTurns: null, permissionMode: '--approval-mode', // default | auto_edit | yolo
    env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  },
};
