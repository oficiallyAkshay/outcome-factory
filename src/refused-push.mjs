// A push the Spillproof screen refused, handed to the ticket's agent: the rule, the file and the line of each finding, never the text.
// The engine pushes the branch before a step goes to another machine; when the screen refuses it the step starts on the machine that
// holds the branch, and the agent changes its own lines. A second refusal for the same findings stops the ticket (adapters/agent/cli.mjs).
import { createHash } from 'node:crypto';
import { KEY_SHAPES } from './screen.mjs';

// The lines a `git diff -U0` adds, with their new-side line numbers.
export function addedLines(diff) {
  const out = [];
  let path = null, at = 0;
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('diff ')) { path = null; continue; }
    const to = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (to) { path = to[1] === '/dev/null' ? null : to[1]; continue; }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(line);
    if (hunk) { at = Number(hunk[1]); continue; }
    if (path && line.startsWith('+') && !line.startsWith('+++')) out.push({ path, line: at++, text: line.slice(1) });
  }
  return out;
}

// The findings of the added lines, each { rule, file, line } with no text. words: regular expressions; held: a test for a secret value.
export function findingsOf(diff, { words = [], held = () => false } = {}) {
  const hit = s => words.some(w => new RegExp(w.source, w.flags.replace('g', '')).test(s));
  const out = [];
  // The screen reads the name of each changed file too: a private word in a path is a finding of the branch itself, line 0, which the agent
  // can rename. Without it such a refusal showed no finding and was taken for text that came from main.
  for (const m of String(diff).matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)) if (m[1] !== '/dev/null' && hit(m[1])) out.push({ rule: 'private-words', file: m[1], line: 0 });
  for (const l of addedLines(diff)) {
    const rule = KEY_SHAPES.some(p => p.test(l.text)) ? 'secret' : held(l.text) ? 'secret-value' : hit(l.text) ? 'private-words' : null;
    if (rule) out.push({ rule, file: l.path, line: l.line });
  }
  return out;
}

// How many findings the screen counted: "refused: private-word x26".
export const countOf = text => [...String(text).matchAll(/spillproof pre-push: refused: (\S+) x(\d+)/g)].reduce((n, m) => n + Number(m[2]), 0);

// The same findings give the same key, in any order.
export const keyOf = (findings, count = 0) => createHash('sha256').update(JSON.stringify([count, ...findings.map(f => `${f.rule}\0${f.file}\0${f.line}`).sort()])).digest('hex').slice(0, 16);

export const listOf = findings => findings.slice(0, 20).map(f => `${f.rule} in ${f.file} line ${f.line}`).join('; ');

// What the agent reads. fromMain: findings the screen counted that no line of the branch holds.
export function brief(findings, count) {
  const fromMain = Math.max(0, count - findings.length);
  return [
    findings.length ? `The push screen refused this branch. Each finding, by rule, file and line (the text is private and is not shown): ${listOf(findings)}.` : 'The push screen refused this branch.',
    findings.length ? 'These lines are yours: write them another way, make the branch one commit of the same tree so no earlier commit holds the text, then commit and push.' : '',
    fromMain ? `${fromMain} more finding${fromMain === 1 ? '' : 's'} came from main, not from your lines. A line that came from main is not yours to change: say so in your result and stop; push nothing for it.` : '',
  ].filter(Boolean).join('\n');
}

export const stopReason = findings => `the push screen refused the same findings twice (${findings.length ? listOf(findings) : 'none of them in the lines of the branch, so they came from main'}), so no more tries run`;
