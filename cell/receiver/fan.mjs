// The helpers of one job (docs/design/parallel-design-runs.md): they start in code, as soon as the ones each waits for ended well,
// in the job's one checkout. `main` is the step's own agent; it is not started here, it only takes and gives answers.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAIN = 'main';
const NODES_MAX = 150;
const AT_DEFAULT = 8, AT_MAX = 32;
const MINUTES_DEFAULT = 10, MINUTES_MAX = 120;
const ANSWER_MAX = 6000;
const KEPT_MS = 14 * 24 * 3600 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9:._-]{0,79}$/;
// The receiver's own model rule (./index.mjs).
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/;
const OK = ['done', 'kept'];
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

/** Why a fan cannot be run, in one line, or null. */
export function fanFault(fan) {
	if (!fan || typeof fan !== 'object' || Array.isArray(fan)) return 'fan must be an object';
	const { at, scope, nodes, mainAfter } = fan;
	if (at !== undefined && !(Number.isInteger(at) && at >= 1 && at <= AT_MAX)) return `fan.at must be a whole number from 1 to ${AT_MAX}`;
	if (scope !== undefined && typeof scope !== 'string') return 'fan.scope must be a string';
	if (!Array.isArray(nodes) || !nodes.length || nodes.length > NODES_MAX) return `fan.nodes must list 1 to ${NODES_MAX} helpers`;
	const ids = new Set();
	for (const n of nodes) {
		if (!n || typeof n !== 'object' || Array.isArray(n)) return 'each helper must be an object';
		if (typeof n.id !== 'string' || !ID_RE.test(n.id) || n.id === MAIN) return `a helper's id is not allowed: ${String(n.id).slice(0, 80)}`;
		if (ids.has(n.id)) return `two helpers have the id ${n.id}`;
		ids.add(n.id);
		if (typeof n.prompt !== 'string' || !n.prompt.trim()) return `helper ${n.id} has no prompt`;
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
export function createFan({ fan, store, cwd, start, signal, say = () => {}, now = Date.now, sleep, roomWaitMs = 30_000, roomMaxMs = 15 * 60_000, minuteMs = 60_000, graceMs = 10_000 }) {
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

	// At most `at` helpers run at once; the rest wait their turn.
	let free = fan.at ?? AT_DEFAULT;
	const line = [];
	const take = () => (free > 0 ? (free--, Promise.resolve()) : new Promise(resolve => line.push(resolve)));
	const give = () => { const next = line.shift(); if (next) next(); else free++; };
	own.signal.addEventListener('abort', () => { for (const resolve of line.splice(0)) { free--; resolve(); } pump(); }, { once: true });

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
			const lost = deps.find(d => d !== MAIN && !byId.get(d).node.optional && ENDED.includes(byId.get(d).state) && !OK.includes(byId.get(d).state));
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

	async function run(n) {
		const { node } = n;
		const deps = node.after ?? [];
		const text = deps.length ? `${node.prompt}\n\n${blockOf('Answers of the helpers before you', deps)}` : node.prompt;
		const key = createHash('sha256').update(JSON.stringify([fan.scope ?? '', node.id, node.model ?? '', text])).digest('hex');
		const keeps = node.keeps ?? [];
		const had = kept?.read(key, keeps);
		if (had) { n.text = had.text; n.ms = had.ms ?? 0; return settle(n, 'kept'); }
		for (let tries = 0, waited = 0, full = false; ;) {
			await take();
			if (aborted()) { give(); return settle(n, tries ? 'failed' : 'not started', 'aborted'); }
			n.state = 'running';
			if (!full) say(`helper ${node.id} started`);
			const at = now();
			const r = await tryOnce(node, text);
			n.ms = now() - at;
			give();
			if (r.ok) {
				n.text = String(r.text ?? '');
				kept?.write(key, keeps, { id: node.id, text: n.text, ms: n.ms, at: new Date(now()).toISOString() });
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
			return verdict(byId.keys()) ?? { ok: true };
		},
		async stop() {
			own.abort();
			await until(idle);
		},
		list: () => nodes.map(n => ({ id: n.node.id, state: n.state === 'pending' || n.state === 'queued' ? 'not started' : n.state, ms: n.ms, ...(n.node.optional && { optional: true }), ...(n.reason && { reason: n.reason }) })),
	};
}
