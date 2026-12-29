// The checks of a design review as helper plans (src/design-lanes.mjs), run through the fan with a stand-in start.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFan, fanFault } from '../cell/receiver/fan.mjs';
import { KINDS, LANES, SKEPTIC, earlyNodes, finalPlan, judgeNode, lanesFor, reviewPlan, screenNodes, sharedBrief } from '../src/design-lanes.mjs';

const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-lanes-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const screen = (id, more = {}) => ({ id, name: `Screen ${id}`, what: `shows ${id}`, states: ['full', 'empty'], kind: 'tool', ...more });
const brief = { result: 'agreed', design: { look: 'calm' } };
const draw = id => ({ id: `draw:${id}`, prompt: `draw ${id}` });
const drawPlan = screens => ({ scope: 'run', at: 32, shared: sharedBrief(brief.design), nodes: [...screens.map(s => draw(s.id)), ...earlyNodes(screens)] });
const review = screens => ({ scope: 'run', ...reviewPlan({ screens, brief: brief.design }) });

// Captures answer with a folder named by `folders[screen]`; `does(node)` may give another answer.
function run(t, fan, { folders = {}, store, does = () => null } = {}) {
	const calls = [];
	const start = async (node, prompt) => {
		calls.push({ id: node.id, prompt });
		const other = await does(node, prompt);
		if (other) return other;
		if (node.capture) return { ok: true, text: JSON.stringify({ screens: [{ id: node.capture.screens[0].id, dir: `shots/${node.capture.screens[0].id}-${folders[node.capture.screens[0].id] ?? 'a'}` }] }) };
		return { ok: true, text: node.id.startsWith('lane:') ? `faults: 0 of ${node.id}` : 'ok' };
	};
	assert.equal(fanFault(fan), null);
	const f = createFan({ fan, store, cwd: tmp(t), start });
	return { f, calls, ids: () => calls.map(c => c.id), lanes: () => calls.map(c => c.id).filter(id => id.startsWith('lane:')).sort() };
}

test('each kind has its checks; an unknown kind is a page', () => {
	const all = ['taste', 'data-truth', 'states', 'interaction', 'motion', 'system-drift', 'words-brand'];
	const work = [...all, 'access-performance', 'flow', 'responsive', 'outcome'];
	const page = [...all, 'landing-story', 'access-performance', 'responsive', 'outcome'];
	assert.deepEqual(Object.fromEntries(KINDS.map(kind => [kind, lanesFor({ kind })])), {
		page, status: work, tool: work, flow: work, world: [...all, 'landing-story', 'canvas-3d', 'access-performance', 'responsive', 'outcome'],
	});
	assert.deepEqual([lanesFor({}), lanesFor({ kind: 'x' })], [page, page]);
	assert.ok(LANES.length <= 14 && LANES.every(l => l.check.length >= 2 && l.check.length <= 6 && l.title));
	assert.ok(SKEPTIC.split('\n').length >= 5 && SKEPTIC.split('\n').length <= 8);
});

test('the plans are fans that can run', () => {
	const screens = [screen('home', { states: [] }), screen('more', { states: ['No data (yet)!', 'no data yet', 'x'.repeat(60), ...Array.from({ length: 20 }, (_, i) => `s${i}`)] })];
	for (const fan of [reviewPlan({ screens, brief }), finalPlan({ screens }), drawPlan(screens)]) assert.equal(fanFault(fan), null);
	const [home, more] = finalPlan({ screens }).nodes;
	assert.deepEqual([home.capture.screens[0].states, home.capture.widths], [['full'], [390, 768, 1500]]);
	assert.deepEqual([more.capture.screens[0].states.length, more.capture.screens[0].states.slice(0, 2)], [12, ['No data yet', 'x'.repeat(40)]]);
	const nodes = screenNodes(screen('home'), { brief });
	assert.ok(!('optional' in nodes[0]) && !('optional' in nodes[1]));
	assert.deepEqual([nodes[1].model, nodes[1].minutes, nodes[1].after], ['sonnet', 6, ['capture:home']]);
	const many = Array.from({ length: 40 }, (_, i) => screen(`s${i}`, { kind: 'world' }));
	assert.equal(fanFault(drawPlan(many)), null);
	assert.equal(reviewPlan({ screens, brief }).mainAfter.join(), 'judge,capture:home,capture:more');
});

test('the draw step and the review ask the same checks in the same words: the same pictures are not checked twice', async t => {
	const store = tmp(t), screens = [screen('home'), screen('more', { kind: 'page' })];
	const early = run(t, drawPlan(screens), { store });
	assert.equal((await early.f.before()).ok, true);
	await early.f.after('main');
	assert.equal(early.lanes().length, 22);
	const same = run(t, review(screens), { store });
	assert.equal((await same.f.before()).ok, true);
	assert.deepEqual(same.ids().sort(), ['capture:home', 'capture:more', 'judge']);
	const changed = run(t, review(screens), { store, folders: { more: 'b' } });
	await changed.f.before();
	assert.deepEqual(changed.lanes(), lanesFor(screens[1]).map(c => `lane:more:${c}`).sort());
	assert.ok(changed.ids().includes('judge'), 'a changed picture is judged again');
});

test('the checks of a drawn screen all start together while another screen still draws', async t => {
	const screens = [screen('a'), screen('b')], want = lanesFor(screens[0]).length;
	let here = 0, open, drawn;
	const all = new Promise(r => { open = r; }), b = new Promise(r => { drawn = r; });
	let bDone = false;
	const r = run(t, drawPlan(screens), { does: async node => {
		if (node.id === 'draw:b') { await b; bDone = true; }
		if (node.id.startsWith('lane:a:')) { if (++here === want) { assert.equal(bDone, false); open(); drawn(); } await all; }
		return null;
	} });
	await r.f.before();
	await r.f.after('x');
	assert.equal(here, want);
});

test('a check that says it did not run blocks main, and a failed one is named', async t => {
	for (const answer of [{ ok: true, text: 'Not run: no pictures\nmore' }, { ok: false, reason: 'broke' }]) {
		const r = run(t, review([screen('home')]), { does: node => (node.id === 'lane:home:states' ? answer : null) });
		const got = await r.f.before();
		assert.equal(got.ok, false);
		assert.match(got.reason, answer.ok ? /lane:home:states \(Not run: no pictures\)/ : /lane:home:states \(broke\)/);
		assert.ok(!r.ids().includes('judge'));
		assert.equal(r.calls.filter(c => c.id === 'lane:home:states').length, 2);
	}
});

test('an early check that failed blocks nothing and runs again in the review; a failed early capture starts none', async t => {
	const store = tmp(t), screens = [screen('home')];
	const early = run(t, drawPlan(screens), { store, does: node => (node.id === 'lane:home:taste' ? { ok: false, reason: 'no' } : null) });
	assert.equal((await early.f.before()).ok, true);
	assert.deepEqual(await early.f.after('x'), { ok: true });
	const later = run(t, review(screens), { store });
	assert.equal((await later.f.before()).ok, true);
	assert.deepEqual(later.lanes(), ['lane:home:taste']);
	const blind = run(t, drawPlan(screens), { does: node => (node.capture ? { ok: false, reason: 'no Chrome' } : null) });
	await blind.f.before();
	assert.deepEqual(await blind.f.after('x'), { ok: true });
	assert.deepEqual(blind.lanes(), []);
});

test('the judge gets the answer of every check of every screen', async t => {
	const screens = [screen('a'), screen('b', { kind: 'world' })];
	const r = run(t, review(screens));
	assert.equal((await r.f.before()).ok, true);
	const said = r.calls.find(c => c.id === 'judge').prompt;
	for (const s of screens) for (const check of lanesFor(s)) assert.ok(said.includes(`--- lane:${s.id}:${check}\nfaults: 0 of lane:${s.id}:${check}`), check);
	assert.ok(said.includes('shots/a-a') && said.includes('shots/b-a'));
	assert.equal(judgeNode(screens).model, 'opus');
});
