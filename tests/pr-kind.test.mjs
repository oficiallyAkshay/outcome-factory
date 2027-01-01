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
import { mergedPulls } from '../scripts/release-tags.mjs';
const mergedBodies = (...a) => mergedPulls(...a).map(p => p.body);

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('gate.yml checks the kind on each pull request with the pinned Shipsheet step, again on an edited description, and the gate job needs it', () => {
  const gate = read('.github/workflows/gate.yml');
  assert.match(gate, /types: \[opened, synchronize, reopened, edited\]/);
  assert.match(gate, /change:\n\s+if: github\.event_name == 'pull_request'/);
  assert.match(gate, /uses: outcome-factory\/shipsheet@[0-9a-f]{40}\n\s+with:\n\s+mode: check/, 'the step is pinned to a full commit');
  assert.match(gate, /needs: \[scope, test, test-mac, pack, change\]/);
});

test('the release sets the version from merged kinds, the app repository too, and asks no one to raise package.json', () => {
  const wf = read('.github/workflows/release.yml');
  assert.doesNotMatch(wf, /APP_REPO|ALSO_TOKEN|APP_READ_TOKEN/, 'the app kinds come from refs here, with no app token');
  assert.match(wf, /pull-requests: read/);
  for (const f of ['.github/workflows/release.yml', 'docs/guides/release.md', '.github/CONTRIBUTING.md', 'README.md', 'docs/changelog.md'])
    assert.doesNotMatch(read(f), /by hand (?:in|for)[^.\n]*package\.json|package\.json by hand|raise[sd]? package\.json/i, `${f} asks for a hand raise`);
});

test('merged pull requests are read from the pull request list since the tag time', () => {
  const pages = [
    [...Array(98)].map((_, i) => ({ merged_at: null, updated_at: '2026-12-10T09:00:00Z', body: '' })).concat(
      { merged_at: '2026-12-10T08:00:00Z', updated_at: '2026-12-10T08:00:00Z', body: 'Kind: feature' },
      { merged_at: '2026-12-10T07:00:00Z', updated_at: '2026-12-10T07:00:00Z', body: 'no kind' }),
    [{ merged_at: '2026-12-09T01:00:00Z', updated_at: '2026-12-10T06:00:00Z', body: 'Kind: feature' }, { merged_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', body: 'Kind: fix' }],
  ];
  const asked = [];
  const gh = args => { asked.push(args[1]); return JSON.stringify(pages[Number(/&page=(\d+)/.exec(args[1])[1]) - 1] ?? []); };
  assert.deepEqual(mergedBodies('o/r', '2026-12-09T12:00:00Z', gh), ['Kind: feature', 'no kind']);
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
