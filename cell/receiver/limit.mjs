// The turn a cell job's GitHub write takes from the engine's limiter (src/limiter.mjs), asked over the engine's two routes
// (POST /api/limiter/turn and /settle) with the job's own narrow token. Only node built-ins: a cell holds no engine code.
// The engine's copy for its own machine is agentLimit in adapters/agent/gh-shim.mjs; both give the guard (outgoing.mjs) the same shape.
const URL_VAR = 'OF_LIMITER_URL', TOKEN_VAR = 'OF_LIMITER_TOKEN';
const sleepFor = ms => new Promise(r => setTimeout(r, ms));

/** The kind of write a command is, as the limiter keys its pace: pr.new, pr.merge, git.push, else <top>.<sub>. */
export function kindOf(tool, args) {
	if (tool === 'git') return 'git.push';
	const [top, sub] = args;
	if (top === 'pr' && sub === 'create') return 'pr.new';
	if (top === 'pr' && sub === 'merge') return 'pr.merge';
	return top === 'api' ? 'api.write' : `${top}.${sub ?? 'write'}`.replace(/[^\w.]/g, '');
}

async function ask(fetch, env, route, body) {
	const r = await fetch(`${env[URL_VAR].replace(/\/+$/, '')}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env[TOKEN_VAR]}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
	if (r.status === 401) throw Object.assign(new Error('the engine refused the limiter token'), { fatal: true });
	if (!r.ok) throw new Error(`the engine answered ${r.status}`);
	return r.json();
}

/** limit for guard(): { kind, take(kind, key) -> the reason to refuse or null, settle(kind, key, { code, err }) }. */
// enabled: the guard's settings file (out-guard.mjs, limiterOn), never a variable of the session. false (the config's `limiter.enabled`):
// a write with no address goes on, a write whose limiter cannot be reached or refuses the token goes on at once, and a wait the limiter asks for holds.
export function cellLimit(env = process.env, { fetch = globalThis.fetch, sleep = sleepFor, say = t => process.stderr.write(`${t}\n`), enabled = true } = {}) {
	return {
		kind: kindOf,
		take: async (kind, key) => {
			if (!env[URL_VAR] || !env[TOKEN_VAR]) return !enabled ? null : `GitHub write ${kind} did not take a turn from the limiter (no ${URL_VAR} or ${TOKEN_VAR} in this session's environment), so it was not sent`;
			let told = false, tries = 0;
			for (;;) {
				let go;
				try { go = await ask(fetch, env, '/api/limiter/turn', { kind, key }); }
				catch (e) {
					if (!enabled) return null;
					if (e.fatal) return `GitHub write ${kind} did not take a turn from the limiter: the engine refused the limiter token`;
					if (!told) say(`GitHub write ${kind} waits for the limiter: it cannot be reached (${String(e.message).slice(0, 200)}); it goes out when the limiter is back`);
					told = true; await sleep(Math.min(300_000, 10_000 * 2 ** Math.min(tries++, 5))); continue;
				}
				tries = 0;
				if (go.go) return null;
				say(`GitHub write ${kind} waits for its turn from the limiter: ${go.error ?? 'the next try is later'}`);
				told = true; await sleep(Math.max(1000, Math.min(go.at ? go.at - Date.now() : 10_000, 60_000)));
			}
		},
		settle: async (kind, key, out) => {
			if (!enabled && (!env[URL_VAR] || !env[TOKEN_VAR])) return;
			for (let i = 0; i < 6; i++) {
				try { await ask(fetch, env, '/api/limiter/settle', { kind, key, error: out.code === 0 ? null : String(out.err ?? '').slice(-2000) || `exit ${out.code}` }); return; }
				catch (e) { if (e.fatal || !enabled) return; await sleep(10_000); }
			}
		},
	};
}
