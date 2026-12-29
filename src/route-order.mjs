// One record for each start and each go-on: the place it took and the places that had a free slot that could host it. The order of
// places is ROUTE_ORDER (src/place.mjs seats): the Production Mac, then Railway, then this Mac. Nothing reads the records to decide;
// `outcome-factory slots check --route-order --hours <n>` prints the count of skips: records that took a place while an earlier one
// in the order could have hosted it.
import { ROUTE_ORDER } from './place.mjs';

// kind: 'start' or 'go-on'. took: 'remote', 'burst' or 'local'. could: the places with a free slot that could host the run.
export function recordRoute(db, { run, ticket, kind, took, could }) {
  return db.routeStart({ run, ticket, kind, took, could: JSON.stringify(could ?? []) });
}

// A record is a skip when a place earlier in the order than the one it took was among those that could host it.
export const skipped = row => { const could = JSON.parse(row.could || '[]'), at = ROUTE_ORDER.indexOf(row.took); return could.some(k => ROUTE_ORDER.indexOf(k) < at); };

// The skips among the records of the last `hours` hours.
export const routeSkips = (db, hours) => db.routeRows(hours).filter(skipped).length;

// The skips that took this Mac: starts and go-ons on this Mac while an earlier place could have hosted them. `slots check --here-only`.
export const hereSkips = (db, hours) => db.routeRows(hours).filter(r => r.took === 'local' && skipped(r)).length;
