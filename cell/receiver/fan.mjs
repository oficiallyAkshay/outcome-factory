// The helpers of one job (docs/design/parallel-design-runs.md): they start in code, as soon as the ones each waits for ended well,
// in the job's one checkout. `main` is the step's own agent; it is not started here, it only takes and gives answers.
// A node is an agent { id, prompt, model? } or a capture { id, capture: { screens: [{ id, states }], widths } } (./capture.mjs),
// both with after?, minutes? and optional?. A capture has no prompt, is never read from or written to the store (the pages may have
// changed), and at most 3 run at once. An optional helper that waits for a capture is not started when the capture failed.
// An answer whose first line starts with "not run:" is a failed try with that line as its reason.
// `fan.shared` holds texts several helpers read: a node names them in `shared`, and they are joined before its prompt and its key.
// `fan.bring` { at, ref, dirs } names files git does not hold, brought from a ref of the run before any helper starts.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATE_RE } from './capture.mjs';
import { exec } from './lib.mjs';

const MAIN = 'main';
const NODES_MAX = 600; // 40 screens, each drawn, captured and checked
const CAPTURES_AT_ONCE = 3, SCREENS_MAX = 40, STATES_MAX = 12, WIDTHS_MAX = 6;
const SCREEN_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const NOT_RUN = /^not run:/i;
const AT_DEFAULT = 8, AT_MAX = 32;
const MINUTES_DEFAULT = 10, MINUTES_MAX = 120;
const ANSWER_MAX = 6000;
const KEPT_MS = 14 * 24 * 3600 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9:._-]{0,79}$/;
// The receiver's own model rule (./index.mjs).
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/;
const OK = ['done', 'kept'];
const REF_RE = /^refs\/of\/carried\/[A-Za-z0-9._/-]+$/;
const REMOTE_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git)$/;
const ENDED = [...OK, 'failed', 'timed out', 'not started'];

const partsOf = p => p.split('/').filter(s => s && s !== '.');
const goodKeep = p => typeof p === 'string' && !p.includes('\0') && !p.startsWith('/') && partsOf(p).length > 0 && !partsOf(p).some(s => s === '..' || s.toLowerCase() === '.git');

// The ids that wait for `main`, at once or through another.
function behindMain(nodes) {
	const found = new Set([MAIN]);
	for (let size = 0; size !== found.size;) {
		size = found.size;
		for (const n of nodes) if (n.after?.some(d => found.has(d))) found.add(n.id);
	}
	found.delete(MAIN);
	return found;
}
function mainDeps(fan) {
	if (fan.mainAfter) return fan.mainAfter;
	const behind = behindMain(fan.nodes);
	return fan.nodes.filter(n => !n.optional && !behind.has(n.id)).map(n => n.id);
}

const distinct = list => new Set(list.map(x => String(x).toLowerCase())).size === list.length;
const goodList = (v, min, max, ok) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(ok) && distinct(v);
function captureFault(c) {
	if (!c || typeof c !== 'object' || Array.isArray(c)) return 'capture must be an object';
	const { screens, widths } = c;
	if (!(Array.isArray(screens) && screens.length >= 1 && screens.length <= SCREENS_MAX)) return `capture.screens must list 1 to ${SCREENS_MAX} screens`;
	for (const s of screens) {
		if (typeof s?.id !== 'string' || !SCREEN_RE.test(s.id) || s.id === 'shots') return `a screen's id is not allowed: ${String(s?.id).slice(0, 80)}`;
		// No state listed means the one state "full".
		if (s.states !== undefined && !goodList(s.states, 0, STATES_MAX, x => typeof x === 'string' && STATE_RE.test(x))) return `screen ${s.id}: states must be up to ${STATES_MAX} different short names`;
	}
	if (!distinct(screens.map(s => s.id))) return 'two screens have one id';
	return goodList(widths, 1, WIDTHS_MAX, w => Number.isInteger(w) && w >= 200 && w <= 4000) ? null : `capture.widths must be 1 to ${WIDTHS_MAX} different whole numbers from 200 to 4000`;
}

const goodBring = b => !!b && typeof b === 'object' && typeof b.at === 'string' && REMOTE_RE.test(b.at) && typeof b.ref === 'string' && REF_RE.test(b.ref) && !b.ref.includes('..')
	&& goodList(b.dirs, 1, 8, d => goodKeep(d) && d.startsWith('.report/') && !d.startsWith('-'));

/** Why a fan cannot be run, in one line, or null. */
export function fanFault(fan) {
	if (!fan || typeof fan !== 'object' || Array.isArray(fan)) return 'fan must be an object';
	const { at, scope, nodes, mainAfter } = fan;
	if (at !== undefined && !(Number.isInteger(at) && at >= 1 && at <= AT_MAX)) return `fan.at must be a whole number from 1 to ${AT_MAX}`;
	if (scope !== undefined && typeof scope !== 'string') return 'fan.scope must be a string';
	const { shared = {}, bring } = fan;
	if (!shared || typeof shared !== 'object' || Array.isArray(shared) || !Object.values(shared).every(x => typeof x === 'string')) return 'fan.shared must hold texts';
	if (bring !== undefined && !goodBring(bring)) return 'fan.bring must name a remote, a ref of a run and folders of .report/';
	if (!Array.isArray(nodes) || !nodes.length || nodes.length > NODES_MAX) return `fan.nodes must list 1 to ${NODES_MAX} helpers`;
	const ids = new Set();
	for (const n of nodes) {
		if (!n || typeof n !== 'object' || Array.isArray(n)) return 'each helper must be an object';
		if (typeof n.id !== 'string' || !ID_RE.test(n.id) || n.id === MAIN) return `a helper's id is not allowed: ${String(n.id).slice(0, 80)}`;
		if (ids.has(n.id)) return `two helpers have the id ${n.id}`;
		ids.add(n.id);
		if (n.capture === undefined) {
			if (typeof n.prompt !== 'string' || !n.prompt.trim()) return `helper ${n.id} has no prompt`;
		} else {
			if (n.prompt !== undefined || n.model !== undefined || n.shared !== undefined) return `helper ${n.id}: a capture takes no prompt and no model`;
			const why = captureFault(n.capture);
			if (why) return `helper ${n.id}: ${why}`;
		}
		if (n.shared !== undefined && !(Array.isArray(n.shared) && n.shared.every(k => typeof k === 'string' && Object.hasOwn(shared, k)))) return `helper ${n.id}: shared must name texts of fan.shared`;
		if (n.model !== undefined && !(typeof n.model === 'string' && MODEL_RE.test(n.model))) return `helper ${n.id}: model must be a model id`;
		if (n.minutes !== undefined && !(Number.isInteger(n.minutes) && n.minutes >= 1 && n.minutes <= MINUTES_MAX)) return `helper ${n.id}: minutes must be a whole number from 1 to ${MINUTES_MAX}`;
		if (n.optional !== undefined && typeof n.optional !== 'boolean') return `helper ${n.id}: optional must be true or false`;
		if (n.after !== undefined && !Array.isArray(n.after)) return `helper ${n.id}: after must be a list`;
		if (n.keeps !== undefined && !(Array.isArray(n.keeps) && n.keeps.every(goodKeep))) return `helper ${n.id}: keeps must be paths inside the checkout, outside .git`;
	}
	for (const n of nodes) for (const d of n.after ?? []) if (d !== MAIN && !ids.has(d)) return `helper ${n.id} waits for ${String(d).slice(0, 80)}, which is no helper`;
	if (mainAfter !== undefined && !(Array.isArray(mainAfter) && mainAfter.every(d => ids.has(d)))) return 'fan.mainAfter must name helpers';
	const waits = new Map(nodes.map(n => [n.id, n.after ?? []]));
	waits.set(MAIN, mainDeps(fan));
	const seen = new Map(); // 1 on the way down, 2 cleared
	const loops = id => {
		if (seen.get(id)) return seen.get(id) === 1;
		seen.set(id, 1);
		if (waits.get(id).some(loops)) return true;
		seen.set(id, 2);
		return false;
	};
	return [...waits.keys()].some(loops) ? 'the helpers wait for each other in a circle' : null;
}

const inside = (root, real) => real.startsWith(root + path.sep);
const there = file => { try { fs.lstatSync(file); return true; } catch { return false; } };
const noLinks = from => !fs.lstatSync(from).isSymbolicLink();

// The pictures a capture's answer names (./capture.mjs captureNode): all of them, however long the answer is.
function picturesIn(text) {
	try { return JSON.parse(text).screens.flatMap(s => s.pictures ?? []); } catch { return []; }
}

// The finished helpers of earlier tries, on this machine. Every fault here loses the keeping only.
function keeping(store, cwd, now) {
	try {
		for (const name of fs.readdirSync(store)) {
			const dir = path.join(store, name);
			try {
				let at = fs.statSync(dir).mtimeMs;
				try { at = Date.parse(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')).at) || at; } catch { /* half made */ }
				if (now() - at > KEPT_MS) fs.rmSync(dir, { recursive: true, force: true });
			} catch { /* left for the next prune */ }
		}
	} catch { /* no store yet */ }
	return {
		// The kept answer with its files put back, or null.
		read(key, keeps) {
			try {
				const got = JSON.parse(fs.readFileSync(path.join(store, key, 'result.json'), 'utf8'));
				if (typeof got.text !== 'string') return null;
				const root = fs.realpathSync(cwd);
				for (const keep of keeps) {
					const rel = partsOf(keep).join('/'), from = path.join(store, key, 'files', rel), to = path.join(cwd, rel);
					if (!there(from) || there(to)) continue;
					// The nearest folder that exists must still be in the checkout.
					let up = path.dirname(to);
					while (!there(up)) up = path.dirname(up);
					const real = fs.realpathSync(up);
					if (real !== root && !inside(root, real)) continue;
					fs.mkdirSync(path.dirname(to), { recursive: true });
					fs.cpSync(from, to, { recursive: true, filter: noLinks });
				}
				return got;
			} catch { return null; }
		},
		write(key, keeps, entry) {
			const side = path.join(store, `.${key}.${process.pid}.tmp`);
			try {
				fs.rmSync(side, { recursive: true, force: true });
				fs.mkdirSync(side, { recursive: true, mode: 0o700 });
				const root = fs.realpathSync(cwd);
				for (const keep of keeps) {
					const rel = partsOf(keep).join('/'), from = path.join(cwd, rel);
					if (!fs.existsSync(from)) continue;
					const real = fs.realpathSync(from);
					if (!inside(root, real)) continue;
					const to = path.join(side, 'files', rel);
					fs.mkdirSync(path.dirname(to), { recursive: true });
					fs.cpSync(real, to, { recursive: true, filter: noLinks });
				}
				fs.writeFileSync(path.join(side, 'result.json'), JSON.stringify(entry), { mode: 0o600 });
				fs.rmSync(path.join(store, key), { recursive: true, force: true });
				fs.renameSync(side, path.join(store, key));
			} catch {
				try { fs.rmSync(side, { recursive: true, force: true }); } catch { /* the store is unwell */ }
			}
		},
	};
}

/**
 * start(node, promptText, { signal, minutes }) resolves to { ok, text, reason?, noRoom?, timedOut? }. before() runs what `main`
 * waits for and gives the block for its prompt; after(answer) runs the rest; stop() ends what still runs.
 */
export function createFan({ fan, store, cwd, start, signal, env, say = () => {}, now = Date.now, sleep, roomWaitMs = 30_000, roomMaxMs = 15 * 60_000, minuteMs = 60_000, graceMs = 10_000 }) {
	const kept = store === undefined ? null : keeping(store, cwd, now);
	const nodes = fan.nodes.map(node => ({ node, state: 'pending', ms: 0, reason: undefined, text: '' }));
	const byId = new Map(nodes.map(n => [n.node.id, n]));
	const needs = mainDeps(fan), behind = behindMain(fan.nodes);
	const own = new AbortController();
	if (signal?.aborted) own.abort();
	else signal?.addEventListener('abort', () => own.abort(), { once: true });
	const aborted = () => own.signal.aborted;
	let main = null; // its answer, once it has one
	const watchers = new Set();
	const tell = () => { for (const look of [...watchers]) look(); };
	const until = ready => new Promise(resolve => {
		const look = () => { if (ready()) { watchers.delete(look); resolve(); } };
		watchers.add(look);
		look();
	});

	// At most `at` helpers run at once, of them at most CAPTURES_AT_ONCE captures; the rest wait their turn. After an abort no one waits.
	const places = size => {
		let free = size;
		const line = [];
		return {
			take: () => (free > 0 || aborted() ? (free--, Promise.resolve()) : new Promise(resolve => line.push(resolve))),
			give: () => { const next = line.shift(); if (next) next(); else free++; },
			drain: () => { for (const resolve of line.splice(0)) { free--; resolve(); } },
		};
	};
	const all = places(fan.at ?? AT_DEFAULT), captures = places(CAPTURES_AT_ONCE);
	own.signal.addEventListener('abort', () => { captures.drain(); all.drain(); pump(); }, { once: true });

	const cut = text => String(text).slice(0, ANSWER_MAX);
	const answerOf = id => {
		if (id === MAIN) return `--- ${id}\n${cut(main)}`;
		const n = byId.get(id);
		return `--- ${id}\n${OK.includes(n.state) ? cut(n.text) : `not run: ${n.reason}`}`;
	};
	const blockOf = (heading, ids) => (ids.length ? `${heading}:\n${ids.map(answerOf).join('\n')}` : '');

	function settle(n, state, reason) {
		n.state = state;
		n.reason = reason;
		const id = n.node.id;
		say(state === 'done' ? `helper ${id} done in ${Math.round(n.ms / 1000)} s` : state === 'kept' ? `helper ${id} read from an earlier try` : `helper ${id} did not run: ${reason}`);
		pump();
	}

	// Starts every helper whose turn has come.
	function pump() {
		for (const n of nodes) {
			if (n.state !== 'pending') continue;
			if (aborted()) { settle(n, 'not started', 'aborted'); continue; }
			const deps = n.node.after ?? [];
			// Without its pictures an optional check has nothing to read.
			const needed = d => !byId.get(d).node.optional || (byId.get(d).node.capture && n.node.optional);
			const lost = deps.find(d => d !== MAIN && needed(d) && ENDED.includes(byId.get(d).state) && !OK.includes(byId.get(d).state));
			if (lost) { settle(n, 'not started', `it waits for ${lost}, which did not run`); continue; }
			if (!deps.every(d => (d === MAIN ? main !== null : ENDED.includes(byId.get(d).state)))) continue;
			n.state = 'queued';
			run(n).catch(e => settle(n, 'failed', String(e?.message ?? e).slice(0, 300)));
		}
		tell();
	}

	// One try, inside the helper's time limit: `start` is not waited on for longer than the grace after it was told to stop.
	async function tryOnce(node, text) {
		const minutes = node.minutes ?? MINUTES_DEFAULT;
		const ac = new AbortController();
		let late = false, grace = null, give_;
		const over = new Promise(resolve => (give_ = resolve));
		const stop = () => {
			if (ac.signal.aborted) return;
			ac.abort();
			grace = setTimeout(() => give_({ ok: false, reason: 'it did not end after it was stopped' }), graceMs);
		};
		const timer = setTimeout(() => { late = true; stop(); }, minutes * minuteMs);
		own.signal.addEventListener('abort', stop);
		try {
			const asked = Promise.resolve().then(() => start(node, text, { signal: ac.signal, minutes }))
				.then(r => r ?? { ok: false, reason: 'no answer' }, e => ({ ok: false, reason: String(e?.message ?? e) }));
			const r = await Promise.race([asked, over]);
			return late || r.timedOut ? { ok: false, timedOut: true, reason: `timed out after ${minutes} min` } : r;
		} finally {
			clearTimeout(timer);
			clearTimeout(grace);
			own.signal.removeEventListener('abort', stop);
		}
	}

	const pause = ms => new Promise(resolve => {
		let timer = null;
		const done = () => { clearTimeout(timer); own.signal.removeEventListener('abort', done); resolve(); };
		own.signal.addEventListener('abort', done);
		if (sleep) Promise.resolve(sleep(ms)).then(done, done);
		else timer = setTimeout(done, ms);
	});

	// Once, before the first helper: the files a later helper reads that this checkout lacks. Null, or why they could not come.
	async function bringIn() {
		const { at, ref, dirs } = fan.bring, mine = 'refs/of/brought/run';
		const tar = path.join(os.tmpdir(), `of-bring-${process.pid}-${Math.random().toString(36).slice(2)}.tar`);
		const run = (cmd, args) => exec(cmd, args, { cwd, env, signal: own.signal, timeoutMs: 120_000 });
		try {
			for (const [cmd, args] of [['git', ['fetch', '-q', '--no-write-fetch-head', at, `+${ref}:${mine}`]], ['git', ['archive', '-o', tar, mine, '--', ...dirs]], ['tar', ['-xf', tar]]]) {
				const r = await run(cmd, args);
				if (r.code !== 0) return `the files of the run could not be brought in: ${String(r.stderr).trim().split('\n').pop().slice(0, 200) || `${cmd} failed`}`;
			}
			return null;
		} finally { fs.rmSync(tar, { force: true }); }
	}

	async function run(n) {
		const { node } = n;
		const deps = node.after ?? [];
		const own_ = node.capture ? '' : [...(node.shared ?? []).map(k => fan.shared[k]), node.prompt].join('\n\n');
		const text = node.capture ? '' : deps.length ? `${own_}\n\n${blockOf('Answers of the helpers before you', deps)}` : own_;
		const key = node.capture ? null : createHash('sha256').update(JSON.stringify([fan.scope ?? '', node.id, node.model ?? '', text])).digest('hex');
		const keeps = node.keeps ?? [];
		const had = key && kept?.read(key, keeps);
		if (had) { n.text = had.text; n.ms = had.ms ?? 0; return settle(n, 'kept'); }
		for (let tries = 0, waited = 0, full = false; ;) {
			if (node.capture) await captures.take();
			await all.take();
			const give = () => { all.give(); if (node.capture) captures.give(); };
			if (aborted()) { give(); return settle(n, tries ? 'failed' : 'not started', 'aborted'); }
			n.state = 'running';
			if (!full) say(`helper ${node.id} started`);
			const at = now();
			let r = await tryOnce(node, text);
			const first = String(r.text ?? '').trimStart().split('\n')[0];
			if (r.ok && NOT_RUN.test(first)) r = { ok: false, reason: first };
			n.ms = now() - at;
			give();
			if (r.ok) {
				n.text = String(r.text ?? '');
				if (key) kept?.write(key, keeps, { id: node.id, text: n.text, ms: n.ms, at: new Date(now()).toISOString() });
				return settle(n, 'done');
			}
			if (aborted()) return settle(n, 'failed', 'aborted');
			// No account with room is no failed try: it is asked again, with its place given to another meanwhile.
			full = !!r.noRoom;
			if (full) {
				if (waited + roomWaitMs > roomMaxMs) return settle(n, 'failed', r.reason || 'no account had room');
				waited += roomWaitMs;
				await pause(roomWaitMs);
				if (aborted()) return settle(n, 'failed', 'aborted');
				continue;
			}
			if (tries++) return settle(n, r.timedOut ? 'timed out' : 'failed', String(r.reason || 'it failed').slice(0, 300));
		}
	}

	// The required helpers among `ids` that ran and failed, in words.
	const failedOf = ids => [...ids].map(id => byId.get(id)).filter(n => !n.node.optional && !OK.includes(n.state) && n.state !== 'not started')
		.map(n => `${n.node.id} (${n.reason})`).join(', ');
	const verdict = ids => {
		if (aborted()) return { ok: false, reason: 'aborted' };
		const failed = failedOf(ids);
		return failed ? { ok: false, reason: `required helper did not run: ${failed}` } : null;
	};
	const ran = n => ENDED.includes(n.state);
	const idle = () => nodes.every(n => n.state !== 'queued' && n.state !== 'running');

	return {
		async before() {
			if (fan.bring) {
				const why = await bringIn();
				if (why) return { ok: false, reason: why };
			}
			pump();
			const all = () => nodes.every(n => behind.has(n.node.id) || ran(n));
			const closure = new Set(needs);
			for (const id of closure) for (const d of byId.get(id).node.after ?? []) closure.add(d);
			await until(() => (aborted() ? idle() : needs.every(id => ran(byId.get(id))) || all()));
			// A failure lets the others end first, so their work is kept for the next try.
			if (!aborted() && failedOf(closure)) await until(() => (aborted() ? idle() : all()));
			return verdict(closure) ?? { ok: true, text: blockOf('The helpers the engine started for this step, and their answers', needs) };
		},
		async after(answer) {
			main = String(answer ?? '');
			pump();
			await until(() => nodes.every(ran));
			// The job's time running out on optional helpers alone fails nothing: what they finished is kept, and the step stands.
			const held = nodes.every(n => n.node.optional || OK.includes(n.state));
			return (held ? null : verdict(byId.keys())) ?? { ok: true };
		},
		async stop() {
			own.abort();
			await until(idle);
		},
		list: () => nodes.map(n => ({ id: n.node.id, state: n.state === 'pending' || n.state === 'queued' ? 'not started' : n.state, ms: n.ms, ...(n.node.optional && { optional: true }), ...(n.reason && { reason: n.reason }),
			...(n.node.capture && !n.node.optional && OK.includes(n.state) && { pictures: picturesIn(n.text) }) })),
	};
}
