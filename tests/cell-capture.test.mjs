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
import { createHash } from 'node:crypto';
import { capture, findChrome, serve, shotsOf, sourceOf } from '../cell/receiver/capture.mjs';
import { drawNote, screensOf, partsLine } from '../src/design-fan.mjs';
import { sourcesFor } from '../src/design-area.mjs';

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
	const note = drawNote({ outputs: { brief: { result: 'r', design: { screens } } }, helpers: true });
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

test('an app that scrolls in a panel is pictured whole, and a panel of a fixed height leaves the window as it is', { skip }, async t => {
	const cwd = tmp(t), rows = '<p style="height:200px;margin:0">row</p>'.repeat(10);
	put(cwd, 'app', page(`<header style="height:50px"></header><main style="flex:1;overflow-y:auto">${rows}</main>`, 'body{padding:0;height:100vh;display:flex;flex-direction:column}'));
	put(cwd, 'fixed', page(`<main style="height:600px;overflow-y:auto">${rows}</main>`, 'body{padding:0}'));
	const got = await capture(spec(['app', 'fixed']), { cwd });
	assert.deepEqual(got.failed, []);
	const heights = Object.fromEntries(got.screens.map(s => [s.id, s.pictures.map(p => fs.readFileSync(path.join(cwd, p)).readUInt32BE(20))]));
	assert.deepEqual(heights, { app: [2050, 2050], fixed: [844, 900] });
});

const NOCHROME = { chrome: '/nonexistent/chrome' };
const flags = got => Object.fromEntries(got.screens.map(s => [s.id, s.reused]));

test('a second run opens no Chrome and returns the same pictures, marked reused', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	put(cwd, 'back', CLEAN);
	const first = await capture(spec(['front', 'back']), { cwd });
	assert.deepEqual([first.taken, first.reused, flags(first)], [4, 0, { front: false, back: false }]);
	const again = await capture(spec(['front', 'back']), { cwd, ...NOCHROME });
	assert.equal(again.ok, true, JSON.stringify(again.failed));
	assert.deepEqual([again.taken, again.reused, flags(again)], [0, 4, { front: true, back: true }]);
	assert.deepEqual(again.screens.map(s => [s.id, s.dir, s.pictures, s.faults]), first.screens.map(s => [s.id, s.dir, s.pictures, s.faults]));
	// A wider ask is not covered by the old pictures.
	const wider = await capture(spec(['front'], { widths: [390, 1500, 768] }), { cwd, ...NOCHROME });
	assert.equal(wider.ok, false);
});

test('only the screen whose page changed is taken again', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	put(cwd, 'back', CLEAN);
	await capture(spec(['front', 'back']), { cwd });
	put(cwd, 'front', CLEAN.replace('All is well.', 'All is new.'));
	const got = await capture(spec(['front', 'back']), { cwd });
	assert.deepEqual([flags(got), got.taken, got.reused], [{ front: false, back: true }, 2, 2]);
});

test('a changed shared style takes every screen again', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	put(cwd, 'back', CLEAN);
	await capture(spec(['front', 'back']), { cwd });
	fs.mkdirSync(path.join(cwd, 'design', 'shared'));
	fs.writeFileSync(path.join(cwd, 'design', 'shared', 'base.css'), 'body{color:red}');
	assert.deepEqual(flags(await capture(spec(['front', 'back']), { cwd })), { front: false, back: false });
});

test('a changed from screen takes the dependent screen again, and no other', { skip }, async t => {
	const cwd = tmp(t);
	for (const id of ['front', 'back', 'side']) put(cwd, id, CLEAN);
	const two = () => spec([], { screens: [{ id: 'front', states: ['full'], from: ['back'] }, { id: 'back', states: ['full'] }, { id: 'side', states: ['full'] }] });
	await capture(two(), { cwd });
	put(cwd, 'back', CLEAN.replace('All is well.', 'All is new.'));
	assert.deepEqual(flags(await capture(two(), { cwd })), { front: false, back: false, side: true });
});

test('an edited picture is not reused', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	const first = await capture(spec(['front']), { cwd });
	fs.appendFileSync(path.join(cwd, first.screens[0].pictures[0]), 'x');
	assert.equal(shotsOf(path.join(cwd, 'design'), { id: 'front' }).current, false);
	const got = await capture(spec(['front']), { cwd });
	assert.deepEqual([flags(got), got.taken], [{ front: false }, 2]);
});

test('shotsOf finds the newest folder of exactly this screen and says if it is current', t => {
	const root = tmp(t);
	assert.equal(shotsOf(root, { id: 'front' }), null);
	fs.mkdirSync(path.join(root, 'front'));
	fs.writeFileSync(path.join(root, 'front', 'index.html'), 'a');
	fs.mkdirSync(path.join(root, 'front-page'));
	fs.writeFileSync(path.join(root, 'front-page', 'index.html'), 'p');
	const plant = (id, source) => {
		const dir = path.join(root, 'shots', 'tmp');
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true });
		const facts = JSON.stringify({ id, source });
		fs.writeFileSync(path.join(dir, 'facts.json'), facts);
		const hash = createHash('sha256').update(`facts.json\0${facts.length}\0`).update(facts).digest('hex').slice(0, 12);
		fs.renameSync(dir, path.join(root, 'shots', `${id}-${hash}`));
		return `${id}-${hash}`;
	};
	const other = plant('front-page', 'x');
	assert.equal(shotsOf(root, { id: 'front' }), null);
	const source = sourceOf(root, { id: 'front' });
	assert.match(source, /^[0-9a-f]{16}$/);
	const name = plant('front', source);
	const got = shotsOf(root, { id: 'front' });
	assert.deepEqual(got, { dir: path.join(root, 'shots', name), name, source, current: true });
	fs.writeFileSync(path.join(root, 'front', 'index.html'), 'b');
	assert.equal(shotsOf(root, { id: 'front' }).current, false);
	assert.equal(shotsOf(root, { id: 'front-page' }).name, other);
	assert.notEqual(sourceOf(root, { id: 'front', from: ['front-page'] }), sourceOf(root, { id: 'front' }));
	fs.mkdirSync(path.join(root, 'shared'));
	const before = sourceOf(root, { id: 'front' });
	fs.writeFileSync(path.join(root, 'shared', 'a.css'), 'x');
	assert.notEqual(sourceOf(root, { id: 'front' }), before);
});

test('a from that is not a list of ids is a spec fault', async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	for (const from of ['back', ['../x'], ['shots'], [3]]) assert.equal((await capture(spec([], { screens: [{ id: 'front', states: ['full'], from }] }), { cwd })).ok, false);
});

test('a page edited while its pictures are taken leaves them old, so the next run takes them again', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', CLEAN);
	const run = capture(spec(['front']), { cwd });
	// The capture has read the page's source and now waits for its server: Chrome opens the edited page.
	put(cwd, 'front', CLEAN.replace('All is well.', 'All is new.'));
	assert.equal((await run).ok, true);
	assert.equal(shotsOf(path.join(cwd, 'design'), { id: 'front' }).current, false);
	assert.deepEqual(flags(await capture(spec(['front']), { cwd })), { front: false });
	assert.deepEqual(flags(await capture(spec(['front']), { cwd, ...NOCHROME })), { front: true });
});

test('a source holds what the page loads from outside its folders, and nothing it does not load', t => {
	const root = tmp(t), write = (rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
	const at = () => sourceOf(root, { id: 'front' });
	const moves = (rel, body, say) => { const was = at(); write(rel, body); assert.notEqual(at(), was, say ?? rel); };
	const stays = (rel, body, say) => { const was = at(); write(rel, body); assert.equal(at(), was, say ?? rel); };
	write('front/index.html', `<link rel="stylesheet" href="../kit/a.css?v=1"><script src='/kit/a%20b.js'></script><img alt="" src=../kit/pic.png><img srcset="../kit/x1.png 1x, ../kit/x2.png 2x">
<style>@import "../kit/in.css"; body{background:url(../kit/bg.png)}</style><a href="../back/index.html">Back</a><img src="../shots/front-0123456789ab/full-390.png"><img src="https://example.com/kit/far.png"><img src="../../out.png">`);
	write('kit/a.css', '@import url("deep/b.css");');
	write('kit/deep/b.css', '@import "../a.css"; .x{background:url("c.svg")}');
	for (const f of ['kit/a b.js', 'kit/pic.png', 'kit/x1.png', 'kit/x2.png', 'kit/in.css', 'kit/bg.png', 'kit/deep/c.svg', 'loose.css']) moves(f, '1');
	for (const f of ['kit/a b.js', 'kit/x2.png', 'kit/bg.png', 'kit/deep/c.svg', 'loose.css']) moves(f, '2', `${f} edited`);
	for (const f of ['back/index.html', 'shots/front-0123456789ab/full-390.png', 'kit/far.png', 'kit/unused.css', 'front/.DS_Store', '.DS_Store']) stays(f, 'x');
	// A loose page that shows other screens does not tie this screen to them.
	moves('board.html', '<iframe src="back/index.html"></iframe>');
	stays('back/index.html', 'y');
	fs.cpSync(root, path.join(root, '..', `${path.basename(root)}-copy`), { recursive: true });
	t.after(() => fs.rmSync(`${root}-copy`, { recursive: true, force: true }));
	assert.equal(sourceOf(`${root}-copy`, { id: 'front' }), at());
});

test('a source holds what a link leads to inside the root, and ends at a loop', t => {
	const cwd = tmp(t), root = path.join(cwd, 'design');
	put(cwd, 'front', CLEAN);
	fs.mkdirSync(path.join(root, 'kit'));
	fs.mkdirSync(path.join(root, 'shots'));
	for (const f of ['design/kit/a.css', 'design/kit/one.css', 'design/shots/s.css', 'out.css']) fs.writeFileSync(path.join(cwd, f), '1');
	const at = () => sourceOf(root, { id: 'front' });
	const none = at();
	fs.symlinkSync('../../out.css', path.join(root, 'front', 'out.css'));
	fs.symlinkSync('../shots', path.join(root, 'front', 'shots'));
	fs.symlinkSync('../front', path.join(root, 'front', 'loop'));
	assert.equal(at(), none, 'out of the root, into shots/ and a loop add nothing');
	fs.symlinkSync('../kit/one.css', path.join(root, 'front', 'one.css'));
	fs.symlinkSync('../kit', path.join(root, 'front', 'kit'));
	const linked = at();
	assert.notEqual(linked, none);
	fs.writeFileSync(path.join(root, 'kit', 'one.css'), '2');
	const edited = at();
	assert.notEqual(edited, linked);
	fs.writeFileSync(path.join(root, 'kit', 'a.css'), '2');
	assert.notEqual(at(), edited);
});

// A change that only removes or alters a part is shown as that part of the real screen, never as the whole page (AST-5070).
const BAR = tabs => page(`<nav style="height:48px">${tabs}</nav><main><p>A broken page below, not part of the change.</p><div style="height:900px"></div></main>`);
const size = file => { const png = fs.readFileSync(file); return [png.readUInt32BE(16), png.readUInt32BE(20)]; };

test('a screen with a part is pictured cut to it, with today beside it', { skip }, async t => {
	const cwd = tmp(t);
	put(cwd, 'front', BAR('Network'));
	put(cwd, 'today/front', BAR('Network Services'));
	const screens = screensOf({ brief: { design: { screens: [{ id: 'front', name: 'Front', what: 'the top bar', states: ['full'], part: 'nav', unchanged: 'the page below the bar.' }] } } });
	const ask = () => capture({ root: 'design', screens: sourcesFor(screens, {}), widths: [390, 1500] }, { cwd });
	const got = await ask();
	assert.deepEqual(got.failed, []);
	const pictures = got.screens[0].pictures;
	assert.deepEqual(pictures.map(p => path.basename(p)).sort(), ['full-1500.png', 'full-390.png', 'today-1500.png', 'today-390.png']);
	for (const p of pictures) assert.ok(size(path.join(cwd, p))[1] < 120, `${p} shows more than the bar: ${size(path.join(cwd, p))}`);
	assert.equal((await ask()).reused, 4);
	assert.match(partsLine({ brief: { design: { screens } } }), /only the part that changes.*Not changed: the page below the bar\.$/);
});

test('the step instructions ask for the cut picture of a change to a part', () => {
	const read = n => fs.readFileSync(new URL(`../template/index/design-${n}.md`, import.meta.url), 'utf8');
	for (const n of ['brief', 'draw', 'ask', 'review', 'final']) assert.match(read(n), /`part`/, `design-${n}.md`);
});
