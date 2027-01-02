// Every picture and measured fact of the drawn screens (docs/design/parallel-design-runs.md), taken by one script, so no agent
// writes its own. `node capture.mjs` in the checkout with the spec as JSON on stdin. Node built-ins only: the cell image copies this folder alone.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HEIGHT = 900, PHONE = 390, PHONE_HEIGHT = 844;
const CUT_HEIGHT = 12_000;
const LIST_MAX = 40, FAULTS_MAX = 30, TEXT_MAX = 6000, TABS_MAX = 60, HOVER_MAX = 20;
const PAGES_AT_ONCE = 4;
const RUN_MS = 300_000, PAGE_MS = 30_000, START_MS = 30_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.bunny.net'];
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8' };
// What the request filter below cannot see (frames, sockets, workers) is shut here.
const CSP = `default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; img-src 'self' data: blob: https:; font-src 'self' data: https:; style-src 'self' 'unsafe-inline' data: ${FONT_HOSTS.map(h => `https://${h}`).join(' ')}; connect-src 'self' data: blob:; frame-src 'self' data: blob:; worker-src 'none'; object-src 'none'; form-action 'self'`;

const inside = (root, real) => real.startsWith(root + path.sep);
const sorted = list => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const cut = list => ({ count: list.length, items: list.slice(0, LIST_MAX) });
const line = s => String(s ?? '').split('\n')[0].slice(0, 200);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A local server for the files really under `root` (a real path), and nothing else.
export async function serve(root) {
	const server = http.createServer((req, res) => {
		const end = (status, headers = {}, body) => { res.writeHead(status, headers); res.end(body); };
		if (req.method !== 'GET' && req.method !== 'HEAD') return end(405);
		let name = null, file = null;
		try {
			name = decodeURIComponent(req.url.split(/[?#]/)[0]);
			const real = fs.realpathSync(path.join(root, name));
			if (inside(root, real) && fs.statSync(real).isFile()) file = real;
		} catch { /* no such file, or a broken address */ }
		if (!file) return end(name === '/favicon.ico' ? 204 : 404);
		let body;
		try { body = fs.readFileSync(file); } catch { return end(404); }
		end(200, { 'content-type': TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream', 'content-security-policy': CSP, 'cache-control': 'no-store' }, req.method === 'HEAD' ? undefined : body);
	});
	await new Promise((ok, no) => { server.once('error', no); server.listen(0, '127.0.0.1', ok); });
	return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }) };
}

export function findChrome(env = process.env) {
	if (env.CHROME) return env.CHROME;
	const app = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
	const mac = [path.join(env.HOME ?? os.homedir(), 'Applications', app), path.join('/Applications', app)].find(p => fs.existsSync(p));
	if (mac) return mac;
	for (const dir of String(env.PATH ?? '').split(path.delimiter)) for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chrome'])
		if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
	return null;
}

// One headless Chrome and the one connection to it; close() also removes its profile, as do the signals that end this process.
async function openChrome(chrome) {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'of-capture-'));
	const child = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
		'--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none', '--disable-lcd-antialiasing', '--disable-partial-raster', '--block-new-web-contents', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--dns-prefetch-disable',
		'--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
	const gone = () => {
		child.kill('SIGKILL');
		try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left for the temp clean-up */ }
	};
	const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
	const onSignal = signal => { gone(); off(); process.kill(process.pid, signal); };
	const off = () => { for (const s of signals) process.removeListener(s, onSignal); process.removeListener('exit', gone); };
	for (const s of signals) process.on(s, onSignal);
	process.on('exit', gone);
	let ws = null;
	const close = async () => {
		try { ws?.close(); } catch { /* closed */ }
		child.kill('SIGKILL');
		if (child.pid && child.exitCode === null && !child.signalCode) await new Promise(r => child.once('exit', r));
		// A helper of Chrome can hold the error pipe after the browser ended.
		child.stderr?.destroy();
		gone();
		off();
	};
	try {
		const url = await new Promise((ok, no) => {
			let seen = '';
			const t = setTimeout(() => no(new Error('Chrome did not start')), START_MS);
			child.once('error', e => { clearTimeout(t); no(e); });
			child.once('exit', () => { clearTimeout(t); no(new Error('Chrome ended at once')); });
			child.stderr.on('data', d => { if (seen === null) return; seen += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen); if (m) { clearTimeout(t); seen = null; ok(m[1]); } });
		});
		ws = new WebSocket(url);
		await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('Chrome did not answer')); });
		const waiting = new Map(), sessions = new Map();
		let next = 0, ended = false;
		ws.onmessage = ev => {
			const m = JSON.parse(String(ev.data));
			if (m.id === undefined) return void sessions.get(m.sessionId)?.(m.method, m.params);
			const w = waiting.get(m.id);
			waiting.delete(m.id);
			if (w) m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result);
		};
		ws.onerror = () => {};
		ws.onclose = () => { ended = true; for (const w of waiting.values()) w.no(new Error('Chrome ended')); waiting.clear(); };
		const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
			if (ended) return no(new Error('Chrome ended'));
			const id = ++next;
			const t = setTimeout(() => { waiting.delete(id); no(new Error(`${method} timed out`)); }, PAGE_MS);
			waiting.set(id, { method, ok: v => { clearTimeout(t); ok(v); }, no: e => { clearTimeout(t); no(e); } });
			ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
		return { send, sessions, close };
	} catch (e) {
		await close();
		throw e;
	}
}

// ---- What runs in the page. Each function is sent as its own source, so it may use nothing from this file.

// Before the page's own scripts: what it was refused, and every animation that starts.
function watch() {
	window.__blocked = [];
	window.__animations = [];
	document.addEventListener('securitypolicyviolation', e => window.__blocked.push([e.blockedURI, e.effectiveDirective]));
	document.addEventListener('animationstart', e => window.__animations.push(...(e.target.getAnimations?.() ?? [])), true);
}

async function settle() {
	for (const img of document.images) img.loading = 'eager';
	await Promise.all([...document.images].map(i => i.decode().catch(() => {})));
	await document.fonts.ready;
	await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// Animations to their end (an endless one to its start), and no caret.
async function still() {
	const style = document.createElement('style');
	style.textContent = '*,*::before,*::after{transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}';
	document.head.append(style);
	for (const a of document.getAnimations()) {
		try {
			if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
			else { a.pause(); a.currentTime = 0; }
		} catch { /* an animation that cannot be moved */ }
	}
	await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// Short selectors, accessible names and visibility, shared by the functions below as window.__cap.
function tools() {
	const q = s => document.querySelectorAll(s).length;
	const selector = el => {
		const own = e => e.localName + [...e.classList].slice(0, 2).map(c => `.${CSS.escape(c)}`).join('');
		if (el.id && q(`#${CSS.escape(el.id)}`) === 1) return `${el.localName}#${CSS.escape(el.id)}`;
		let sel = own(el);
		for (let e = el; q(sel) !== 1 && e.parentElement;) {
			const same = [...e.parentElement.children].filter(c => c.localName === e.localName);
			if (same.length > 1) sel = sel.replace(own(e), `${own(e)}:nth-of-type(${same.indexOf(e) + 1})`);
			if (q(sel) === 1) break;
			e = e.parentElement;
			sel = `${own(e)} > ${sel}`;
		}
		return sel.slice(0, 160);
	};
	const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
	const textOf = node => {
		if (node.nodeType === 3) return node.data;
		if (node.nodeType !== 1 || node.getAttribute('aria-hidden') === 'true' || ['script', 'style', 'select', 'textarea'].includes(node.localName) || getComputedStyle(node).display === 'none') return '';
		if (node.hasAttribute('aria-label')) return ` ${node.getAttribute('aria-label')} `;
		if (node.localName === 'img') return ` ${node.alt} `;
		if (node.localName === 'svg') return ` ${node.querySelector('title')?.textContent ?? ''} `;
		return [...node.childNodes].map(textOf).join('');
	};
	const name = el => {
		const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => document.getElementById(id)).filter(Boolean).map(textOf).join(' ');
		const input = el.localName === 'input', type = input ? el.type : '';
		return clean(by) || clean(el.getAttribute('aria-label'))
			|| clean([...(el.labels ?? [])].map(textOf).join(' '))
			|| (['button', 'submit', 'reset'].includes(type) ? clean(el.value) || (type === 'button' ? '' : type) : '')
			|| (type === 'image' ? clean(el.alt) : '')
			|| (['input', 'select', 'textarea'].includes(el.localName) ? '' : clean(textOf(el)))
			|| clean(el.getAttribute('title')) || clean(el.getAttribute('placeholder'));
	};
	const shown = el => {
		if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
		const r = el.getBoundingClientRect();
		return r.width > 1 && r.height > 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
	};
	const CONTROLS = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[onclick],[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=combobox],[role=textbox],[role=slider],[role=option]';
	const controls = () => [...document.querySelectorAll(CONTROLS)].filter(e => shown(e) && !(e.getAttribute('tabindex') === '-1' && !e.matches('a[href],button,input,select,textarea,summary,[role]')));
	// What a focus or hover style can change: the element, its ::before and ::after, and its parent.
	const look = el => [[el], [el, '::before'], [el, '::after'], [el.parentElement]].map(([e, pseudo]) => {
		if (!e) return '';
		const s = getComputedStyle(e, pseudo);
		return [s.outlineStyle === 'none' || s.outlineWidth === '0px' ? '' : `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`, s.boxShadow, s.borderColor, s.borderWidth, s.backgroundColor, s.backgroundImage, s.color, s.textDecoration, s.transform, s.opacity, s.filter, s.content, s.width, s.height].join('|');
	}).join('~');
	window.__cap = { selector, name, shown, controls, look, clean };
}

function measure(width, listMax, textMax) {
	const { selector, name, shown, controls, clean } = window.__cap;
	const doc = document.documentElement;
	const all = [...document.body.querySelectorAll('*')].filter(e => !['script', 'style', 'noscript', 'template'].includes(e.localName));
	const seen = all.filter(shown);
	const list = items => ({ count: items.length, items: items.slice(0, listMax) });
	const counted = values => {
		const n = new Map();
		for (const v of values) n.set(v, (n.get(v) ?? 0) + 1);
		return list([...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([value, count]) => ({ value, count })));
	};
	const rectOf = r => [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)];
	const ownText = e => [...e.childNodes].filter(n => n.nodeType === 3 && n.data.trim());
	const texts = seen.filter(e => ownText(e).length && !e.closest('svg,select'));
	const said = e => clean(ownText(e).map(n => n.data).join(' ')).slice(0, 60);

	const found = controls();
	const rows = found.map(e => {
		const tag = e.localName, type = tag === 'input' ? e.type : '';
		const role = e.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' || ['button', 'submit', 'reset', 'image'].includes(type) ? 'button' : ['checkbox', 'radio'].includes(type) ? type : type === 'range' ? 'slider' : tag === 'select' ? 'combobox' : tag === 'textarea' || tag === 'input' ? 'textbox' : tag);
		const disabled = e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true';
		return { role, name: name(e), selector: selector(e), rect: rectOf(e.getBoundingClientRect()), disabled, tabReachable: e.tabIndex >= 0 && !e.matches(':disabled') && !e.closest('[inert]') };
	});
	const small = min => found.map((e, i) => {
		const rects = [e, ...(e.labels ?? [])].map(x => x.getBoundingClientRect());
		if (rects.some(r => r.width >= min && r.height >= min)) return null;
		// A link inside a sentence is as tall as its line.
		const inline = e.localName === 'a' && getComputedStyle(e).display === 'inline' && ownText(e.parentElement).length > 0;
		return { selector: rows[i].selector, size: `${rows[i].rect[2]}x${rows[i].rect[3]}`, inline };
	}).filter(Boolean);

	const over = Math.max(0, doc.scrollWidth - width);
	const clips = e => { for (let p = e.parentElement; p && p !== document.body && p !== doc; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return true; return false; };
	let wide = [];
	if (over) {
		const past = e => { const r = e.getBoundingClientRect(); return r.right + scrollX > width + 1; };
		wide = seen.filter(e => past(e) && !(e.parentElement !== document.body && past(e.parentElement)) && !clips(e));
		if (!wide.length) wide = seen.filter(e => e.scrollWidth > e.clientWidth + 1 && e.clientWidth && !clips(e) && ![...e.children].some(c => c.scrollWidth > c.clientWidth + 1));
	}

	const cutText = seen.filter(e => {
		if (!e.textContent.trim() || e === document.body) return false;
		const s = getComputedStyle(e), hides = v => v === 'hidden' || v === 'clip';
		return (hides(s.overflowX) && e.scrollWidth > e.clientWidth + 1) || (hides(s.overflowY) && e.scrollHeight > e.clientHeight + 1);
	}).map(e => ({ selector: selector(e), text: clean(e.textContent).slice(0, 60) }));

	// Contrast over the solid backgrounds of the ancestors; a picture or a gradient behind the text makes it unknown.
	const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
	const rgba = css => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
	const mix = (top, under, a) => [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a));
	const lum = c => { const [r, g, b] = [0, 1, 2].map(i => { const v = c[i] / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
	const hex = c => `#${c.slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
	const low = [], unknown = [], tiny = [];
	for (const e of texts) {
		const s = getComputedStyle(e), size = parseFloat(s.fontSize);
		if (size < 12) tiny.push({ selector: selector(e), size, text: said(e) });
		if (e.closest(':disabled,[aria-disabled=true]')) continue;
		const layers = [];
		let picture = s.webkitBackgroundClip === 'text', opacity = 1, solid = false;
		for (let p = e; p; p = p.parentElement) {
			const ps = getComputedStyle(p);
			opacity *= Number(ps.opacity);
			if (solid) continue;
			if (ps.backgroundImage !== 'none') picture = true;
			const c = rgba(ps.backgroundColor);
			if (c[3] > 0) layers.push(c);
			solid = c[3] === 1 || picture;
		}
		if (picture) { unknown.push({ selector: selector(e), text: said(e) }); continue; }
		const bg = layers.reverse().reduce((under, c) => mix(c, under, c[3]), [255, 255, 255]);
		const ink = rgba(s.color), fg = mix(ink, bg, ink[3] * opacity);
		const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
		const ratio = (a + 0.05) / (b + 0.05), need = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
		if (ratio < need) low.push({ selector: selector(e), text: said(e), ratio: Math.floor(ratio * 100) / 100, need, color: hex(fg), background: hex(bg) });
	}

	const boxes = texts.slice(0, 1500).map(e => ({ e, rects: ownText(e).flatMap(n => { const r = document.createRange(); r.selectNodeContents(n); return [...r.getClientRects()].filter(x => x.width > 1 && x.height > 1); }) }));
	const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.3 * Math.min(a.height, b.height);
	const overlaps = [];
	for (let i = 0; i < boxes.length && overlaps.length < 200; i++) for (let j = i + 1; j < boxes.length; j++) {
		const a = boxes[i], b = boxes[j];
		if (!a.e.contains(b.e) && !b.e.contains(a.e) && a.rects.some(x => b.rects.some(y => hit(x, y)))) overlaps.push({ first: selector(a.e), second: selector(b.e) });
	}

	const styles = seen.map(e => getComputedStyle(e));
	const sides = ['Top', 'Right', 'Bottom', 'Left'];
	const ids = new Map();
	for (const e of document.querySelectorAll('[id]')) ids.set(e.id, (ids.get(e.id) ?? 0) + 1);
	const sheetText = sheet => { try { return [...sheet.cssRules].map(r => (r.styleSheet ? sheetText(r.styleSheet) : r.cssText)).join('\n'); } catch { return ''; } };
	const css = [...document.styleSheets, ...document.adoptedStyleSheets].map(sheetText).concat([...document.querySelectorAll('[style]')].map(e => e.getAttribute('style'))).join('\n');
	const landmarkOf = { header: 'banner', nav: 'navigation', main: 'main', aside: 'complementary', footer: 'contentinfo', section: 'region', form: 'form' };
	const landmarks = seen.map(e => {
		const given = e.getAttribute('role');
		const role = Object.values(landmarkOf).concat('search').includes(given) ? given : given ? null : landmarkOf[e.localName];
		if (!role) return null;
		const label = clean(e.getAttribute('aria-label') || document.getElementById(e.getAttribute('aria-labelledby') ?? '')?.textContent);
		if ((role === 'region' || role === 'form') && !label) return null;
		if ((role === 'banner' || role === 'contentinfo') && !given && e.closest('article,aside,main,nav,section')) return null;
		return { role, name: label, selector: selector(e) };
	}).filter(Boolean);
	const visible = document.body.innerText;

	return {
		title: document.title,
		lang: doc.lang,
		viewportMeta: !!document.querySelector('meta[name=viewport]'),
		text: { length: visible.length, value: visible.slice(0, textMax) },
		headings: list(seen.filter(e => e.matches('h1,h2,h3,h4,h5,h6,[role=heading]')).map(e => ({ level: Number(e.getAttribute('aria-level') || e.localName.slice(1)) || 2, text: clean(e.textContent) }))),
		landmarks: list(landmarks),
		controls: list(rows),
		unnamedControls: list(rows.filter(r => !r.name).map(r => ({ role: r.role, selector: r.selector }))),
		imagesWithoutAlt: list(seen.filter(e => (e.matches('img:not([alt]),input[type=image]:not([alt])') && !['presentation', 'none'].includes(e.getAttribute('role')) && e.getAttribute('aria-hidden') !== 'true') || (e.getAttribute('role') === 'img' && !name(e))).map(e => ({ selector: selector(e) }))),
		duplicateIds: list([...ids].filter(([, n]) => n > 1).map(([id, count]) => ({ id, count }))),
		overflow: { by: over, elements: list(wide.map(selector)) },
		cutText: list(cutText),
		smallText: list(tiny),
		lowContrast: list(low),
		unknownContrast: list(unknown),
		smallTargets: list(small(24)),
		...(width === 390 && { targetsUnder44: list(small(44)) }),
		overlappingText: list(overlaps),
		fonts: counted(texts.map(e => getComputedStyle(e).fontFamily.split(',')[0].replace(/["']/g, '').trim())),
		fontSizes: counted(texts.map(e => getComputedStyle(e).fontSize)),
		colors: counted(styles.flatMap(s => [s.color, s.backgroundColor, ...sides.filter(d => s[`border${d}Width`] !== '0px').map(d => s[`border${d}Color`])]).filter(c => c !== 'rgba(0, 0, 0, 0)')),
		radii: counted(styles.map(s => s.borderRadius).filter(r => r !== '0px')),
		spacing: counted(styles.flatMap(s => [...sides.flatMap(d => [s[`margin${d}`], s[`padding${d}`]]), s.rowGap, s.columnGap]).filter(v => v !== '0px' && v !== 'normal' && v !== 'auto')),
		customProperties: counted([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(m => m[1])),
	};
}

// Takes the unfocused look of every control, before the first Tab.
function beforeTabs() {
	document.activeElement?.blur?.();
	scrollTo(0, 0);
	const { controls, look } = window.__cap;
	window.__cap.plain = new Map(controls().map(e => [e, look(e)]));
	window.__cap.passed = new Set();
}

function focused() {
	const { selector, name, shown, look, plain, passed } = window.__cap;
	const el = document.activeElement;
	if (!el || el === document.body || el === document.documentElement || passed.has(el)) return null;
	passed.add(el);
	const now = look(el);
	let was = plain.get(el);
	if (was === undefined) { el.blur(); was = look(el); el.focus({ focusVisible: true }); }
	return { selector: selector(el), name: name(el), visibleChange: shown(el) && now !== was };
}

function hoverAt(index) {
	const { selector, controls, look } = window.__cap;
	const el = controls().filter(e => !e.matches(':disabled'))[index];
	if (!el) return null;
	el.scrollIntoView({ block: 'center', inline: 'center' });
	const r = el.getBoundingClientRect();
	window.__cap.hovered = el;
	return { selector: selector(el), x: r.left + r.width / 2, y: r.top + r.height / 2, look: look(el) };
}

function animations() {
	const { selector } = window.__cap;
	return [...new Set([...document.getAnimations(), ...window.__animations])].map(a => {
		const t = a.effect?.getTiming() ?? {}, target = a.effect?.target;
		return { selector: target ? selector(target) : '', name: a.animationName || a.transitionProperty || a.id || '', duration: typeof t.duration === 'number' ? t.duration : 0, iterations: Number.isFinite(t.iterations) ? t.iterations : 'infinite' };
	});
}

// The box around every shown match of `selector`, with a margin, inside a page `width` wide: what a picture of a part is cut to.
function partBox(selector, width, pad) {
	scrollTo(0, 0);
	const rects = [...document.querySelectorAll(selector)].map(e => e.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
	if (!rects.length) return null;
	const x = Math.max(0, Math.floor(Math.min(...rects.map(r => r.left)) - pad)), y = Math.max(0, Math.floor(Math.min(...rects.map(r => r.top)) - pad));
	const right = Math.min(width, Math.ceil(Math.max(...rects.map(r => r.right)) + pad)), bottom = Math.ceil(Math.max(...rects.map(r => r.bottom)) + pad);
	return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

// ---- One page.

// Loads one screen in one state at one width, in a browser context of its own; `deep` adds focus, hover and motion.
// The height the main scroll panel hides: of the panels that fill at least half the window each way, the one that hides most.
function hiddenBelow(H) {
	const W = innerWidth;
	return Math.max(0, ...[...document.querySelectorAll('body, body *')].map(e => {
		const gap = e.scrollHeight - e.clientHeight;
		if (gap < 2 || e.clientWidth < W / 2 || e.clientHeight < H / 2) return 0;
		return /auto|scroll/.test(getComputedStyle(e).overflowY) ? gap : 0;
	}));
}

async function page(browser, origin, job, opened) {
	const { id, state, width, deep, part, before } = job;
	const { send, sessions } = browser;
	const phone = width === PHONE, height = phone ? PHONE_HEIGHT : HEIGHT;
	const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
	opened.push(browserContextId);
	const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, newWindow: true });
	const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
	const call = (method, params) => send(method, params, sessionId);
	const run = async (fn, ...args) => {
		const got = await call('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true });
		if (got.exceptionDetails) throw new Error(`the page broke a measurement: ${line(got.exceptionDetails.exception?.description ?? got.exceptionDetails.text)}`);
		return got.result.value;
	};
	const seen = { consoleErrors: [], exceptions: [], failedRequests: [], externalRequests: [], dialogs: [] };
	const urls = new Map();
	let listening = true, loaded = null;
	sessions.set(sessionId, (method, p) => {
		if (method === 'Fetch.requestPaused') {
			const url = p.request.url, to = new URL(url);
			const local = to.origin === origin || !/^(https?|wss?):$/.test(to.protocol);
			const allowed = !local && to.protocol === 'https:' && (['Image', 'Font'].includes(p.resourceType) || (p.resourceType === 'Stylesheet' && FONT_HOSTS.includes(to.hostname)));
			if (!local && listening) seen.externalRequests.push(`${allowed ? 'loaded' : 'blocked'} ${url.slice(0, 200)}`);
			call(local || allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: p.requestId, ...(!local && !allowed && { errorReason: 'BlockedByClient' }) }).catch(() => {});
		} else if (method === 'Page.loadEventFired') loaded?.();
		else if (method === 'Page.javascriptDialogOpening') {
			if (listening) seen.dialogs.push(`${p.type}: ${line(p.message)}`);
			call('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
		} else if (method === 'Network.requestWillBeSent') urls.set(p.requestId, p.request.url);
		else if (!listening) return;
		else if (method === 'Network.responseReceived' && p.response.status >= 400) seen.failedRequests.push(`${p.response.status} ${p.response.url.slice(0, 200)}`);
		else if (method === 'Network.loadingFailed' && !p.canceled && !p.blockedReason && !/BLOCKED/.test(p.errorText)) seen.failedRequests.push(`${p.errorText} ${String(urls.get(p.requestId)).slice(0, 200)}`);
		else if (method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) seen.consoleErrors.push(line(p.args.map(a => a.value ?? a.description ?? a.type).join(' ')));
		else if (method === 'Runtime.exceptionThrown') seen.exceptions.push(line(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
		else if (method === 'Log.entryAdded' && p.entry.level === 'error' && !['network', 'security'].includes(p.entry.source) && !p.entry.text.includes('Content Security Policy')) seen.consoleErrors.push(line(p.entry.text));
	});
	try {
		await Promise.all(['Page', 'Runtime', 'Network', 'Log'].map(d => call(`${d}.enable`)));
		await call('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
		await call('Page.addScriptToEvaluateOnNewDocument', { source: `(${watch})()` });
		await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
		if (phone) await call('Emulation.setTouchEmulationEnabled', { enabled: true });
		await call('Emulation.setFocusEmulationEnabled', { enabled: true });
		const motion = value => call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
		const open = async () => {
			const load = new Promise(r => { loaded = r; });
			const got = await call('Page.navigate', { url: `${origin}/${before ? 'today/' : ''}${id}/index.html?state=${encodeURIComponent(state)}` });
			if (got.errorText) throw new Error(`the page did not load: ${got.errorText}`);
			await load;
		};
		await motion('reduce');
		await open();
		await run(settle);
		await run(still);
		await run(tools);
		const facts = await run(measure, width, LIST_MAX, TEXT_MAX);
		// An app that scrolls in a panel, not in the page, reports one window of height: the window grows until the panel hides nothing.
		const size = h => call('Emulation.setDeviceMetricsOverride', { width, height: h, deviceScaleFactor: 1, mobile: phone });
		let tall = height;
		for (let left = await run(hiddenBelow, height), i = 0; left > 0 && tall < CUT_HEIGHT && i < 4; i++) {
			const next = Math.min(CUT_HEIGHT, tall + left);
			await size(next);
			await run(settle);
			const now = await run(hiddenBelow, height);
			if (now >= left) { await size(tall); await run(settle); break; } // a panel of a fixed height: a taller window shows no more
			[tall, left] = [next, now];
		}
		const { cssContentSize } = await call('Page.getLayoutMetrics');
		const full = Math.max(tall, Math.ceil(cssContentSize.height));
		const box = part ? await run(partBox, part, width, 16) : { x: 0, y: 0, width, height: Math.min(full, CUT_HEIGHT) };
		if (!box) throw new Error(`no shown element matches the part ${part}`);
		const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...box, scale: 1 } });
		if (tall !== height) { await size(height); await run(settle); }
		for (const [url, directive] of await run(() => window.__blocked)) seen.externalRequests.push(`blocked ${url.slice(0, 200) || directive}`);
		listening = false;
		// Events come in no fixed order: each list is sorted, and a repeat is counted.
		const tally = list => {
			const n = new Map();
			for (const v of list) n.set(v, (n.get(v) ?? 0) + 1);
			return cut(sorted(n.keys()).map(value => ({ value, count: n.get(value) })));
		};
		const out = { picture: Buffer.from(shot.data, 'base64'), facts: { ...facts, pageHeight: full, pictureCut: full > CUT_HEIGHT, ...Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, tally(v)])) } };
		if (!deep) return out;

		await run(beforeTabs);
		const order = [];
		for (let i = 0; i < TABS_MAX; i++) {
			const key = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
			await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
			await call('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
			const at = await run(focused);
			if (!at) break;
			order.push(at);
		}
		const hover = [];
		await run(() => { document.activeElement?.blur?.(); });
		const move = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
		for (let i = 0; i < HOVER_MAX; i++) {
			await move(-1, -1);
			const at = await run(hoverAt, i);
			if (!at) break;
			await move(at.x, at.y);
			hover.push({ selector: at.selector, styleChanges: await run(() => window.__cap.look(window.__cap.hovered)) !== at.look });
		}
		await motion('no-preference');
		await open();
		await run(tools);
		const moving = sorted((await run(animations)).map(a => JSON.stringify(a))).map(s => JSON.parse(s));
		out.interaction = { width, focus: cut(order), hover: cut(hover), motion: cut(moving) };
		return out;
	} finally {
		sessions.delete(sessionId);
	}
}

// One page within its time, tried once more; its browser context is always dropped.
async function load(browser, origin, job, end) {
	let why = 'the time for the whole run ended';
	for (let tries = 0; tries < 2 && Date.now() < end; tries++) {
		const opened = [];
		let timer;
		try {
			const ms = Math.min(PAGE_MS, end - Date.now());
			const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${Math.ceil(ms / 1000)} s`)), ms); });
			return await Promise.race([page(browser, origin, job, opened), late]);
		} catch (e) {
			why = line(e.message);
		} finally {
			clearTimeout(timer);
			for (const browserContextId of opened) await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
		}
	}
	return { why };
}

// ---- The faults a machine can name, the worst first.

function faultsOf(states) {
	const found = new Map(); // text -> { rank, state, widths }
	const add = (rank, state, width, what) => {
		const key = `${rank} ${state} ${what}`;
		const got = found.get(key) ?? found.set(key, { rank, state, what, widths: [] }).get(key);
		if (!got.widths.includes(width)) got.widths.push(width);
	};
	for (const [state, { widths, interaction }] of Object.entries(states)) {
		for (const [w, f] of Object.entries(widths)) {
			const width = Number(w);
			const each = (rank, list, say) => { for (const x of list.items) add(rank, state, width, say(x)); };
			each(0, f.exceptions, x => `page exception: ${x.value}`);
			each(1, f.consoleErrors, x => `console error: ${x.value}`);
			each(2, f.failedRequests, x => `request failed: ${x.value}`);
			each(3, { items: f.externalRequests.items.filter(x => x.value.startsWith('blocked')) }, x => `external request ${x.value}`);
			if (f.overflow.by) add(4, state, width, `page scrolls sideways by ${f.overflow.by} px (${f.overflow.elements.items.slice(0, 3).join(', ') || 'element unknown'})`);
			each(5, f.unnamedControls, x => `${x.role} has no name (${x.selector})`);
			each(6, f.imagesWithoutAlt, x => `image has no alt (${x.selector})`);
			each(7, f.cutText, x => `text is cut (${x.selector})`);
			each(8, f.overlappingText, x => `text overlaps (${x.first} and ${x.second})`);
			each(9, f.lowContrast, x => `contrast ${x.ratio} is under ${x.need} (${x.selector})`);
			each(11, { items: f.smallTargets.items.filter(x => !x.inline) }, x => `target is ${x.size} px (${x.selector})`);
			each(12, f.smallText, x => `text is ${x.size} px (${x.selector})`);
			each(13, f.duplicateIds, x => `id used ${x.count} times (${x.id})`);
			each(14, f.dialogs, x => `dialog opens (${x.value})`);
			if (!f.title) add(15, state, width, 'page has no title');
			if (!f.lang) add(15, state, width, 'page has no lang');
			if (!f.viewportMeta) add(15, state, width, 'page has no viewport meta');
		}
		if (interaction) for (const x of interaction.focus.items) if (!x.visibleChange) add(10, state, interaction.width, `no visible focus (${x.selector})`);
	}
	return [...found.values()].sort((a, b) => a.rank - b.rank).slice(0, FAULTS_MAX).map(f => `${f.state} at ${f.widths.join(', ')}: ${f.what}`);
}

// ---- The folder of a screen is named by its bytes.

function folderHash(dir) {
	const h = createHash('sha256');
	for (const name of sorted(fs.readdirSync(dir))) {
		const bytes = fs.readFileSync(path.join(dir, name));
		h.update(`${name}\0${bytes.length}\0`).update(bytes);
	}
	return h.digest('hex').slice(0, 12);
}

// The addresses a page or a style names: what its tags load, and url() and @import of its css. A link to another page (<a>) loads nothing.
const NAMES = /\.(?:html?|css|svg)$/i;
function namedIn(text) {
	const out = [], said = m => m.slice(1).find(v => v !== undefined) ?? '';
	for (const [tag] of text.matchAll(/<(?:link|script|img|source|image|use|input|iframe|embed|video|audio)\s[^>]*>/gi)) {
		for (const m of tag.matchAll(/\s(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) out.push(said(m));
		for (const m of tag.matchAll(/\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) out.push(...said(m).split(',').map(v => v.trim().split(/\s/)[0]));
	}
	for (const m of text.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi)) out.push(said(m));
	for (const m of text.matchAll(/@import\s*(?:"([^"]*)"|'([^']*)')/gi)) out.push(said(m));
	return out.map(v => v.replaceAll('&amp;', '&'));
}

// Everything that can change how a screen looks: its own folder, the shared one, its day's folder and the folders of the screens it names,
// the loose files beside those folders, and each file elsewhere under `root` that a page or a style of those folders names, or one named
// there. A link counts with what it leads to, as the server gives it. What is missing, leads out of `root` or lies in shots/ adds nothing.
// Every name is relative to `root`, so another machine gets the same value.
export function sourceOf(root, { id, from = [] }) {
	const h = createHash('sha256'), done = new Set(), end = () => h.digest('hex').slice(0, 16);
	let top;
	try { top = fs.realpathSync(root); } catch { return end(); }
	const shots = path.join(top, 'shots');
	const real = rel => {
		try { const at = fs.realpathSync(path.join(top, rel)); return inside(top, at) && at !== shots && !inside(shots, at) ? at : null; } catch { return null; }
	};
	const isFile = at => { try { return fs.statSync(at).isFile(); } catch { return false; } };
	const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store'); } catch { return []; } };
	// `up`: the folders above, so a link to one of them ends the walk.
	const walk = (rel, up = []) => {
		const at = real(rel);
		if (!at || up.includes(at)) return [];
		return isFile(at) ? [rel] : list(at).flatMap(n => walk(`${rel}/${n}`, [...up, at]));
	};
	const add = rel => {
		if (done.has(rel)) return;
		done.add(rel);
		const bytes = fs.readFileSync(path.join(top, rel));
		h.update(`${rel}\0${bytes.length}\0`).update(bytes);
	};
	const open = [...new Set([id, 'shared', `today/${id}`, ...sorted(from)])].flatMap(label => sorted(walk(label)));
	open.forEach(add);
	for (const name of sorted(list(top))) { const at = real(name); if (at && isFile(at)) add(name); }
	// Each file is followed once from each folder it is named in: a loop of links ends.
	const followed = new Set();
	for (const rel of open) {
		if (!NAMES.test(rel)) continue;
		const key = `${real(rel)}\0${real(path.posix.dirname(rel))}`;
		if (followed.has(key)) continue;
		followed.add(key);
		for (const name of namedIn(fs.readFileSync(path.join(top, rel), 'utf8'))) {
			let to;
			try {
				const url = new URL(name, `http://root.invalid/${rel.split('/').map(encodeURIComponent).join('/')}`);
				if (url.host !== 'root.invalid') continue;
				to = decodeURIComponent(url.pathname).slice(1);
			} catch { continue; /* no address */ }
			const at = real(to);
			if (at && isFile(at)) { add(to); open.push(to); }
		}
	}
	return end();
}

// The newest folder of a screen's pictures, or the one called `want`. `current`: its facts name this source and no picture was edited
// since it was written.
export function shotsOf(root, { id, from = [] }, want = null) {
	const shots = path.join(root, 'shots');
	let names = [];
	try { names = fs.readdirSync(shots).filter(n => n.startsWith(`${id}-`) && /^[0-9a-f]{12}$/.test(n.slice(id.length + 1))); } catch { /* no shots */ }
	const mtime = n => { try { return fs.statSync(path.join(shots, n)).mtimeMs; } catch { return 0; } };
	const name = want ?? names.sort((a, b) => mtime(b) - mtime(a) || (a < b ? 1 : -1))[0];
	if (!name) return null;
	const dir = path.resolve(shots, name);
	let source = null, same = false;
	try { source = JSON.parse(fs.readFileSync(path.join(dir, 'facts.json'), 'utf8')).source ?? null; } catch { /* no facts */ }
	try { same = folderHash(dir) === name.slice(id.length + 1); } catch { /* not a folder of files */ }
	return { dir, name, source, current: same && typeof source === 'string' && source === sourceOf(root, { id, from }) };
}

// The folder of a screen replaces its older ones.
function save(shots, id, files) {
	const side = path.join(shots, `.${id}.tmp`);
	fs.rmSync(side, { recursive: true, force: true });
	fs.mkdirSync(side, { recursive: true });
	for (const [name, bytes] of files) fs.writeFileSync(path.join(side, name), bytes);
	const name = `${id}-${folderHash(side)}`;
	// This screen's older folders only: the id, then exactly 12 hex.
	for (const old of fs.readdirSync(shots)) {
		if (old.startsWith(`${id}-`) && /^[0-9a-f]{12}$/.test(old.slice(id.length + 1))) fs.rmSync(path.join(shots, old), { recursive: true, force: true });
	}
	fs.renameSync(side, path.join(shots, name));
	return name;
}

// ---- The run.

function specFault(spec) {
	const { root, screens, widths } = spec ?? {};
	const list = (v, ok) => Array.isArray(v) && v.length > 0 && v.every(ok) && new Set(v).size === v.length;
	if (typeof root !== 'string' || !root || path.isAbsolute(root) || root.split(/[/\\]/).includes('..')) return 'root must be a folder inside the checkout';
	if (!Array.isArray(screens) || !screens.length) return 'screens must list at least one screen';
	for (const s of screens) {
		if (typeof s?.id !== 'string' || !ID_RE.test(s.id) || s.id === 'shots') return `a screen's id is not allowed: ${String(s?.id).slice(0, 80)}`;
		if (!list(s.states, x => typeof x === 'string' && STATE_RE.test(x))) return `screen ${s.id}: states must be different short names`;
		if (s.part !== undefined && !(typeof s.part === 'string' && s.part.trim() && s.part.length <= 160)) return `screen ${s.id}: part must be a short CSS selector`;
		if (s.from !== undefined && !(Array.isArray(s.from) && s.from.every(x => typeof x === 'string' && ID_RE.test(x) && x !== 'shots'))) return `screen ${s.id}: from must list screen ids`;
	}
	if (new Set(screens.map(s => s.id)).size !== screens.length) return 'two screens have one id';
	if (!list(widths, w => Number.isInteger(w) && w >= 200 && w <= 4000)) return 'widths must be different whole numbers from 200 to 4000';
	return null;
}

const none = (screens, why) => ({ ok: false, screens: [], failed: (screens.length ? screens : [{ id: null }]).map(s => ({ id: s?.id ?? null, state: null, width: null, why })) });

export async function capture(spec, { cwd = process.cwd(), chrome, env = process.env } = {}) {
	const fault = specFault(spec);
	if (fault) return none(Array.isArray(spec?.screens) ? spec.screens : [], fault);
	const end = Date.now() + RUN_MS;
	let root;
	try {
		root = fs.realpathSync(path.join(cwd, spec.root));
		if (!inside(fs.realpathSync(cwd), root)) return none(spec.screens, 'root leads out of the checkout');
	} catch { return none(spec.screens, `no folder at ${spec.root}`); }
	const shots = path.join(root, 'shots');
	try { if (!fs.lstatSync(shots).isDirectory()) return none(spec.screens, `${spec.root}/shots is not a folder`); } catch { /* made below */ }
	const jobs = [], failed = [], reuse = new Map(), sources = new Map();
	for (const s of spec.screens) {
		let there = false;
		try { const real = fs.realpathSync(path.join(root, s.id, 'index.html')); there = inside(root, real) && fs.statSync(real).isFile(); } catch { /* no page */ }
		// Read before the page loads: an edit while the pictures are taken makes them old.
		if (there) sources.set(s.id, sourceOf(root, s));
		// A part is pictured beside today's screen, from the page the brief saved.
		const before = s.part !== undefined && fs.existsSync(path.join(root, 'today', s.id, 'index.html'));
		// A screen whose source is unchanged keeps its pictures, when every asked one is there.
		const old = there && shotsOf(root, s);
		if (old?.current) {
			try {
				const names = [...(before ? spec.widths.map(width => `today-${width}.png`) : []), ...s.states.flatMap(state => spec.widths.map(width => `${state}-${width}.png`))];
				if (names.every(n => fs.statSync(path.join(old.dir, n)).isFile())) {
					const facts = JSON.parse(fs.readFileSync(path.join(old.dir, 'facts.json'), 'utf8')), faults = facts.faults;
					// A folder cut to another part, or to none, is taken again.
					if (Array.isArray(faults) && facts.part === s.part) { reuse.set(s.id, { dir: path.posix.join(spec.root, 'shots', old.name), names, faults }); continue; }
				}
			} catch { /* a picture or the facts are gone: take it again */ }
		}
		for (const state of s.states) for (const width of spec.widths) {
			if (there) jobs.push({ id: s.id, state, width, deep: width === spec.widths[0], part: s.part });
			else failed.push({ id: s.id, state, width, why: `no page at ${spec.root}/${s.id}/index.html` });
		}
		if (before) for (const width of spec.widths) jobs.push({ id: s.id, state: s.states[0], width, deep: false, part: s.part, before: true });
	}
	const bin = jobs.length && (chrome || findChrome(env));
	if (jobs.length && !bin) return none(spec.screens, 'no Chrome found: set CHROME, or install Chrome for Testing or Chromium');

	const results = new Map();
	const key = j => `${j.before ? 'today ' : ''}${j.id} ${j.state} ${j.width}`;
	let origin = '';
	if (jobs.length) {
		let server, browser;
		try {
			server = await serve(root);
			origin = server.origin;
			try { browser = await openChrome(bin); } catch (e) { return none(spec.screens, `Chrome could not start (${bin}): ${line(e.message)}`); }
			let next = 0;
			await Promise.all(Array.from({ length: Math.min(PAGES_AT_ONCE, jobs.length) }, async () => {
				while (next < jobs.length) {
					const job = jobs[next++];
					results.set(key(job), await load(browser, origin, job, end));
				}
			}));
		} finally {
			await browser?.close();
			await server?.close();
		}
	}
	for (const job of jobs) {
		const got = results.get(key(job));
		if (got.why) failed.push({ id: job.id, state: job.state, width: job.width, why: got.why.replaceAll(origin, '') });
	}

	const screens = [];
	let taken = 0, reused = 0;
	for (const s of spec.screens) {
		if (failed.some(f => f.id === s.id)) continue;
		const kept = reuse.get(s.id);
		if (kept) {
			screens.push({ id: s.id, dir: kept.dir, pictures: kept.names.map(n => `${kept.dir}/${n}`), faults: kept.faults, reused: true });
			reused += kept.names.length;
			continue;
		}
		const files = [], states = {};
		for (const width of spec.widths) {
			const got = results.get(key({ before: true, id: s.id, state: s.states[0], width }));
			if (got) files.push([`today-${width}.png`, got.picture]);
		}
		for (const state of s.states) {
			const widths = {};
			let interaction;
			for (const width of spec.widths) {
				const got = results.get(key({ id: s.id, state, width }));
				files.push([`${state}-${width}.png`, got.picture]);
				widths[width] = got.facts;
				interaction ??= got.interaction;
			}
			states[state] = { widths, interaction };
		}
		// The port changes from run to run: no fact holds it.
		const measured = JSON.parse(JSON.stringify(states).replaceAll(origin, '').replaceAll(new URL(origin).host, 'local'));
		// The faults are in the file too, so a reader of the folder alone has them.
		const faults = faultsOf(measured);
		const facts = JSON.stringify({ id: s.id, source: sources.get(s.id), part: s.part, faults, states: measured }, null, 1);
		fs.mkdirSync(shots, { recursive: true });
		const dir = path.posix.join(spec.root, 'shots', save(shots, s.id, [...files, ['facts.json', `${facts}\n`]]));
		screens.push({ id: s.id, dir, pictures: files.map(([name]) => `${dir}/${name}`), faults, reused: false });
		taken += files.length;
	}
	return { ok: failed.length === 0, screens, failed, taken, reused };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
	let got;
	try {
		got = await capture(JSON.parse(fs.readFileSync(0, 'utf8')));
	} catch (e) {
		got = none([], line(e.message));
	}
	process.stdout.write(`${JSON.stringify(got)}\n`);
	process.exitCode = got.ok ? 0 : 1;
}
