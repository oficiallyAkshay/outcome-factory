// Coding-agent CLI presets. Data only: a command, its arguments ("{prompt}" is replaced by the prompt),
// the output format ("stream-json" or "text"), and the flag for each setting (null: the CLI has none).
export const PRESETS = {
  'claude-code': {
    cmd: 'claude', args: ['-p', '{prompt}', '--output-format', 'stream-json', '--verbose'], output: 'stream-json',
    maxTurns: '--max-turns', permissionMode: '--permission-mode', // default | acceptEdits | plan | bypassPermissions
  },
  codex: {
    cmd: 'codex', args: ['exec', '{prompt}'], output: 'text',
    maxTurns: null, permissionMode: '--sandbox', // read-only | workspace-write | danger-full-access
  },
  'gemini-cli': {
    cmd: 'gemini', args: ['-p', '{prompt}'], output: 'text',
    maxTurns: null, permissionMode: '--approval-mode', // default | auto_edit | yolo
  },
};
