// Each pull request says its kind, feature or fix; the release sets the version from the kinds merged since the newest tag,
// the gate check fails a pull request with none, and the outcome review checks the kind against the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { LAND } from '../src/landing.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { kindOf } from '../scripts/pr-kind.mjs';
import { nextVersion, mergedKinds } from '../scripts/next-version.mjs';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('next-version gives 0.4.0 after v0.3.54 when a merged pull request is a feature, and 0.3.55 when all are fixes', () => {
  const tags = ['v0.3.9', 'v0.3.54', 'v0.3.53', 'app', 'page-20261209030721'];
  assert.equal(nextVersion(tags, ['fix', 'feature', 'fix']), '0.4.0');
  assert.equal(nextVersion(tags, ['fix', 'fix']), '0.3.55');
  assert.equal(nextVersion(tags, []), '0.3.55', 'a release with no pull request read is a patch');
  assert.equal(nextVersion(['app'], ['feature'], '0.3.0'), '0.3.0', 'the first release takes the given version');
});

test('the kind is one line of the description; none, both, or a word inside a sentence is no kind', () => {
  assert.equal(kindOf('Closes T-1\n\nKind: feature'), 'feature');
  assert.equal(kindOf('kind:  Fix \r\nmore'), 'fix');
  assert.equal(kindOf('Kind: feature\nKind: fix'), null, 'the template unedited names both');
  assert.equal(kindOf('This kind: fix of things'), null);
  assert.equal(kindOf(null), null);
  assert.equal(kindOf(read('.github/pull_request_template.md')), null, 'the template is a choice, not a kind');
});

test('a pull request with no kind fails the gate check script, one with a kind passes', () => {
  const run = body => { try { return { code: 0, out: execFileSync('node', ['scripts/pr-kind.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PR_BODY: body }, encoding: 'utf8', stdio: 'pipe' }) }; } catch (e) { return { code: e.status, out: String(e.stderr) }; } };
  const none = run('Closes T-1');
  assert.equal(none.code, 1);
  assert.match(none.out, /names no kind/);
  assert.deepEqual(run('Kind: fix'), { code: 0, out: 'kind: fix\n' });
});

test('gate.yml runs the kind check on each pull request, again on an edited description, and the gate job needs it', () => {
  const gate = read('.github/workflows/gate.yml');
  assert.match(gate, /types: \[opened, synchronize, reopened, edited\]/);
  assert.match(gate, /ref: '\$\{\{ github\.event\.pull_request\.base\.sha \}\}'/, 'the check comes from the base, never from the pull request it judges');
  assert.match(gate, /then node scripts\/pr-kind\.mjs;[^\n]*\n\s+env:\n\s+PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}/);
  assert.match(gate, /needs: \[scope, test, test-mac, pack, kind, note, cell-version\]/);
});

test('the release sets the version from merged kinds, the app repository too, and asks no one to raise package.json', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /next-version\.mjs --repo "\$GITHUB_REPOSITORY" "\$\{tagv\[@\]\}"/);
  assert.doesNotMatch(wf, /APP_REPO|ALSO_TOKEN|APP_READ_TOKEN/, 'the app kinds come from refs here, with no app token');
  assert.doesNotMatch(read('scripts/next-version.mjs'), /::warning::/, 'the release no longer warns that the app repository is not read');
  assert.match(wf, /pull-requests: read/);
  for (const f of ['.github/workflows/release.yml', 'docs/guides/release.md', '.github/CONTRIBUTING.md', 'README.md', 'docs/changelog.md', 'scripts/next-version.mjs'])
    assert.doesNotMatch(read(f), /by hand (?:in|for)[^.\n]*package\.json|package\.json by hand|raise[sd]? package\.json/i, `${f} asks for a hand raise`);
});

test('merged kinds are read from the pull request list since the tag time, a pull request with no kind counting as a fix', () => {
  const pages = [
    [...Array(98)].map((_, i) => ({ merged_at: null, updated_at: '2026-12-10T09:00:00Z', body: '' })).concat(
      { merged_at: '2026-12-10T08:00:00Z', updated_at: '2026-12-10T08:00:00Z', body: 'Kind: feature' },
      { merged_at: '2026-12-10T07:00:00Z', updated_at: '2026-12-10T07:00:00Z', body: 'no kind' }),
    [{ merged_at: '2026-12-09T01:00:00Z', updated_at: '2026-12-10T06:00:00Z', body: 'Kind: feature' }, { merged_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', body: 'Kind: fix' }],
  ];
  const asked = [];
  const gh = args => { asked.push(args[1]); return JSON.stringify(pages[Number(/&page=(\d+)/.exec(args[1])[1]) - 1] ?? []); };
  assert.deepEqual(mergedKinds('o/r', '2026-12-09T12:00:00Z', gh), ['feature', 'fix']);
  assert.equal(asked.length, 2, 'it stops at the page that reaches back past the tag');
  assert.match(asked[0], /^repos\/o\/r\/pulls\?state=closed&sort=updated&direction=desc&per_page=100&page=1$/);
});

test('the build result carries the kind, the agent is told to say it, and the review reads it for each child after the merge', async () => {
  assert.equal(parseResult('RESULT: {"status":"done","result":"r","prKind":"feature"}').prKind, 'feature');
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"r","prKind":"big"}'));
  assert.match(CONTRACT, /"prKind": "feature" when it gives an app user or a developer using the public API more power, "fix" for fixes and internal work/);
  assert.match(read('template/index/build.md'), /"prKind":"feature"\|"fix"/);
  assert.match(LAND({ branch: 'b' }), /`Kind: fix` or `Kind: feature` \(the same as "prKind" of your RESULT\)/);
  const db = open();
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', title: 'Goal', body: 'Goal\n\nDone when:\n- [ ] one' });
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build', title: 'Add export', parent: 'G', outcome: 'G', line: 1 });
  db.upsertTicket({ id: 'T-2', source: 'local', job: 'build', title: 'Fix typo', parent: 'G', outcome: 'G', line: 1 });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setPr('T-1#1', 12);
  const { code, waits } = builtins({ github: { slug: 'o/r', pr: async () => ({ state: 'merged' }) } });
  // A result that names no kind counts as a fix.
  await waits['github.pr.merged']({ db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { make: { status: 'done', result: 'r' } }, step: {} });
  const kids = code['outcome.children']({ db, ticket: db.ticket('G') });
  assert.deepEqual(kids.find(k => k.id === 'T-1').pull, { number: 12, kind: 'fix' }, 'the review input: the pull request and its kind');
  assert.equal(kids.find(k => k.id === 'T-2').pull, undefined, 'a child with no pull request carries none');
});

test('the review fails a pull request whose kind does not match its change, and says why', () => {
  const review = read('template/index/review.md');
  assert.match(review, /## Pull request kind/);
  assert.match(review, /marked fix that gives a user more power, one marked feature that gives none, or one with no kind fails: the line it serves is not met, its `evidence` names the pull request, its kind and the power it gives or lacks/);
  // The verdict that rule gives is a shape the review step takes: the line not met, the reason in evidence, one ticket to set it right.
  const verdict = parseResult('RESULT: {"status":"done","result":"r","verdict":"more","lines":[{"line":1,"result":"not met","evidence":"pull request 12 is marked fix but adds the export route"}],"tickets":[{"title":"Release the export route as a feature","body":"b","line":1}]}');
  assert.equal(verdict.lines[0].result, 'not met');
  assert.match(verdict.lines[0].evidence, /marked fix but adds/);
});

test('a step that waits on a click the app does not report is refused with the note, before any CI run', async () => {
  const { noteGap } = await import('../scripts/pr-kind.mjs');
  const body = steps => `Closes T-1\nTitle: Open a question's page\nNote: Press the Open page button on a question to open its page in your browser.\nPicture: .github/notes/x.svg\nSteps: ${JSON.stringify(steps)}\nKind: feature`;
  const bad = noteGap(body([{ target: '.not-listed', text: 'Press Open page.', until: 'click' }]));
  assert.match(bad, /\.not-listed.*app-actions\.json/);
  assert.equal(noteGap(body([{ target: '[data-open-page]', text: 'Press Open page.', until: 'click' }])), null);
  assert.match(noteGap(body([{ target: '.oc-card', text: 'Open an outcome.', until: '.nowhere' }])), /\.nowhere.*app-actions\.json/);
  assert.equal(noteGap(body([{ target: '.oc-card', text: 'Open an outcome.', until: 'click' }])), null);
  assert.equal(noteGap(body([{ target: '.oc-card', text: 'Open an outcome.', until: '.gside' }])), null);
  assert.equal(noteGap(body([{ target: '.oc-card', text: 'This is a card.' }])), null, 'a step with no until is not checked here');
});

test('a step on a control the pull request itself lists is accepted, read from the head files of the gate', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { noteGap } = await import('../scripts/pr-kind.mjs');
  const head = mkdtempSync(join(tmpdir(), 'head-'));
  mkdirSync(join(head, 'docs/design'), { recursive: true });
  const list = JSON.parse(rf(new URL('../docs/design/app-actions.json', import.meta.url), 'utf8'));
  list.actions.push({ control: '[data-own-new]', shows: '[data-did~="own-new"]' });
  writeFileSync(join(head, 'docs/design/app-actions.json'), JSON.stringify(list));
  const body = `Closes T-1\nTitle: Open a question's page\nNote: Press the Open page button on a question to open its page in your browser.\nPicture: .github/notes/x.svg\nSteps: ${JSON.stringify([{ target: '[data-own-new]', text: 'Press Open page.', until: 'click' }])}\nKind: feature`;
  assert.match(noteGap(body), /data-own-new/, 'the base list alone refuses it');
  const was = process.env.HEAD_DIR;
  process.env.HEAD_DIR = head;
  try { assert.equal(noteGap(body), null); } finally { was === undefined ? delete process.env.HEAD_DIR : process.env.HEAD_DIR = was; }
});
