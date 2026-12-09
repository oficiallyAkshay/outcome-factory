// Coding-agent CLI presets. Data only: a command, its arguments (each CLI reads the prompt from stdin),
// the output format ("stream-json" or "text"), and the flag for each setting (null: the CLI has none),
// and the environment variables the CLI needs beyond the basics (the agent child gets nothing else of the engine's).
export const PRESETS = {
  'claude-code': {
    cmd: 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose'], output: 'stream-json',
    model: '--model', maxTurns: '--max-turns', permissionMode: '--permission-mode', // default | acceptEdits | plan | bypassPermissions
    env: ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'],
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
