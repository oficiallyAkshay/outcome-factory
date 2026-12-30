// The words of a run's activity line (runs.act): the telling part of a command or file, and which lines are no activity.
// Used where the line is made (adapters/agent/stream.mjs, cell/receiver/message-hook.mjs) and where it is stored (db.noteAct).

// A leading folder change or variable setting says where or with what a command runs, not what it does.
const LEAD = /^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;|\n)|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)(?:\s*(?:&&|;|\n)|\s+(?=\S)))\s*/;

// The command without its leading folder changes and variable settings.
export function telling(command) {
  let c = String(command ?? '').trim();
  for (let i = 0; i < 12; i++) { const n = c.replace(LEAD, ''); if (n === c) break; c = n; }
  return c;
}

// A command cut to its first line and n characters says so with an ellipsis.
export function cutCommand(command, n) {
  const c = telling(command), l = c.split('\n')[0];
  return l.length > n || l.length < c.trim().length ? `${l.slice(0, n)}…` : l;
}

// The last two parts of a path.
export const lastParts = p => String(p ?? '').split('/').filter(Boolean).slice(-2).join('/');

// A RESULT record is the end of a step, never what the agent does now.
export const isResult = t => /^\W*RESULT:/m.test(String(t ?? ''));

const FILE_FORMS = /^(Read|Edit|Write|MultiEdit|NotebookEdit): (\S.*)$/s;

// A stored line from any writer (also an older receiver on the other machine): the telling part of a command first, the end of a path.
export function tidyAct(text) {
  const t = String(text);
  const f = FILE_FORMS.exec(t);
  if (f) return `${f[1]}: ${lastParts(f[2])}`;
  const m = /^(Bash: |Running )(.*)$/s.exec(t);
  if (m) { const c = telling(m[2]); return c ? `${m[1]}${c}` : t; }
  return t;
}
