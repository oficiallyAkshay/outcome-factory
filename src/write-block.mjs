// The write block: the rules that decide whether one request of a run's tab may leave the worker's browser. Pure: no browser, no socket,
// no clock. The guard in src/write-guard.mjs feeds it each request; the cookie import asks it which sites to leave out.
//
// A request is refused unless a rule below lets it through. A GET that changes data cannot be told apart from a read (the sign-out
// addresses are the one named case: list them in an app's `reads` only when a run must keep the login alive, never otherwise).

// Kinds of site that no ticket can name, each with well-known public domains. A suffix covers the domain and every sub-domain.
// The settings can only add to this list (`refusedSites`), never take from it.
export const REFUSED_KINDS = {
  bank: ['chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'capitalone.com', 'usbank.com', 'hsbc.com', 'barclays.co.uk', 'lloydsbank.com', 'natwest.com', 'santander.com', 'ally.com', 'discover.com', 'americanexpress.com', 'td.com', 'pnc.com', 'schwab.com', 'icicibank.com', 'hdfcbank.com', 'sbi.co.in', 'axisbank.com', 'kotak.com'],
  broker: ['fidelity.com', 'vanguard.com', 'etrade.com', 'robinhood.com', 'interactivebrokers.com', 'tdameritrade.com', 'webull.com', 'zerodha.com', 'groww.in', 'upstox.com', 'trading212.com'],
  crypto: ['coinbase.com', 'binance.com', 'kraken.com', 'gemini.com', 'bitstamp.net', 'crypto.com', 'okx.com', 'bybit.com', 'kucoin.com', 'metamask.io', 'ledger.com', 'blockchain.com'],
  payment: ['paypal.com', 'stripe.com', 'venmo.com', 'cash.app', 'wise.com', 'revolut.com', 'squareup.com', 'adyen.com', 'razorpay.com', 'paytm.com', 'checkout.com', 'zellepay.com'],
  tax: ['irs.gov', 'hmrc.gov.uk', 'incometax.gov.in', 'canada.ca', 'ato.gov.au', 'turbotax.com', 'hrblock.com', 'taxact.com'],
};

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const READ = new Set(['GET', 'HEAD', 'OPTIONS']);

const parse = url => { try { return new URL(String(url)); } catch { return null; } };
const portOf = u => (u.port ? Number(u.port) : { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 }[u.protocol] ?? null);
const hostOf = u => u.hostname.toLowerCase().replace(/\.$/, '');
const bare = h => String(h).toLowerCase().replace(/^\*?\./, '');

// An entry of a host list is `host` (any port) or `host:port`.
function hostMatches(entry, u) {
  const m = /^(.*?)(?::(\d+))?$/.exec(String(entry));
  const e = bare(m[1]);
  const h = hostOf(u);
  if (!(h === e || h.endsWith(`.${e}`))) return false;
  return !m[2] || Number(m[2]) === portOf(u);
}

// `*` in a path stands for one part of it (never a `/`). A query is not part of a path.
export function pathMatches(pattern, path) {
  const re = new RegExp(`^${String(pattern).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}/?$`);
  return re.test(String(path).replace(/\/$/, '') || '/') || re.test(path);
}

// The kind of refused site a host belongs to, or null. `extra` is { kind: [domain...] } or [domain...] from the settings.
export function refusedKind(host, extra = []) {
  const u = host instanceof URL ? host : parse(/^[a-z][a-z0-9+.-]*:/i.test(host) ? host : `https://${host}`);
  if (!u) return null;
  for (const [kind, list] of Object.entries(REFUSED_KINDS)) if (list.some(d => hostMatches(d, u))) return kind;
  const more = Array.isArray(extra) ? { site: extra } : (extra ?? {});
  for (const [kind, list] of Object.entries(more)) if ((list ?? []).some(d => hostMatches(d, u))) return kind;
  return null;
}

// The cookies a worker browser may hold: those of a refused kind of site are left out.
export const keepCookie = (cookie, extra = []) => !refusedKind(String(cookie.domain ?? '').replace(/^\./, ''), extra);

// The app a URL belongs to: the first of `apps` ({ name: { hosts: ['example.com', '127.0.0.1:4000'], ... } }) whose host matches.
export function appOf(url, apps = {}) {
  const u = url instanceof URL ? url : parse(url);
  if (!u) return null;
  for (const [name, a] of Object.entries(apps)) if ((a.hosts ?? []).some(h => hostMatches(h, u))) return name;
  return null;
}

// The id of an item an app made: a short word with no star, slash or space, so it can stand in a path pattern.
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
// The field of a made answer that holds the new id: `field` is a dotted name ("item.id"). The answer is JSON text or an object. null when it holds none.
export function idFrom(body, field) {
  let v = body;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  for (const k of String(field ?? 'id').split('.')) { if (v == null || typeof v !== 'object') return null; v = v[k]; }
  return (typeof v === 'string' || typeof v === 'number') && SAFE_ID.test(String(v)) ? String(v) : null;
}
// A path of the settings with `{id}` set to the one id the run made. null while the run made none.
export const ownPath = (pattern, id) => (id == null || !SAFE_ID.test(String(id)) ? null : String(pattern).replace(/\{id\}/g, id));

const listed = (rules, method, path) => (rules ?? []).some(r => (r.method ? String(r.method).toUpperCase() === method : true) && pathMatches(r.path ?? '*', path));

/**
 * One request. `req`: { method, url }. `policy`:
 *   engine:       [{ host, port }]   the engine's own addresses (a change to one is refused like a change to any live app)
 *   debugPorts:   [number]           the worker browser's debugging port (every request refused)
 *   apps:         { name: { hosts: [..], reads: [{ method, path }], keepAlive: [{ method, path }], wsReads: bool } }
 *                 (`signIn: true` lets every request to those hosts out: only the engine's own sign-in tab gets it, src/keeper.mjs)
 *   changes:      [{ app, method, path, times }]  the ticket's named changes
 *   own:          (app) => { made, id }  what the run made of the app's `ownItem` (see below)
 *   used:         (index) => number  how many times change `index` went out for this ticket; null when that cannot be read
 *   refusedSites: { kind: [domain] } | [domain]   added to the shipped list
 * An app may name `ownItem: { make: { method, path }, idField, changes: [{ method, path }], remove: { method, path } }`: the make request goes
 * out once for each run (`own: 'make'`; the caller keeps the id of the answer), and the changes go out for that id only (`{id}` in a path).
 * An app may list `pretend: [{ method, path, status, body }]`: such a change never leaves; it gets `pretend` ({ status, body }) as its answer.
 * Returns { allow, why, kind?, app?, change?, own?, pretend? }. `change` is the index of the named change this request uses; the caller counts it.
 */
export function decide(req, policy = {}) {
  const method = String(req.method ?? 'GET').toUpperCase();
  const u = parse(req.url);
  if (!u) return { allow: false, why: 'its address does not read' };
  const shown = `${method} ${u.protocol}//${u.host}${u.pathname}`; // never the query, a body or a cookie
  if (['data:', 'blob:', 'about:', 'filesystem:', 'file:'].includes(u.protocol)) return { allow: true, why: 'on this machine' };
  const ws = u.protocol === 'ws:' || u.protocol === 'wss:';
  if (!ws && u.protocol !== 'http:' && u.protocol !== 'https:') return { allow: false, why: `${shown}: not a web address` };
  const local = LOCAL.has(hostOf(u));
  if (local && (policy.debugPorts ?? []).includes(portOf(u))) return { allow: false, why: `${shown}: the worker browser's debugging port`, kind: 'debug' };
  const kind = refusedKind(u, policy.refusedSites);
  if (kind) return { allow: false, why: `${shown}: a ${kind === 'site' ? 'refused' : kind} site, never named on a ticket`, kind };
  const apps = policy.apps ?? {};
  const app = appOf(u, apps);
  const engine = (policy.engine ?? []).some(e => (e.host ? hostMatches(e.port ? `${e.host}:${e.port}` : e.host, u) : false));
  const path = u.pathname;
  if (ws) {
    if (app && apps[app].wsReads) return { allow: true, app, why: 'a web socket the settings say only reads' };
    if (local && !app && !engine) return { allow: true, why: 'on this machine' };
    return { allow: false, why: `${shown}: a web socket to a live app (its messages cannot be checked); the settings may say the app only reads over it`, app };
  }
  if (READ.has(method)) return { allow: true, app: app ?? undefined, why: 'a read' };
  if (app && apps[app].signIn) return { allow: true, app, why: 'the engine signs in on this host' };
  if (local && !app && !engine) return { allow: true, why: 'on this machine' };
  const item = app ? apps[app].ownItem : null;
  const pretend = app ? (apps[app].pretend ?? []).find(r => (r.method ? String(r.method).toUpperCase() === method : true) && pathMatches(r.path ?? '*', path)) : null;
  if (pretend) return { allow: false, app, pretend: { status: pretend.status ?? 200, body: pretend.body ?? '{}' }, why: `${shown}: a change the settings pretend; it never leaves the browser` };
  if (item) {
    const own = policy.own?.(app) ?? { made: false, id: null };
    if (item.make && String(item.make.method).toUpperCase() === method && pathMatches(item.make.path, path)) {
      if (!own.made) return { allow: true, app, own: 'make', why: 'the request that makes the run\'s own item' };
      return { allow: false, app, why: `${shown}: the run made its own item already; it makes one` };
    }
    for (const c of item.changes ?? []) {
      const at = ownPath(c.path, own.id);
      if (at && String(c.method).toUpperCase() === method && pathMatches(at, path)) return { allow: true, app, own: 'change', why: 'a change of the run\'s own item' };
    }
  }
  if (app && (listed(apps[app].reads, method, path) || listed(apps[app].keepAlive, method, path))) return { allow: true, app, why: 'the settings list it as a read or as keeping the login alive' };
  const changes = policy.changes ?? [];
  for (const [i, c] of changes.entries()) {
    if (!(app && c.app === app && String(c.method).toUpperCase() === method && pathMatches(c.path, path))) continue;
    const used = policy.used ? policy.used(i) : 0;
    if (c.times != null && used === null) return { allow: false, app, why: `${shown}: how often the change was sent for the ticket cannot be read, so it is not sent` };
    if (c.times != null && used >= c.times) return { allow: false, app, why: `${shown}: the change was sent ${Math.min(used, c.times)} of ${c.times} times; look in the app for the result`, spent: true };
    return { allow: true, app, change: i, why: 'a change the ticket names' };
  }
  const where = app ?? (engine ? 'the engine' : 'a live app');
  const hint = method === 'POST' ? `; when this POST only reads, add it to the reads of ${app ?? 'the app'} in the settings` : '';
  return { allow: false, app: app ?? undefined, why: `${shown}: a change to ${where} that the ticket does not name${hint}` };
}

// The URL patterns for Network.setBlockedURLs: a web socket is not seen by Fetch, so the browser itself blocks every ws:// and wss://
// address except those the rules let through (this machine; an app that only reads). Patterns are tried in order.
export function socketPatterns(policy = {}) {
  const out = [];
  const add = (urlPattern, block) => out.push({ urlPattern, block });
  for (const p of policy.debugPorts ?? []) for (const s of ['ws', 'wss']) for (const h of ['127.0.0.1', 'localhost']) add(`${s}://${h}:${p}/*`, true);
  for (const e of policy.engine ?? []) for (const s of ['ws', 'wss']) add(`${s}://${e.host}${e.port ? `:${e.port}` : ''}/*`, true);
  for (const [, a] of Object.entries(policy.apps ?? {})) for (const h of a.hosts ?? []) for (const s of ['ws', 'wss']) { add(`${s}://${h}/*`, !a.wsReads); if (!/:\d+$/.test(h)) add(`${s}://*.${h}/*`, !a.wsReads); }
  for (const s of ['ws', 'wss']) for (const h of ['127.0.0.1', 'localhost']) add(`${s}://${h}:*/*`, false);
  for (const s of ['ws', 'wss']) add(`${s}://*`, true);
  return out;
}

// A beacon is sent as an ordinary request the guard can hold, because the browser's own keep-alive path may not pass through Fetch.
// A web socket is neither seen by Fetch nor stopped by every Chrome's blocked-URL list, so each document and worker also gets this script before
// any page script runs: it replaces `WebSocket` with a version that throws for an address the patterns above block. The property cannot be
// changed or deleted by the page.
export function socketGuardScript(policy = {}) {
  const rules = socketPatterns(policy).map(p => [p.urlPattern.replace(/[.+?^${}()|\\]/g, '\\$&').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\*/g, '.*'), p.block]);
  return `(() => { const N = globalThis.WebSocket; if (!N || N.__guarded) return;
const rules = ${JSON.stringify(rules)}.map(([re, block]) => [new RegExp('^' + re + '$'), block]);
const blocked = url => { let u; try { u = new URL(String(url), globalThis.location?.href); } catch { return true; } const s = u.protocol + '//' + u.host + u.pathname + u.search;
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return u.protocol === 'http:' || u.protocol === 'https:' ? blocked(u.href.replace(/^http/, 'ws')) : true;
  for (const [re, block] of rules) if (re.test(s)) return block; return true; };
const G = function WebSocket(url, protocols) { if (!new.target) return N(url, protocols); if (blocked(url)) throw new DOMException('refused: a web socket to a live app', 'SecurityError'); return Reflect.construct(N, protocols === undefined ? [url] : [url, protocols], new.target); };
G.prototype = N.prototype; for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) G[k] = N[k]; Object.defineProperty(G, '__guarded', { value: true });
Object.defineProperty(globalThis, 'WebSocket', { value: G, writable: false, configurable: false });
const nav = globalThis.navigator; const B = nav && nav.sendBeacon;
if (B && !B.__guarded) { const sendBeacon = function sendBeacon(url, data) { try { fetch(url, { method: 'POST', body: data, mode: 'no-cors', credentials: 'include' }).catch(() => {}); return true; } catch { return false; } };
  Object.defineProperty(sendBeacon, '__guarded', { value: true }); try { Object.defineProperty(Object.getPrototypeOf(nav), 'sendBeacon', { value: sendBeacon, writable: false, configurable: false }); } catch {} } })();`;
}

// The script goes into the page itself, at its response, before the document is made: a Page command of a target that has not run answers
// only after the document exists, which is too late for the page's first script. These two keep that honest.
// Puts a <script> after the doctype (never before it: that would change the page's mode), at the start of <head>, else <html>, else the top.
export function injectHtml(html, source) {
  const tag = `<script>${source}</script>`;
  const text = String(html);
  const at = /<head(?:\s[^>]*)?>/i.exec(text) ?? /<html(?:\s[^>]*)?>/i.exec(text);
  if (at) return text.slice(0, at.index + at[0].length) + tag + text.slice(at.index + at[0].length);
  const doc = /^\s*<!doctype[^>]*>/i.exec(text);
  return doc ? text.slice(0, doc[0].length) + tag + text.slice(doc[0].length) : tag + text;
}

// The value of a content-security-policy header with the hash of `source` allowed as an inline script, so a page that forbids inline scripts
// still runs the guard. A directive that allows 'unsafe-inline' and holds no nonce or hash is left alone: a hash would turn that off.
export function cspAllow(value, hash) {
  const parts = String(value).split(';');
  const nameOf = part => (part.trim().split(/\s+/)[0] ?? '').toLowerCase();
  const names = parts.map(nameOf);
  const target = names.includes('script-src-elem') || names.includes('script-src') ? /^script-src(?:-elem)?$/ : /^default-src$/;
  return parts.map(part => {
    if (!target.test(nameOf(part))) return part;
    const tokens = part.trim().split(/\s+/).slice(1);
    if (tokens.includes("'unsafe-inline'") && !tokens.some(t => /^'(?:nonce|sha\d+)-/.test(t))) return part;
    return `${part.trim()} '${hash}'`;
  }).join(';');
}

// One refusal as it is told to the run and written on the ticket: method and address, never a query, a body or a cookie.
export const refusalText = d => `refused: ${d.why}`;

// --- The counts of named changes, kept for the ticket (not the step), so a step that starts again never sends a change twice. -------
export class ChangeCounts {
  constructor(initial = {}) { this.n = { ...initial }; }
  get(ticket, i) { return this.n[`${ticket}#${i}`] ?? 0; }
  take(ticket, i) { return (this.n[`${ticket}#${i}`] = this.get(ticket, i) + 1); }
  snapshot() { return { ...this.n }; }
}

// One ticket at a time may hold changes for an app. `holders`: [{ ticket, apps: [name] }] of the tickets that hold changes now.
// Returns the id of the ticket that must finish first, or null.
export function appBlocker(ticket, apps, holders = []) {
  for (const h of holders) if (h.ticket !== ticket && (h.apps ?? []).some(a => apps.includes(a))) return h.ticket;
  return null;
}
export const appWhy = (blocker, apps) => `${blocker} holds changes for ${apps.join(', ')}; one ticket at a time may hold changes for an app`;

// The requests a Sign in with Google needs, and only while it runs (src/google-sign-in.mjs): Google's sign-in host with its static files, and the
// app's own hosts. A refused kind of site stays refused. `appHosts`: the hosts of the app. Pure.
export const GOOGLE_SIGN_IN_HOSTS = ['accounts.google.com', 'ssl.gstatic.com', 'www.gstatic.com', 'fonts.gstatic.com', 'fonts.googleapis.com'];
export function decideGoogleSignIn(req, { appHosts = [], refusedSites = [] } = {}) {
  const u = parse(req.url);
  if (!u) return { allow: false, why: 'its address does not read' };
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return { allow: true, why: 'on this machine' };
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { allow: false, why: 'not a web address' };
  const kind = refusedKind(u, refusedSites);
  if (kind) return { allow: false, kind, why: `a ${kind} site, never part of a sign-in` };
  if (GOOGLE_SIGN_IN_HOSTS.some(h => hostMatches(h, u)) || appHosts.some(h => hostMatches(h, u))) return { allow: true, why: 'the sign-in with Google' };
  return { allow: false, why: `${u.host}: not Google's sign-in host or the app` };
}
