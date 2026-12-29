// The design capture (cell/receiver/capture.mjs) in a real headless Chrome: planted faults are found, a clean screen has none,
// a folder's name follows its bytes, and the local server serves nothing outside its root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { capture, findChrome, serve } from '../cell/receiver/capture.mjs';
import { planFan } from '../src/design-fan.mjs';

const SCRIPT = fileURLToPath(new URL('../cell/receiver/capture.mjs', import.meta.url));
const skip = findChrome() ? false : 'no Chrome on this machine';
const tmp = t => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'of-capture-test-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const page = (body, style = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Screen</title>
<style>body{margin:0;padding:16px;font:16px sans-serif;background:#fff;color:#111}button{min-width:48px;min-height:48px}button:hover{background:#ddd}${style}</style></head><body>${body}</body></html>`;
const CLEAN = page('<main><h1>Home</h1><p>All is well.</p><button>Save</button></main>', '.dot{animation:spin 2s linear infinite}@keyframes spin{to{transform:rotate(1turn)}}');
const BAD = page(`<main><h1>Home</h1>
<button class="bare"></button>
<div class="table">A wide table</div>
<p class="faint">Hard to read</p>
<p class="clip">This sentence is far too long for the small box that holds it</p>
<button class="flat">No ring</button>
<script>console.error('planted error'); fetch('https://example.com/x').catch(() => {});</script></main>`,
'.table{width:400px}.faint{color:#bbb}.clip{width:90px;overflow:hidden;white-space:nowrap}.flat:focus{outline:none}');
const put = (cwd, id, html) => { fs.mkdirSync(path.join(cwd, 'design', id), { recursive: true }); fs.writeFileSync(path.join(cwd, 'design', id, 'index.html'), html); };
const spec = (ids, more = {}) => ({ root: 'design', screens: ids.map(id => ({ id, states: ['full'] })), widths: [390, 1500], ...more });
const shot = got => Object.fromEntries(got.screens.map(s => [s.id, path.basename(s.dir)]));

test('planted faults are found, a clean screen has none, and a folder is named by its bytes', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	put(cwd, 'front-page', BAD);
	const first = await capture(spec(['front', 'front-page']), { cwd });
	assert.deepEqual(first.failed, []);
	assert.equal(first.ok, true);
	const [clean, bad] = first.screens;
	assert.deepEqual(clean.faults, []);
	assert.deepEqual(clean.pictures.map(p => path.basename(p)), ['full-390.png', 'full-1500.png']);
	for (const planted of [/button has no name \(button\.bare\)/, /full at 390: page scrolls sideways by 2[67] px \(div\.table\)/, /contrast [\d.]+ is under 4\.5 \(p\.faint\)/,
		/no visible focus \(button\.flat\)/, /console error: planted error/, /text is cut \(p\.clip\)/, /external request blocked https:\/\/example\.com\/x/])
		assert.ok(bad.faults.some(f => planted.test(f)), `${planted} in ${bad.faults.join('\n')}`);
	assert.ok(!bad.faults.some(f => /sideways/.test(f) && /1500/.test(f)));
	assert.ok(!bad.faults.some(f => /no visible focus \(button\.bare\)/.test(f)));

	const facts = JSON.parse(fs.readFileSync(path.join(cwd, clean.dir, 'facts.json'), 'utf8'));
	const { widths, interaction } = facts.states.full;
	assert.equal(widths['390'].title, 'Screen');
	assert.equal(widths['390'].controls.items[0].name, 'Save');
	assert.ok(widths['390'].targetsUnder44 && !widths['1500'].targetsUnder44);
	assert.equal(interaction.width, 390);
	assert.deepEqual(interaction.focus.items.map(x => [x.name, x.visibleChange]), [['Save', true]]);
	assert.deepEqual(interaction.hover.items.map(x => x.styleChanges), [true]);
	assert.doesNotMatch(fs.readFileSync(path.join(cwd, bad.dir, 'facts.json'), 'utf8'), /127\.0\.0\.1|of-capture-/);
	assert.equal(fs.readFileSync(path.join(cwd, clean.pictures[0])).subarray(1, 4).toString(), 'PNG');

	const again = await capture(spec(['front', 'front-page']), { cwd });
	assert.deepEqual(shot(again), shot(first));

	put(cwd, 'front', CLEAN.replace('All is well.', 'All is new.'));
	const changed = await capture(spec(['front']), { cwd });
	assert.notEqual(shot(changed).front, shot(first).front);
	assert.deepEqual(fs.readdirSync(path.join(cwd, 'design', 'shots')).sort(), [shot(changed).front, shot(first)['front-page']].sort());
});

test('the command of a drawing prompt, run through sh with OF_CAPTURE, gives the pictures', { skip }, async t => {
	const cwd = tmp(t);
	const screens = ['front', 'back'].map(id => ({ id, name: id, what: id, states: ['full', 'no data'] }));
	for (const s of screens) {
		fs.mkdirSync(path.join(cwd, '.report', 'design', s.id), { recursive: true });
		fs.writeFileSync(path.join(cwd, '.report', 'design', s.id, 'index.html'), CLEAN);
	}
	const { note } = planFan('design.draw', { outputs: { brief: { result: 'r', design: { screens } } } });
	const command = note.split('\n').find(l => l.startsWith('echo '));
	const stdout = await new Promise((ok, no) => execFile('sh', ['-c', command], { cwd, env: { ...process.env, OF_CAPTURE: SCRIPT } }, (e, out) => (e ? no(new Error(`${e.message} ${out}`)) : ok(out))));
	const got = JSON.parse(stdout);
	assert.deepEqual(got.screens.map(s => [s.id, s.pictures.length]), [['front', 4], ['back', 4]]);
	for (const p of got.screens.flatMap(s => s.pictures)) assert.ok(fs.existsSync(path.join(cwd, p)), p);
});

test('a missing page fails its screen and the exit code, and the other screen is written', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	const { code, out } = await new Promise(resolve => {
		const child = execFile(process.execPath, [SCRIPT], { cwd }, (e, stdout) => resolve({ code: e?.code ?? 0, out: stdout }));
		child.stdin.end(JSON.stringify(spec(['front', 'gone'], { widths: [768] })));
	});
	const got = JSON.parse(out);
	assert.equal(code, 1);
	assert.equal(got.ok, false);
	assert.deepEqual(got.screens.map(s => s.id), ['front']);
	assert.ok(fs.existsSync(path.join(cwd, got.screens[0].pictures[0])));
	assert.deepEqual(got.failed, [{ id: 'gone', state: 'full', width: 768, why: 'no page at design/gone/index.html' }]);
});

test('no Chrome and a bad spec say why in failed', async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	const none = await capture(spec(['front']), { cwd, env: { PATH: '', HOME: cwd }, chrome: path.join(cwd, 'no-chrome') });
	assert.equal(none.ok, false);
	assert.match(none.failed[0].why, /Chrome/);
	for (const bad of [spec(['../x']), spec(['shots']), spec(['front'], { root: '../design' }), spec(['front'], { widths: [] })]) assert.equal((await capture(bad, { cwd })).ok, false);
});

test('the server serves only files really under its root', async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	fs.writeFileSync(path.join(cwd, 'secret.txt'), 'secret');
	fs.symlinkSync(path.join(cwd, 'secret.txt'), path.join(cwd, 'design', 'front', 'out.txt'));
	const server = await serve(path.join(cwd, 'design'));
	t.after(() => server.close());
	// http.get keeps the path as written; fetch would tidy the dots away.
	const status = p => new Promise((ok, no) => { http.get({ host: '127.0.0.1', port: new URL(server.origin).port, path: p, agent: false }, res => { res.resume(); ok(res.statusCode); }).on('error', no); });
	assert.equal(await status('/front/index.html?state=full'), 200);
	for (const p of ['/../secret.txt', '/front/../../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/front/out.txt', '/front', '/%00']) assert.equal(await status(p), 404, p);
});

test('a state may have a space, and the page is opened with it', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', page(`<h1>front</h1><p id="s"></p><script>s.textContent = new URLSearchParams(location.search).get('state');</script>`));
	const got = await capture(spec(['front'], { screens: [{ id: 'front', states: ['no data'] }], widths: [390] }), { cwd });
	assert.equal(got.ok, true, JSON.stringify(got.failed));
	const facts = JSON.parse(fs.readFileSync(path.join(cwd, got.screens[0].dir, 'facts.json'), 'utf8'));
	assert.match(facts.states['no data'].widths['390'].text.value, /no data/);
	assert.ok(Array.isArray(facts.faults));
});
