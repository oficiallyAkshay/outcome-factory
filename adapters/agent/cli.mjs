// The coding-agent adapter for any CLI. Claude Code is the default: `claude -p`.
// Any other CLI: pass cmd and args (a function from the prompt to the argument list) in the config.
// An agent step starts from an index file: the prompt names that file and the ticket.
// env: a hook that picks the variables for each call, go => go(vars) (the account pool's env fits it).
import { exec } from '../exec.mjs';

export const PRESETS = {
  'claude-code': { cmd: 'claude', args: p => ['-p', p, '--output-format', 'text'] },
};

export function cliAgent({ preset = 'claude-code', cmd, args, cwd, run = exec, env = go => go({}) } = {}) {
  const p = PRESETS[preset] ?? {};
  const command = cmd ?? p.cmd;
  const argv = args ?? p.args;
  const call = (prompt, vars) => run(command, argv(prompt), { cwd, env: vars });
  return {
    name: preset,
    async run({ index, ticket, outputs, instructions = [] }) {
      const told = instructions.length ? `Instructions from a person on this ticket:\n${instructions.map(i => `- ${i}`).join('\n')}\n` : '';
      const prompt = `Start from the index file ${index}. Work on ticket ${ticket.id}: ${ticket.title ?? ''}.\n${told}` +
        `Earlier step outputs: ${JSON.stringify(outputs).slice(0, 4000)}\nEnd with one line: RESULT: <short result>.`;
      return env(async vars => {
        const out = await call(prompt, vars);
        return { result: (out.match(/RESULT:\s*(.*)/)?.[1] ?? out.trim().split('\n').at(-1) ?? '').trim() };
      });
    },
    // Answer a note that is itself a question. The text it returns is posted where the note came from.
    async reply({ ticket, text, question }) {
      const prompt = `A person asked a question on ticket ${ticket.id}: ${ticket.title ?? ''}.\n` +
        `Open question to them: ${JSON.stringify(question)}.\nTheir question: ${JSON.stringify(text)}\nAnswer it in a few plain lines.`;
      return (await call(prompt)).trim();
    },
    // Read a note for what it asks. It never matches the note to the offered choices.
    async interpret(note, question) {
      const prompt = `A person wrote a note on a ticket. Open question: ${JSON.stringify(question)}.\nNote: ${JSON.stringify(note.text)}\n` +
        'Say what the note does. Reply with JSON only: {"kind":"answer"|"question"|"instruction","text":"<what it says, in plain words>"}';
      const out = await env(vars => call(prompt, vars));
      try { return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch { return { kind: 'answer', text: note.text }; }
    },
  };
}
