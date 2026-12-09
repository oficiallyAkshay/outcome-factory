// The two questions the tests ask of a ticket: ready to start, and why not. Both read the router's one hold reason.
import { explainer, holdReason } from '../../src/router.mjs';

export const isReady = (db, t) => holdReason(db, t) === null;
export const explain = (db, id, L, opts) => { const t = db.ticket(id); return t ? explainer(db, L, opts)(t) : `no ticket ${id}`; };
