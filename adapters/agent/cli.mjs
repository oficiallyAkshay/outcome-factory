// The coding-agent adapter for any CLI. Claude Code is the default: `claude -p`.
// Any other CLI: pass cmd and args (a function from the prompt to the argument list) in the config.
// An agent step starts from an index file: the prompt names that file and the ticket.
import { exec } from '../exec.mjs';

export const PRESETS = {
  'claude-code': { cmd: 'claude', args: p => ['-p', p, '--output-format', 'text'] },
};

export function cliAgent({ preset = 'claude-code', cmd, args, cwd, run = exec } = {}) {
  const p = PRESETS[preset] ?? {};
  const command = cmd ?? p.cmd;
  const argv = args ?? p.args;
  const call = prompt => run(command, argv(prompt), { cwd });
  return {
    name: preset,
    async run({ index, ticket, outputs }) {
      const prompt = `Start from the index file ${index}. Work on ticket ${ticket.id}: ${ticket.title ?? ''}.\n` +
        `Earlier step outputs: ${JSON.stringify(outputs).slice(0, 4000)}\nEnd with one line: RESULT: <short result>.`;
      const out = await call(prompt);
      return { result: (out.match(/RESULT:\s*(.*)/)?.[1] ?? out.trim().split('\n').at(-1) ?? '').trim() };
    },
    // Read a note for what it asks. It never matches the note to the offered choices.
    async interpret(note, question) {
      const prompt = `A person wrote a note on a ticket. Open question: ${JSON.stringify(question)}.\nNote: ${JSON.stringify(note.text)}\n` +
        'Say what the note does. Reply with JSON only: {"kind":"answer"|"question"|"instruction","text":"<what it says, in plain words>"}';
      const out = await call(prompt);
      try { return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch { return { kind: 'answer', text: note.text }; }
    },
  };
}
