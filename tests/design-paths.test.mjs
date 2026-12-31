// The four design paths: the brief picks one, and a ticket line marks a small fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { lookJobOf, briefFaults, designReview, currentDesign } from '../src/design-gate.mjs';
import { planFan } from '../src/design-fan.mjs';
import { ticketRules } from '../adapters/tracker/core.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { restores } from '../src/roles.mjs';
import { answer } from '../src/questions.mjs';
import { needsLook } from '../src/landing.mjs';
import { routable } from '../src/look-route.mjs';

const TPL = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const RUNBOOK = JSON.parse(readFileSync(join(TPL, 'runbooks', 'design.json'), 'utf8'));
const TODAY = [{ screen: 'front', page: 'today/front/index.html', picture: 'a.png' }];
const brief = (path, more = {}) => ({ status: 'done', result: 'ok', design: { path, screens: [{ id: 'front', name: 'Front', what: 'the numbers' }],
  brief: { rules: ['docs/design/rules.md'], approved: ['the v2 board look'], platform: 'web, 1500 and 390 px' }, board: [{ source: 'https://example.com/ref', note: 'quiet' }],
  area: { product: [{ id: 'front', name: 'Front' }], changes: [{ screen: 'front', parts: [] }], affects: [], requirements: ['The numbers show'] }, ...more } });
const FINDING = { key: 'header-cut', title: 'The header is cut', problem: 'The header is cut off on a phone.', detail: 'Seen at 390.', screen: 'Front', state: 'loaded', width: '390', right: 'The whole header shows.',
  images: [{ label: 'Before', image: 'a.png', shows: 'screen' }, { label: 'After', image: 'b.png', shows: 'screen' }], rank: 1, needsOwner: false };
const AUDIT = { status: 'done', result: 'audited', skill: 'the design skill', parts: [{ part: 'Front', ran: 'opened it' }], findings: [FINDING], dropped: [] };

function setup(turns, { body = '' } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Look over the home page', body, job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'paths-'));
  writeFileSync(join(dir, 'a.png'), 'before picture');
  writeFileSync(join(dir, 'b.png'), 'after picture');
  mkdirSync(join(dir, 'today', 'front'), { recursive: true });
  writeFileSync(join(dir, 'today', 'front', 'index.html'), '<p>today</p>');
  const ran = [], heard = [], used = {};
  const agent = { dir: async () => dir, run: async ({ step, instructions }) => {
    ran.push(step.id);
    heard.push(instructions.join('\n'));
    const list = turns[step.id] ?? [], n = used[step.id] = (used[step.id] ?? 0) + 1;
    const t = list[Math.min(n, list.length) - 1];
    if (t instanceof Error) throw t;
    return structuredClone(t);
  } };
  const tracker = local({ db });
  const { door } = createApi(db, { tracker, lanes: [{ id: 'rest', catchAll: true, slots: 1 }], repos: { r: {} }, token: 'made-up', log: () => {} });
  const adapters = { agent, tracker, door };
  const { code, waits } = builtins(adapters);
  const once = () => runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code, waits });
  const go = async () => { let r; for (let i = 0; i < 8; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  return { db, go, ran, heard };
}

test('an audit path draws, builds and lands nothing, and with no line its findings go to the owner', async () => {
  const { db, go, ran } = setup({ brief: [brief('audit')], audit: [AUDIT] });
  await go();
  assert.deepEqual(ran, ['brief', 'audit']);
  const q = db.openQuestion('D').body;
  assert.equal(q.picks.length, 1);
  assert.match(q.picks[0].text, /Screen: Front\nState: loaded\nWidth: 390\nRight: The whole header shows\./);
  assert.ok(!db.children('D').length, 'nothing is filed before he picks');
  answer(db, 'D', { round: db.openQuestion('D').round, choice: null, text: 'header-cut' });
  const end = await go();
  assert.equal(end.state, 'done', JSON.stringify(end));
  assert.deepEqual(ran, ['brief', 'audit']);
  const [fix] = db.tickets().filter(t => t.id !== 'D' && t.title.startsWith('The header is cut'));
  assert.match(fix.body, /Screen: Front/);
  assert.equal(db.entries(fix.id, 'attachment').length, 2, 'the filed ticket holds the pictures of its finding');
});

test('an audit with `Owner review: no` asks nothing and must file its fixes', async () => {
  const { db, go, ran, heard } = setup({ brief: [brief('audit')], audit: [AUDIT] }, { body: 'Owner review: no' });
  await go();
  assert.equal(db.openQuestion('D'), null);
  assert.ok(!ran.includes('draw') && !ran.includes('build'));
  assert.ok(heard.some(h => /outcome-factory file/.test(h)), 'unfiled findings are sent back to be filed');
});

test('an audit with `Owner review: no` that filed its fixes ends done, with no question', async () => {
  const filing = { outcome: { title: 'Parent: the home page reads well', goal: 'The home page reads well.', lines: [{ title: 'Header whole', detail: 'The header shows whole on a phone.' }], reasons: [{ line: 1, reason: 'A picture shows it.' }] },
    tickets: [{ key: 'header-cut', title: 'The header is cut', body: 'Screen: Front', done: ['The header shows whole on a phone.'], repo: 'r', line: 1 }], fates: [] };
  const { db, go, ran } = setup({ brief: [brief('audit')], audit: [{ ...AUDIT, filing }] }, { body: 'Owner review: no' });
  const r = await go();
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.deepEqual(ran, ['brief', 'audit']);
  assert.equal(db.openQuestion('D'), null);
  const [fix] = db.tickets().filter(t => t.title.startsWith('The header is cut'));
  assert.equal(db.entries(fix.id, 'attachment').length, 2);
});

test('the brief of an audit under a schedule owes no audit result, whatever parts it names, and its audit step still does', async () => {
  const parts = [{ part: 'Front', notRun: 'the brief runs no part', lacks: 'a signed-in browser' }];
  const { db, go, ran, heard } = setup({ brief: [{ ...brief('audit'), parts }], audit: [{ ...AUDIT, parts }, AUDIT] });
  db.upsertTicket({ id: 'S', source: 's', title: 'Parent: The site is audited on a schedule', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'D', source: 's', title: 'Design audit of the home page', parent: 'S', job: 'design', intent: 'open' });
  await go();
  assert.equal(ran.filter(x => x === 'brief').length, 1, 'the brief is not sent back or failed');
  assert.ok(ran.includes('audit'));
  assert.ok(heard.some(h => /These parts need a machine this one lacks: Front/.test(h)), 'the audit step is held to its parts');
});

test('an audit that ends done with an open part of its own goes back once to finish it', async () => {
  const short = { ...AUDIT, leftOut: [{ part: 'the contrast and focus sweep', state: 'own', repo: 'r' }] };
  const { go, ran, heard } = setup({ brief: [brief('audit')], audit: [short, AUDIT] });
  await go();
  assert.deepEqual(ran, ['brief', 'audit', 'audit']);
  assert.match(heard.at(-1), /the contrast and focus sweep.*Finish them now/s);
});

test('the nearest `Owner review:` line decides, and none means yes', () => {
  const db = { ticket: id => ({ O: { id: 'O', body: 'Owner review: no' } })[id] };
  assert.equal(designReview(db, { body: '' }), 'yes');
  assert.equal(designReview(db, { body: '', parent: 'O' }), 'no');
  assert.equal(designReview(db, { body: 'Owner review: yes', parent: 'O' }), 'yes');
});

test('an audit finding with no screen, state, width, right or picture goes back once', async () => {
  const { width, images, ...bare } = FINDING;
  const { db, go, heard } = setup({ brief: [brief('audit')], audit: [{ ...AUDIT, findings: [bare] }, AUDIT] });
  await go();
  assert.ok(heard.some(h => /These lack some: "header-cut": "width", a picture/.test(h)));
  assert.equal(db.openQuestion('D').body.picks.length, 1);
});

test("a change brief without today's page and picture goes back to the brief step before anything is drawn", async () => {
  const { go, ran, heard } = setup({ brief: [brief('change'), brief('change', { today: [{ screen: 'front', picture: 'a.png' }] }), brief('change', { today: TODAY })], draw: [{ status: 'done', result: 'ok', design: { direction: 'quiet', pictures: ['b.png'] } }] });
  await go();
  assert.deepEqual(ran.slice(0, 3), ['brief', 'brief', 'draw'], 'sent back once, then the screen is drawn as new: the run does not stop');
  assert.ok(heard.some(h => /saves each screen to change as it runs today\. Missing: front/.test(h)));
  assert.match(briefFaults({ brief: brief('change') })[0], /design\.today/);
  assert.deepEqual(briefFaults({ brief: brief('change') }, { page: true }), [], 'a page change in a build has no path');
  assert.deepEqual(briefFaults({ brief: brief('change', { today: TODAY }) }), []);
  assert.deepEqual(briefFaults({ brief: brief('change', { today: [{ screen: 'front', new: true }] }) }), []);
});

test('a brief with no path, as an older run wrote, still draws', async () => {
  const { go, ran } = setup({ brief: [brief(undefined)], draw: [{ status: 'done', result: 'ok', design: { direction: 'quiet', pictures: ['b.png'] } }] });
  await go();
  assert.equal(ran[1], 'draw');
  assert.ok(!ran.includes('audit'));
  assert.equal(currentDesign(RUNBOOK), true);
  assert.equal(currentDesign({ steps: RUNBOOK.steps.filter(s => s.id !== 'audit') }), false, 'a stored copy with no audit path is replaced');
});

test('a `Restores:` line that names a look keeps the ticket on the build job and merges it with no question', () => {
  const t = { id: 'R', job: 'build', title: 'The settings page lost its spacing', body: 'Owner: bring the owner the options for the page.\nRestores: the spacing of the approved settings page' };
  const opts = { tracker: { defaultJob: 'build', designJob: 'design' }, runbooks: { design: RUNBOOK } };
  const without = { ...t, body: t.body.split('\n')[0] };
  assert.equal(lookJobOf(without, opts), 'design');
  assert.equal(lookJobOf(t, opts), null);
  assert.equal(routable({ ...t, kind: 'work' }), false);
  assert.equal(needsLook({ ticket: () => null }, { ...t, roles: ['owner-review'] }), false);
  assert.equal(needsLook({ ticket: () => null }, { ...t, roles: ['owner-review'], body: `${t.body}\nOwner review: yes` }), true);
});

test('a `Restores:` line that names nothing does not count', () => {
  for (const body of ['Restores:', 'Restores: none', 'Restores: -', 'Restores: <the approved look or rule>', '> Restores: the old header']) assert.equal(restores({ body }), false, body);
  assert.equal(restores({ body: 'Restores: the old header' }), true);
});

test('the reviews judge only the drawings', () => {
  const read = f => readFileSync(join(TPL, 'index', f), 'utf8');
  assert.doesNotMatch(read('design-review.md'), /Open the real page/);
  assert.doesNotMatch(read('design-final.md'), /Open every real page/);
});

test("the helpers of a change copy today's saved page and invent no style", () => {
  const screens = ['front', 'list'].map(id => ({ id, name: id, what: 'the numbers' }));
  const out = { brief: brief('change', { screens, today: screens.map(s => ({ screen: s.id, page: `.report/design/today/${s.id}/index.html`, picture: 'a.png' })) }) };
  const { nodes } = planFan('design.draw', { outputs: out });
  assert.deepEqual(nodes.map(n => [n.id, n.after, n.bring]), screens.map(s => [`draw:${s.id}`, [], ['.report/design/today']]));
  assert.match(nodes[0].task, /copy it to \.report\/design\/front\/index\.html and change only what the ticket names/);
  assert.equal(planFan('design.draw', { outputs: { brief: brief('new', { screens }) } }).nodes[0].id, 'style');
  assert.match(readFileSync(join(TPL, 'index', 'design-draw.md'), 'utf8'), /Never redraw the page from memory/);
});

test('the review of a change faults a drawing that is not the real screen', () => {
  for (const f of ['design-review.md', 'design-final.md']) assert.match(readFileSync(join(TPL, 'index', f), 'utf8'), /a fault that today's saved page has too, in a part the brief does not change, is `minor`/);
  assert.match(readFileSync(join(TPL, 'index', 'design-review.md'), 'utf8'), /not visibly the real screen with the change on it is a blocking fault/);
});

test('one design audit by its title takes the design job; a code audit, a round and a labelled ticket keep theirs', () => {
  const opts = { tracker: { defaultJob: 'build', designSkill: 'taste' }, runbooks: { design: RUNBOOK } };
  const t = title => ({ id: 'A', job: 'build', title, body: '' });
  for (const title of ['Audit the design of the board', 'UI audit of the settings', 'Taste audit of the site']) {
    assert.equal(lookJobOf(t(title), opts), 'design', title);
    assert.equal(ticketRules({ designJob: 'design', designSkill: 'taste' }).jobOf([], t(title)), 'design', title);
  }
  assert.equal(designReview({ ticket: () => null }, t('Audit the design of the board')), 'yes');
  for (const x of [t('Audit the code of the engine'), t('Design audit round 3'), { ...t('Design audit of the site'), body: 'Audit shape: find faults.' }, { ...t('Design audit of the site'), labels: ['job:build'] }]) {
    assert.equal(lookJobOf(x, opts), null, x.title);
  }
  assert.equal(lookJobOf(t('Design audit of the site'), { ...opts, runs: [{ id: 'A#1' }] }), null, 'a run already going keeps its job');
});

test('the result reader keeps every new field of the brief and of a design finding', () => {
  const sent = { status: 'done', result: 'ok', design: { path: 'change', today: [{ screen: 'front', page: 'p.html', picture: 'a.png', new: false }] },
    findings: [{ key: 'header-cut', title: 'Cut', problem: 'Cut.', screen: 'Front', state: 'loaded', width: 390, right: 'Whole.', restores: 'the header' }] };
  const got = parseResult(`RESULT: ${JSON.stringify(sent)}`);
  assert.deepEqual([got.design, got.findings], [sent.design, sent.findings]);
});
