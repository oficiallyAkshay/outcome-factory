// The hourly step lists a repository that pins an older Spillproof release and opens its pin pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { repin, pinOne, watchPins, pinAlarmKey, latestRelease, SPILLPROOF } from '../src/spillproof-pins.mjs';

const OLD = 'a'.repeat(40), NEW = 'b'.repeat(40), rel = { tag: 'v9.9.9', sha: NEW };
const wf = sha => `jobs:\n  gate:\n    steps:\n      - uses: ${SPILLPROOF}@${sha} # v9.9.8\n`;
const b64 = t => Buffer.from(t).toString('base64');

test('repin moves an older pin, keeps a current one, and ignores a file with no step', () => {
  assert.equal(repin(wf(OLD), rel), wf(NEW).replace('# v9.9.8', '# v9.9.9'));
  assert.equal(repin(wf(NEW), rel), null);
  assert.equal(repin('jobs: {}\n', rel), null);
});

// A fake of the gh commands of one repository: files maps a workflow name to its text.
function fake(files, { prs = [] } = {}) {
  const calls = [];
  const gh = async args => {
    calls.push(args);
    const p = args[args[1] === '-X' ? 3 : 1];
    if (p === 'repos/o/R') return JSON.stringify({ default_branch: 'main' });
    if (p.startsWith('repos/o/R/contents/.github/workflows?')) return JSON.stringify(Object.keys(files).map(name => ({ name, path: `.github/workflows/${name}` })));
    if (p.startsWith('repos/o/R/contents/.github/workflows/')) return JSON.stringify({ content: b64(files[p.split('/').pop().split('?')[0]]), sha: 'blob1' });
    if (p.startsWith('repos/o/R/pulls?')) return JSON.stringify(prs);
    if (p.startsWith('repos/o/R/git/ref/heads/')) return JSON.stringify({ object: { sha: 'c'.repeat(40) } });
    return '{}';
  };
  return { calls, kernel: { gh } };
}

test('a repository on an older pin gets one pin pull request', async () => {
  const f = fake({ 'ci.yml': wf(OLD) });
  assert.equal(await pinOne('o/R', rel, f.kernel), 'opened');
  const put = f.calls.find(a => a[1] === '-X');
  assert.ok(put.includes('branch=spillproof-v9.9.9'));
  const content = put.find(a => a.startsWith('content=')).slice(8);
  assert.match(Buffer.from(content, 'base64').toString(), new RegExp(`spillproof@${NEW} # v9.9.9`));
  assert.ok(f.calls.some(a => a[1] === 'repos/o/R/pulls' && a.includes('head=spillproof-v9.9.9')));
});

test('current, missing and already-open repositories open nothing', async () => {
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': wf(NEW) }).kernel), 'current');
  assert.equal(await pinOne('o/R', rel, fake({ 'ci.yml': 'jobs: {}\n' }).kernel), 'missing');
  const f = fake({ 'ci.yml': wf(OLD) }, { prs: [{ number: 1 }] });
  assert.equal(await pinOne('o/R', rel, f.kernel), 'open');
  assert.ok(!f.calls.some(a => a[1] === '-X'));
});

test('the hourly step lists the repository that pins an older release, then clears it once current', async () => {
  const db = open(':memory:');
  let state = 'opened';
  const kernel = {
    get: async () => ({ body: { login: 'o' } }),
    gh: async args => {
      const p = args[1];
      if (p === `repos/${SPILLPROOF}/releases/latest`) return JSON.stringify({ tag_name: 'v9.9.9' });
      if (p.includes('/git/ref/tags/')) return JSON.stringify({ object: { type: 'commit', sha: NEW } });
      return JSON.stringify([{ nameWithOwner: 'o/R' }, { nameWithOwner: 'o/Fresh' }]);
    },
  };
  const pin = async slug => (slug === 'o/R' ? state : 'current');
  assert.deepEqual(await watchPins(db, { kernel, pin }), { opened: ['o/R'], behind: ['o/R'] });
  assert.equal(db.alarms().length, 0, 'a pin pull request in flight is the fix, not a fault');
  state = 'open';
  await watchPins(db, { kernel, pin });
  assert.equal(db.alarms().length, 0);
  state = 'missing';
  await watchPins(db, { kernel, pin });
  assert.match(db.alarms().find(a => a.key === pinAlarmKey('o/R')).text, /no Spillproof step/);
  state = 'current';
  await watchPins(db, { kernel, pin });
  assert.equal(db.alarms().length, 0);
});

test('latestRelease reads through an annotated tag', async () => {
  const kernel = { gh: async args => JSON.stringify(args[1].endsWith('/releases/latest') ? { tag_name: 'v1' } : args[1].includes('/git/ref/tags/') ? { object: { type: 'tag', sha: OLD } } : { object: { sha: NEW } }) };
  assert.deepEqual(await latestRelease(kernel), { tag: 'v1', sha: NEW });
});
