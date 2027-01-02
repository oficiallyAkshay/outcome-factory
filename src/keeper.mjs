// The keeper: one small process for one worker browser. It holds the DevTools connection, the relay and the table of which run owns
// which tab, and it takes the engine's few orders (a run starts or ends, set these cookies, are the tabs owned) on a control port
// that needs the record's token. The engine finds it through the record file. Runs live in job processes that outlast an update restart
// of the engine, so the keeper does too: it carries no job tag. When it ends, the worker's browser is ended with it.
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, chmodSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeInside, filesIn, seenOf } from './browser-cleanup.mjs';
import { execFileSync } from 'node:child_process';
import { openLink } from './cdp-link.mjs';
import { Registry, ENGINE } from './tab-owners.mjs';
import { sleep } from './time.mjs';
import { startRelay, DESKTOP } from './tab-relay.mjs';
import { startGuard } from './write-guard.mjs';
import { ChangeCounts, keepCookie, idFrom } from './write-block.mjs';
import { OwnItems } from './own-item.mjs';
import { startPlant, plantPolicy, runPlant, nextRoute } from './write-plant.mjs';
import { alive } from './proc-start.mjs';

// The version of a keeper is the hash of this file: an update that changes it makes every older keeper "of another version" (src/signed-in-browser.mjs ensureKeeper).
export const KEEPER_VERSION = (() => { try { return createHash('sha1').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12); } catch { return 'unknown'; } })();

const psOf = pid => { try { return String(execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })); } catch { return ''; } };

// The named changes one ticket has sent, in a file that every job of the machine reads (`browser-changes/<ticket>.jsonl` in the state folder).
// A send is one line appended before the request goes out, and the line's place among those of the same change says whether it is within
// `times`: two jobs at the same moment cannot both send it, and a keeper that is killed leaves no lock behind.
export class FileCounts {
  constructor(file) { this.file = file; }
  #sent(change) {
    let text;
    try { text = readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const rows = text.split('\n').filter(Boolean).map(l => JSON.parse(l));
    if (!rows.every(r => typeof r?.change === 'string')) throw new Error('not a count line');
    return rows.filter(r => r.change === change);
  }
  // How often it was sent; null when the file does not read, which refuses the change.
  get(change) { try { return this.#sent(change).length; } catch { return null; } }
  // Writes this send down; true when it may go out.
  take(change, times) {
    try {
      this.#sent(change); // nothing is added to a file that does not read
      mkdirSync(dirname(this.file), { recursive: true });
      const id = randomBytes(8).toString('hex');
      appendFileSync(this.file, `${JSON.stringify({ change, id })}\n`, { mode: 0o600 });
      const at = this.#sent(change).findIndex(r => r.id === id);
      return at >= 0 && at < times;
    } catch { return false; }
  }
}
const changeKey = c => `${c.app} ${String(c.method).toUpperCase()} ${c.path}`;

// opts: { ws, http, record, chromePid, dir, token, relayPort, items, counts }. `counts`: the file of the named changes sent for the job's ticket. `relayPort`: the port the relay must take (a job's browser that
// starts again keeps its address). `items`: the file of the items runs made, when it is not in `dir`. Resolves { control, relay, stop, registry } once both servers listen.
export async function startKeeper({ ws, http, record = null, chromePid = null, dir = null, downloads = null, token = randomBytes(16).toString('hex'), exit = () => {}, WebSocketImpl, fetchImpl = fetch, relayPort = 0, items = null, counts: countsFile = null } = {}) {
  const link = await openLink(ws, { WebSocketImpl });
  const registry = new Registry(), keys = new Map(); // key -> runId
  const sized = async targetId => {
    try { const { windowId } = await link.send('Browser.getWindowForTarget', { targetId }); await link.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', ...DESKTOP } }); } catch {}
  };
  link.on('Target.targetCreated', ({ targetInfo: i }) => { if (i?.type === 'page' && registry.learn(i)) sized(i.targetId); });
  link.on('Target.targetDestroyed', ({ targetId }) => registry.forget(targetId));
  const seen = new Map(); // runId -> Map(host -> { url }) the pages its tabs loaded
  link.on('Target.targetInfoChanged', ({ targetInfo: i }) => { const r = i?.type === 'page' ? registry.ownerOf(i.targetId) : null; if (r) seenOf(seen, r, i.url); });
  // Downloads of a tab go to its run's folder: the browser saves each file under a staging name, and the event that names its frame
  // (the tab's id) says whose it is.
  const going = new Map(); // guid -> { runId, name }
  link.on('Browser.downloadWillBegin', ({ guid, frameId, suggestedFilename }) => { const runId = registry.ownerOf(frameId); if (runId && downloads) going.set(guid, { runId, name: String(suggestedFilename || guid).replace(/[^\w. -]/g, '_').slice(0, 100) || 'file' }); });
  link.on('Browser.downloadProgress', ({ guid, state }) => {
    const d = going.get(guid); if (!d || state === 'inProgress') return;
    going.delete(guid);
    if (state !== 'completed') return;
    try { const to = join(downloads, d.runId); mkdirSync(to, { recursive: true }); renameSync(join(downloads, '.incoming', guid), join(to, d.name)); } catch {}
  });
  if (downloads) { try { mkdirSync(join(downloads, '.incoming'), { recursive: true }); await link.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: join(downloads, '.incoming'), eventsEnabled: true }); } catch {} }
  await link.follow();
  // The write block: every request of every target passes the guard on this connection. A target the guard cannot be set on is closed, and
  // a guard that cannot hold ends the browser with the keeper, so nothing can go out without it.
  let lastPlant = null;
  const policies = new Map(); // runId -> { ticket, apps, engine, changes, refusedSites }
  const counts = new ChangeCounts(), refused = new Map(); // runId -> [text]
  const tally = countsFile ? new FileCounts(countsFile) : null; // outlasts this keeper: the next job of the ticket reads it
  const tell = (runId, text) => { const list = refused.get(runId) ?? refused.set(runId, []).get(runId); if (!list.includes(text)) list.push(text); };
  const debugPort = Number(new URL(http).port);
  const own = new OwnItems({ file: items ?? (dir ? join(dir, 'own-items.json') : null) }), madeNow = new Set(); // `runId|app` of each own item a run began to make
  // The same in a file beside the items, for a job's own browser: a keeper that starts again reads it, so the make request goes out once
  // for the job. The file goes with the job's folder, so a step that starts again makes its item anew (the engine removed the first one).
  const makes = items ? new FileCounts(join(dirname(items), 'own-made.jsonl')) : null, makeKey = (runId, app) => `${runId} ${app}`;
  const made = (runId, app) => madeNow.has(`${runId}|${app}`) || (makes?.get(makeKey(runId, app)) ?? 0) > 0;
  let removal = null; // while an item is removed: { policy }
  let plant = null; // while a planted look runs: { policy, refusals: [text] }
  let signing = null; // while the engine signs an app in (src/sign-in-live.mjs): the rules of its own tabs
  const basePolicy = { debugPorts: [debugPort] };
  const policyFor = runId => {
    if (!runId || runId === ENGINE) return removal ? removal.policy : plant ? plant.policy : signing ?? basePolicy;
    const p = policies.get(runId) ?? {};
    return { ...p, debugPorts: [debugPort], own: app => ({ made: made(runId, app), id: own.of(runId, app).id }), used: i => (tally && p.changes?.[i]?.times != null ? tally.get(changeKey(p.changes[i])) : counts.get(p.ticket ?? runId, i)) };
  };
  let guardFault = null;
  const guard = await startGuard(link, {
    policyFor, runOf: t => registry.ownerOf(t),
    onRefuse: ({ runId, text }) => {
      if (!runId || runId === ENGINE) { plant?.refusals.push(text); return; }
      tell(runId, text);
    },
    onMade: ({ runId, app, body }) => {
      const p = policies.get(runId), item = p?.apps?.[app]?.ownItem, id = item ? idFrom(body, item.idField ?? 'id') : null;
      if (id) own.record({ runId, app, id, address: p.apps[app].address ?? null, remove: item.remove ?? null });
    },
    onSent: ({ runId, change, own: what, app }) => {
      if (what === 'make') {
        madeNow.add(`${runId}|${app}`);
        if (!makes || makes.take(makeKey(runId, app), 1)) return;
        const text = `refused: the request that makes the run's own item on ${app} was not sent: it went out already or cannot be written down`;
        tell(runId, text);
        throw new Error(text);
      }
      const p = policies.get(runId), named = p?.changes?.[change];
      if (!tally || named?.times == null) { counts.take(p?.ticket ?? runId, change); return; }
      if (tally.take(changeKey(named), named.times)) return;
      const text = `refused: the change ${changeKey(named)} was not sent: its count for the ticket is used up or cannot be written`;
      tell(runId, text);
      throw new Error(text); // the guard fails the request: it does not leave
    },
    onFault: text => { guardFault = text; setImmediate(() => stop()); },
  });
  // Removes one item the engine made: the request goes out from a tab of the app, which has its login, under a rule that names that one request.
  const removeOne = async e => {
    if (!e.address) return null;
    const host = new URL(e.address).host;
    removal = { policy: { debugPorts: [debugPort], apps: { [e.app]: { hosts: [host] } }, changes: [{ app: e.app, method: e.method, path: e.path, times: 1 }], used: () => 0 } };
    let targetId = null;
    try {
      ({ targetId } = await guard.open(e.address, id => registry.claim(id, ENGINE)));
      await sleep(500);
      const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
      const r = await link.send('Runtime.evaluate', { expression: `fetch(${JSON.stringify(e.path)}, { method: ${JSON.stringify(e.method)}, credentials: 'include' }).then(r => r.status)`, awaitPromise: true, returnByValue: true }, sessionId);
      return r?.result?.value ?? null;
    } finally { removal = null; if (targetId) { try { await link.send('Target.closeTarget', { targetId }); } catch {} registry.forget(targetId); } }
  };
  const pages = async () => (await (await fetchImpl(`${http}/json/list`)).json()).filter(t => t.type === 'page');
  for (const t of await pages()) registry.claim(t.id, ENGINE); // a tab the browser opened itself belongs to the engine's own look
  const relay = await startRelay({
    registry, keys, browser: { ws, http }, WebSocketImpl, fetchImpl,
    listTargets: async () => (await (await fetchImpl(`${http}/json/list`)).json()),
    createTab: async (runId, url) => {
      const { targetId } = await guard.open(url, id => registry.claim(id, runId));
      return (await pages()).find(t => t.id === targetId) ?? { id: targetId, type: 'page', url, title: '' };
    },
    closeTab: targetId => link.send('Target.closeTarget', { targetId }),
    onClaim: sized,
    port: relayPort,
  });
  const cdpOf = key => `http://127.0.0.1:${relay.port}/${key}`;
  // Closes tabs without the page's "leave this page?" question; returns how many are still open.
  const shut = async ids => {
    let left = 0;
    for (const t of ids) {
      try { await link.send('Target.closeTarget', { targetId: t }); } catch { left++; continue; }
      registry.forget(t);
    }
    // The browser lists a closed tab for a moment more: wait for the state, up to 3 seconds.
    let open = ids;
    for (let i = 0; i < 60 && open.length; i++) {
      const now = new Set((await pages().catch(() => [])).map(t => t.id));
      open = ids.filter(t => now.has(t));
      if (open.length) await sleep(50);
    }
    return Math.max(open.length, left);
  };
  const owned = async () => registry.owned((await pages()).map(t => ({ targetId: t.id })), relay.reach());
  const orders = {
    // `wanted`: the key the run already holds, when its browser started again, so its address stays.
    async register({ runId, key: wanted }) {
      let key = [...keys].find(([, r]) => r === runId)?.[0];
      if (!key) { key = /^[0-9a-f]{48}$/.test(wanted) && !keys.has(wanted) ? wanted : randomBytes(24).toString('hex'); keys.set(key, runId); }
      registry.start(runId);
      return { key, cdp: cdpOf(key) };
    },
    // A run's end: its key stops, every tab it owns (pop-ups too) is closed without the "leave this page?" question, its downloads go.
    async end({ runId }) {
      const hosts = [...(seen.get(runId)?.keys() ?? [])], urls = [...(seen.get(runId)?.values() ?? [])];
      const mine = registry.mineOf(runId);
      registry.end(runId); for (const k of [...madeNow]) if (k.startsWith(`${runId}|`)) madeNow.delete(k);
      const made = await own.sweep(removeOne, { only: [runId] }).catch(() => ({ removed: 0 }));
      for (const [k, r] of keys) if (r === runId) keys.delete(k);
      const left = await shut(mine);
      seen.delete(runId);
      let files = 0;
      if (downloads) { removeInside(downloads, join(downloads, runId)); files = filesIn(downloads, join(downloads, runId)); }
      return { ok: true, tabsLeft: left, filesLeft: files, hosts, urls, ownRemoved: made.removed };
    },
    // Every tab whose run is not running (a run that crashed): closed at the next look.
    async sweep() {
      await own.sweep(removeOne, { running: [...keys.values()] }).catch(() => {}); // an item left by a run that died
      const orphans = [...registry.tabs].filter(([, r]) => !registry.running(r)).map(([t]) => t);
      const left = await shut(orphans);
      for (const r of new Set([...registry.tabs.values()])) if (!registry.running(r) && !registry.mineOf(r).length) seen.delete(r);
      return { closed: orphans.length - left, tabsLeft: left };
    },
    // The engine alone sets cookies: the cookies come in this order and go to the browser; no relay carries the command.
    // The Google login of a sign-in is loaded with `cookies` and taken out here, before any run gets a tab: every cookie of the named sites goes.
    // The browser's own connection has no Network.deleteCookies (measured on Chrome for Testing: "wasn't found"), so each cookie is set again
    // already expired, which removes it. `dropped` is how many were there: a caller that set one harmless cookie first reads it as proof.
    async dropCookies({ sites = [] }) {
      const own = d => sites.some(x => { const h = String(d).replace(/^\./, '').toLowerCase(); return h === x || h.endsWith(`.${x}`); });
      const { cookies = [] } = await link.send('Storage.getCookies', {});
      const mine = cookies.filter(c => own(c.domain));
      if (mine.length) await link.send('Storage.setCookies', { cookies: mine.map(c => ({ name: c.name, value: '', domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, ...(c.sameSite ? { sameSite: c.sameSite } : {}), ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}), expires: 1 })) });
      const left = ((await link.send('Storage.getCookies', {})).cookies ?? []).filter(c => own(c.domain)).length;
      return { left, dropped: mine.length };
    },
    // For the time of one sign-in, the engine's own tabs may post to the sign-in hosts. No run's tab gets this; no hosts ends it.
    async signIn({ hosts = [], refusedSites = [] }) {
      signing = hosts.length ? { debugPorts: [debugPort], refusedSites, apps: { 'sign-in': { hosts, signIn: true } } } : null;
      return { ok: true };
    },
    async cookies({ cookies }) { const keep = cookies.filter(c => keepCookie(c)); await link.send('Storage.setCookies', { cookies: keep }); return { count: keep.length }; },
    async owned() { return { owned: await owned() }; },
    // How many runs are registered: an update replaces a keeper of another version only when this is 0.
    async busy() { return { runs: keys.size }; },
    // The rules of one run (its ticket's named changes, the apps of the settings) and the refusals told to it so far.
    async policy({ runId, policy }) { policies.set(runId, policy ?? {}); return { ok: true }; },
    async refusals({ runId }) { const list = refused.get(runId) ?? []; refused.delete(runId); return { refused: list }; },
    // One planted look at the guard. The route follows `last` (the route of the newest look), or is named.
    async plant({ last, route }) {
      const r = route ?? nextRoute(last);
      const server = await startPlant();
      const pl = { policy: null, refusals: [] };
      pl.policy = plantPolicy(server, basePolicy);
      plant = pl;
      try {
        const out = await runPlant({
          route: r, plant: server, refusals: () => pl.refusals,
          open: async url => { const { targetId } = await guard.open(url, id => registry.claim(id, ENGINE)); return { close: async () => { try { await link.send('Target.closeTarget', { targetId }); } catch {} } }; },
          until: async fn => { for (let i = 0; i < 100; i++) { if (await fn()) return; } throw new Error('the planted page did not finish'); },
        });
        lastPlant = out;
        return out;
      } finally { plant = null; await server.close(); }
    },
    async guard() { return { guard: lastPlant?.guard ?? null, route: lastPlant?.route ?? null, fault: guardFault }; },
    // Every tab whose run is not running, for the routine check.
    async orphans() { return { tabs: [...registry.tabs].map(([id, run]) => ({ id, run })).filter(t => !registry.running(t.run)) }; },
    async tabs({ runId }) { return { tabs: registry.mineOf(runId) }; },
  };
  const control = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'no key' });
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      const name = req.url.slice(1);
      if (name === 'stop') { send(200, { ok: true }); return setImmediate(() => stop()); }
      if (!Object.hasOwn(orders, name)) return send(404, { error: 'no such order' });
      try { send(200, await orders[name](body ? JSON.parse(body) : {})); } catch (e) { send(500, { error: String(e?.message ?? e) }); }
    });
  });
  await new Promise(ok => control.listen(0, '127.0.0.1', ok));
  const controlPort = control.address().port;
  let stopped = false;
  async function stop() {
    if (stopped) return; stopped = true;
    clearInterval(watch);
    // The browser goes with the keeper, but only a process whose command line shows the worker's own folder.
    if (chromePid && dir && alive(chromePid) && psOf(chromePid).includes(`--user-data-dir=${dir}`)) { try { process.kill(chromePid, 'SIGTERM'); } catch {} }
    link.close(); await relay.close(); control.closeAllConnections?.(); control.close(); exit();
  }
  const watch = setInterval(() => { if (chromePid && !alive(chromePid)) stop(); }, 1000); watch.unref?.();
  link.closed.then(() => stop());
  const info = { pid: process.pid, control: controlPort, relay: relay.port, token, version: KEEPER_VERSION };
  if (record) {
    let r = {}; try { r = JSON.parse(readFileSync(record, 'utf8')); } catch {}
    writeFileSync(record, JSON.stringify({ ...r, keeper: info })); try { chmodSync(record, 0o600); } catch {}
  }
  return { ...info, registry, stop, owned };
}

// The engine's side: one order to the keeper named in the record. Resolves the answer; rejects when there is no keeper.
export async function keeperOrder(keeper, name, body = {}, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!keeper?.control) throw new Error('no keeper');
  const res = await fetchImpl(`http://127.0.0.1:${keeper.control}/${name}`, { method: 'POST', headers: { authorization: `Bearer ${keeper.token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const out = await res.json();
  if (!res.ok) throw new Error(out?.error ?? `${name} answered ${res.status}`);
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href && process.argv[2]) {
  const opts = JSON.parse(process.argv[2]);
  startKeeper({ ...opts, exit: () => process.exit(0) }).then(k => {
    process.on('SIGTERM', () => k.stop()); process.on('SIGINT', () => k.stop());
  }, () => process.exit(1));
}
