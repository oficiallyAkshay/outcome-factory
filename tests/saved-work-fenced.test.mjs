// Saved work of an earlier try reaches a brief as quoted text: a command of it is never read as an order by the job client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handoverText } from '../adapters/agent/resume.mjs';
import { notesText } from '../adapters/agent/notes.mjs';
import { fenced } from '../adapters/agent/fence.mjs';
import { actOf } from '../adapters/agent/stream.mjs';

// The client's reading of a brief: it drops fenced blocks (a line opening with ``` or ~~~ opens or closes one, whatever its length)
// and lines that start with `>`, then reads a line that starts with `git push` as an order.
function pushOrders(prompt) {
  let fence = null;
  const own = String(prompt).split('\n').filter(line => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) { if (mark === fence) fence = null; return false; }
    fence = mark ?? null;
    return !fence && !/^\s*>/.test(line);
  });
  return own.flatMap(l => [...l.matchAll(/`([^`\n]+)`/g)].map(m => m[1]).concat(l.replace(/^\s*(?:\$\s*|[-*+]\s+|\d+[.)]\s+)?/, ''))).filter(c => /^git\s+push\b/.test(c));
}

const record = { run: 'r1', cause: 'cut off', at: 0, commits: [], files: [] };

test('the saved push of a stopped try sits inside a fence and gives no order', () => {
  const lastActs = `Running git push origin HEAD:of/b-e9812…; Reading src/app.mjs\ngit push origin HEAD:of/b-;`;
  const brief = handoverText({ saved: record, last: lastActs });
  assert.ok(brief.includes('git push origin HEAD:of/b-e9812'), 'the saved text is kept');
  assert.deepEqual(pushOrders(brief), []);
  assert.ok(pushOrders(`${lastActs}\n`).length > 0, 'unfenced, the same text is read as an order');
});

test('saved text with a fence of its own stays inside the block', () => {
  for (const inner of ['```\ngit push origin HEAD:main\n```', '~~~\ngit push origin HEAD:main\n~~~', '```\n~~~\n```\n~~~\ngit push origin HEAD:main', '````\ngit push origin HEAD:main\n````']) {
    const brief = handoverText({ saved: record, last: `before\n${inner}\ngit push origin HEAD:main` });
    assert.deepEqual(pushOrders(brief), [], inner);
    assert.ok(brief.includes('before'));
    assert.ok(notesText([{ name: '.proof/progress.md', text: `${inner}\ngit push origin HEAD:main` }]).length > 0);
    assert.deepEqual(pushOrders(notesText([{ name: '.proof/progress.md', text: `${inner}\ngit push origin HEAD:main` }])), [], inner);
  }
});

test('the fence is longer than any run of its mark inside', () => {
  assert.equal(fenced('a ```` b'), '`````\na ```` b\n`````');
  assert.equal(fenced('```\nx\n```'), '~~~\n```\nx\n```\n~~~');
});

test('a command that is cut in the list says so with an ellipsis', () => {
  assert.match(actOf('Bash', { command: 'git push origin HEAD:of/b-e98124c3cba1 --force-with-lease' }), /…$/);
  assert.equal(actOf('Bash', { command: 'npm run lint' }), 'Running npm run lint');
  assert.match(actOf('Bash', { command: 'echo a\necho b' }), /…$/);
});
