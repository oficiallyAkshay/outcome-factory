// Coding-agent CLI presets. Data only: a command, its arguments (each CLI reads the prompt from stdin),
// the output format ("stream-json" or "text"), and the flag for each setting (null: the CLI has none),
// and the environment variables the CLI needs beyond the basics (the agent child gets nothing else of the engine's).
// What Claude Code reads from the environment. KEY_VARS pick the billing (an API key beats the subscription login), so the
// engine imports them with care (claude-env.mjs). Everything else it needs to reach Claude (its config folder, a gateway,
// Bedrock, Vertex or Foundry, a proxy and its CA file) goes through by prefix, so a new provider variable needs no release.
export const KEY_VARS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];
// What every agent child gets of the engine's environment before its preset's own variables.
export const BASICS = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'TERM'];
const PREFIXES = /^(ANTHROPIC_|CLAUDE_CODE_|AWS_|CLOUDSDK_|VERTEX_REGION_|CLOUD_ML_|GOOGLE_)/;
const NAMED = new Set(['CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'all_proxy', 'NODE_EXTRA_CA_CERTS', 'SHELL', 'XDG_CONFIG_HOME']);
// The variables of a RUNNING Claude session (the Claude app or a parent claude that started the engine). A child that
// inherited them would think it is nested in that session, and they name the person (account, e-mail), so none goes on.
const SESSION = /^(CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SSE_PORT|EXECPATH|SESSION_\w*|HOST_\w*|MESSAGING_\w*|CHILD_\w*|DESKTOP_\w*|SDK_\w*|ENABLE_SDK_\w*|STARTER_\w*|STARTUP_\w*|EMIT_\w*|ACCOUNT_UUID|ORGANIZATION_UUID|USER_EMAIL|EAGER_FLUSH|REPORT_FINDINGS|TERMINAL_MCP_TOOLS|SIMPLE|SUBAGENT_MODEL|ENABLE_ASK_USER_QUESTION_TOOL|DISABLE_CRON|DISABLE_TERMINAL_TITLE))$/;
export const isClaudeVar = k => !SESSION.test(k) && (PREFIXES.test(k) || NAMED.has(k));
// The variables of `env` Claude Code may see. The engine's own tokens (tracker keys, OF_*, webhook secrets) match nothing here.
export const claudeVars = env => Object.fromEntries(Object.entries(env ?? {}).filter(([k, v]) => v !== undefined && isClaudeVar(k)));
// The environment of an agent child: the basics, the preset's listed variables and, for a preset with `pass`, those it matches.
export const childEnv = (spec, env) => Object.fromEntries(Object.entries(env ?? {}).filter(([k, v]) => v !== undefined && (BASICS.includes(k) || (spec.env ?? []).includes(k) || (spec.pass === 'claude' && isClaudeVar(k)))));

export const PRESETS = {
  'claude-code': {
    cmd: 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose'], output: 'stream-json',
    model: '--model', maxTurns: '--max-turns', permissionMode: '--permission-mode', // default | acceptEdits | plan | bypassPermissions
    settings: '--settings', // the flag that takes a JSON settings string: used to deny tool servers by name
    images: ['--input-format', 'stream-json'], // the flags that let the prompt carry pictures: stdin is then one JSON user message
    resume: '--resume', // a RESULT line of the wrong shape goes back to the same session
    env: KEY_VARS, pass: 'claude', // pass: also every variable isClaudeVar matches (a name, so a preset stays data)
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
