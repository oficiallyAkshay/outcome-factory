// The `git` and `gh` of an agent session on the engine's machine (cell/receiver/outgoing.mjs has the reads and the refusals), with the
// screen of the session's hooks: the private words for this repository, key shapes and the secret values of the session. It asks
// GitHub nothing. argv: the settings file of the push guard, the program, what was typed.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guard } from '../../cell/receiver/outgoing.mjs';
import { privateWords, screenText, KEY_SHAPES } from '../../src/screen.mjs';
import { mask, remember } from '../../src/secrets.mjs';
import { agentLimit } from './write-turn.mjs';
import { publicGate } from './public-gate.mjs';

const PUSH = fileURLToPath(new URL('../../src/agent-push.mjs', import.meta.url));
const [file, tool, ...args] = process.argv.slice(2);

try {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  const screenTexts = ({ texts, own }) => {
    for (const name of s.secretEnv ?? []) remember(process.env[name]);
    // A private repository was given no words. A text that goes anywhere else is held to the whole list: nothing says that place is private.
    const words = s.words && (own || s.words.length) ? s.words.map(w => new RegExp(w, 'i')) : privateWords(s.screen ?? {});
    // The place and the line, never the word: the refusal is kept in the session's record.
    const line = (text, hit) => { const n = text.split('\n').findIndex(hit); return n < 0 ? '' : ` line ${n + 1}`; };
    const why = [];
    for (const [where, text] of Object.entries(texts)) {
      const key = t => KEY_SHAPES.some(k => k.test(t)), word = t => words.some(w => w.test(t)), held = t => mask(t) !== t;
      if (held(text)) why.push(`${where}${line(text, held)}: a secret value of this session`);
      else if (screenText({ [where]: text }, words).length) why.push(key(text) ? `${where}${line(text, key)}: a line that looks like a credential` : `${where}${line(text, word)}: a private word`);
    }
    return why.join('; ') || null;
  };
  const screenCommit = ({ commit, branch }) => {
    const r = spawnSync(process.execPath, ['--no-warnings', PUSH, file, s.remote, s.url ?? '', 'merge'], { input: `HEAD ${commit} refs/heads/${branch} ${'0'.repeat(40)}\n`, encoding: 'utf8', maxBuffer: 1 << 26 });
    return r.status === 0 ? null : String(r.stderr).trim() || 'the screen gave no answer';
  };
  process.exit(await guard(tool, args, { ...s, limit: agentLimit(process.env, { enabled: s.limiterOn !== false }), gate: publicGate(), bin: join(dirname(file), 'bin'), hooks: dirname(file), slug: s.repo, screenTexts, screenCommit }));
} catch (e) {
  process.stderr.write(`Outcome Factory refused this ${tool} call: its guard could not start (${e.message})\n`);
  process.exit(1);
}
