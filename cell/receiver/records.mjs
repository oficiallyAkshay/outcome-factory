// A Railway cell's Pool Shark job records go to the engine's receiver (port 7422) when a job ends, so they are off the cell before
// the engine removes it. A failed send is logged with the cell id and its first error line, and never holds the job or the cell.
import fs from 'node:fs';
import path from 'node:path';

export const RECORDS_PORT = 7422;

// CELL_POOLSHARK_ADDRESS, else the host of the engine address the cell already gets (CELL_ENGINE_ADDRESS) on the receiver's port.
export function addressOf(env) {
	if (env?.CELL_POOLSHARK_ADDRESS) return env.CELL_POOLSHARK_ADDRESS.replace(/\/$/, '');
	const engine = env?.CELL_ENGINE_ADDRESS;
	if (!engine) return null;
	return `http://${new URL(/^\w+:\/\//.test(engine) ? engine : `http://${engine}`).hostname}:${RECORDS_PORT}`;
}

// The cell id is the Railway service id. A machine that is no Railway cell has none, and sends nothing here.
export const cellIdOf = env => env?.RAILWAY_SERVICE_ID || null;

// What the cell sends, as it is set: false when the address or the token is missing.
export const recordsSet = env => !!(addressOf(env) && env?.CELL_ENGINE_TOKEN && cellIdOf(env));

// The branches each job pushed, by its caller: one line of pushed.jsonl for each job that pushed. A record takes the union for its caller.
export function notePushed(stateDir, caller, branches) {
	const list = (branches ?? []).filter(b => typeof b === 'string' && b);
	if (!list.length) return;
	try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(path.join(stateDir, 'pushed.jsonl'), `${JSON.stringify({ caller, branches: list })}\n`); } catch { /* the record then says it pushed none */ }
}
function pushedBy(stateDir) {
	const by = new Map();
	let text = '';
	try { text = fs.readFileSync(path.join(stateDir, 'pushed.jsonl'), 'utf8'); } catch { /* none pushed */ }
	for (const l of text.split('\n')) {
		try { const d = JSON.parse(l); if (typeof d?.caller === 'string' && Array.isArray(d.branches)) by.set(d.caller, [...new Set([...(by.get(d.caller) ?? []), ...d.branches])]); } catch { /* not a line */ }
	}
	return by;
}

export function linesOf(stateDir, place, machine) {
	const pushed = pushedBy(stateDir);
	let files = [];
	try { files = fs.readdirSync(stateDir).filter(f => /^runs-.*\.jsonl$/.test(f)); } catch { /* no records yet */ }
	const out = [];
	for (const f of files) for (const l of fs.readFileSync(path.join(stateDir, f), 'utf8').split('\n')) {
		try { const d = JSON.parse(l); if (d && typeof d.caller === 'string') out.push(JSON.stringify({ ...d, cost: d.cost ?? d.cost_usd ?? d.costUsd ?? null, pushed: pushed.get(d.caller) ?? [], place, machine })); } catch { /* not a record */ }
	}
	return out.join('\n');
}

// Sends the records. Returns { sent: true } or { sent: false, why }; never throws.
export async function sendRecords({ env, stateDir, fetchFn = fetch, log = () => {} }) {
	const cell = cellIdOf(env);
	if (!recordsSet(env)) return { sent: false, why: 'not set' };
	try {
		const res = await fetchFn(`${addressOf(env)}/poolshark/records/railway/${encodeURIComponent(cell)}`, { method: 'POST', headers: { authorization: `Bearer ${env.CELL_ENGINE_TOKEN}`, 'content-type': 'text/plain' }, body: `${linesOf(stateDir, 'railway', cell)}\n`, signal: AbortSignal.timeout(60_000) });
		if (!res.ok) throw new Error(`the receiver answered ${res.status}`);
		return { sent: true };
	} catch (e) {
		const why = String(e?.message ?? e).split('\n')[0].replaceAll(env.CELL_ENGINE_TOKEN, '[token]').slice(0, 200);
		log(`pool shark records of cell ${cell} not sent: ${why}`);
		return { sent: false, why };
	}
}
