// Before the engine removes a Railway cell, it reads the cell's Pool Shark job records from the cell's own route (the cell's public
// address, CELL_TOKEN) and posts them to the receiver on this machine, which stores them under the cell id with place railway. A failed
// read or post is logged with the cell id and its first error line and never holds the removal.
export const LOCAL_RECEIVER = 'http://127.0.0.1:7422';

const firstLine = (e, secrets) => secrets.filter(Boolean).reduce((t, s) => t.replaceAll(s, '[token]'), String(e?.message ?? e).split('\n')[0]).slice(0, 200);

// cell: { id, url }. cellToken / engineToken: async () => the secret. Returns { sent, count } or { sent: false, why }; never throws.
export function recordsRescue({ cellToken, engineToken, fetchFn = fetch, receiver = LOCAL_RECEIVER, say = () => {} }) {
	return async cell => {
		let ct = null, et = null;
		try {
			if (!cell?.url) throw new Error('the cell has no address');
			ct = await cellToken(); et = await engineToken();
			if (!ct || !et) throw new Error('a token is not set');
			const read = await fetchFn(`${cell.url.replace(/\/$/, '')}/poolshark/records`, { headers: { authorization: `Bearer ${ct}`, 'x-protocol-version': '1' }, signal: AbortSignal.timeout(30_000) });
			if (!read.ok) throw new Error(`the cell answered ${read.status}`);
			const text = String((await read.json())?.records ?? '');
			const post = await fetchFn(`${receiver.replace(/\/$/, '')}/poolshark/records/railway/${encodeURIComponent(cell.id)}`, { method: 'POST', headers: { authorization: `Bearer ${et}`, 'content-type': 'text/plain' }, body: `${text}\n`, signal: AbortSignal.timeout(30_000) });
			if (!post.ok) throw new Error(`the receiver answered ${post.status}`);
			return { sent: true, count: text ? text.split('\n').length : 0 };
		} catch (e) {
			const why = firstLine(e, [ct, et]);
			say(`pool shark records of cell ${cell?.id} not fetched: ${why}`);
			return { sent: false, why };
		}
	};
}

// After Railway confirms a cell is gone, its removal is recorded beside its job records: one line, event 'removed', the cell id, why and when.
// A fault is logged with the cell id and never holds anything. Returns { sent } or { sent: false, why }; never throws.
export function removalRecord({ engineToken, fetchFn = fetch, receiver = LOCAL_RECEIVER, say = () => {} }) {
	return async (cell, at = Date.now()) => {
		let et = null;
		try {
			et = await engineToken();
			if (!et) throw new Error('a token is not set');
			const line = JSON.stringify({ event: 'removed', cell: cell.id, why: cell.why ?? null, removedAt: at, place: 'railway', machine: cell.id });
			const post = await fetchFn(`${receiver.replace(/\/$/, '')}/poolshark/records/railway/${encodeURIComponent(cell.id)}`, { method: 'POST', headers: { authorization: `Bearer ${et}`, 'content-type': 'text/plain' }, body: `${line}\n`, signal: AbortSignal.timeout(30_000) });
			if (!post.ok) throw new Error(`the receiver answered ${post.status}`);
			return { sent: true };
		} catch (e) {
			const why = firstLine(e, [et]);
			say(`removal of cell ${cell?.id} not recorded: ${why}`);
			return { sent: false, why };
		}
	};
}

// The engine's own wiring: the cell token as the job calls read it (adapters/agent/remote.mjs cellRunner) and this engine's owner token.
import { cellRunner } from './remote.mjs';
import { ownerToken } from '../../src/claim.mjs';
export function cellRescue(burst, vaults, reader, say) {
	const runner = cellRunner({ burst, vaults, reader });
	return recordsRescue({ cellToken: async () => (await runner({ cmd: [] }, null)).env?.CELL_TOKEN, engineToken: async () => ownerToken(), say });
}
export function cellRemoval(say) { return removalRecord({ engineToken: async () => ownerToken(), say }); }
