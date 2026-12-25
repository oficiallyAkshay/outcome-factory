// The pre-commit and commit-msg hooks of an agent run (adapters/agent/push-guard.mjs): each commit's added lines, file names and
// message are read for private words and key-shaped lines with the push's screen (src/screen.mjs), so a hit is refused when it is
// made, not after several commits. Protected paths stay a question at the push. A private repository gets no word list (the
// engine's agentWords), so only key shapes are read there.
// argv: the settings file, the hook (pre-commit or commit-msg), and for commit-msg the message file git gives.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { privateWords, refusalLines, screenDiff, pictureFolders, KEY_SHAPES, found } from './screen.mjs';

const [file, hook, msgFile] = process.argv.slice(2);
const say = text => { process.stderr.write(`Outcome Factory refused the commit: ${text}\n`); process.exit(1); };
const git = a => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 30 });

try {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  // The session's git may also work in other repositories (a test makes its own): only the run's repository is read.
  if (realpathSync(git(['rev-parse', '--git-common-dir']).trim()) !== s.common) process.exit(0);
  const words = (s.words ?? privateWords(s.screen ?? {}).map(w => w.source)).map(w => new RegExp(w, 'i'));
  let stops;
  if (hook === 'commit-msg') {
    // Comment lines are what git takes out of the message before it is stored.
    const lines = readFileSync(msgFile, 'utf8').split('\n').filter(l => !l.startsWith('#')).map(text => ({ path: '(commit message)', sign: 'm', text }));
    stops = [{ rule: 'private-words', lines: lines.filter(l => words.some(w => w.test(l.text))).map(l => ({ ...l, found: found(words, l.text) })) },
      { rule: 'secret', lines: lines.filter(l => KEY_SHAPES.some(p => p.test(l.text))) }].filter(x => x.lines.length);
  } else {
    // The same fixed read as the push (src/screen.mjs logArgs): nothing in the repository's config may change it.
    const diff = git(['-c', 'core.quotePath=false', 'diff', '--cached', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--src-prefix=a/', '--dst-prefix=b/']);
    stops = await screenDiff(diff, { words, pictures: pictureFolders(s.screen, s.repo) });
  }
  if (stops.length) say([`${stops.map(x => x.rule).join(', ')}`, ...refusalLines(stops), 'Take it out and commit again.'].join('\n'));
} catch (e) {
  say(e.message);
}
