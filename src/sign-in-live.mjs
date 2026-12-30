// The real parts of the sign-in check (src/sign-in.mjs createGate): the check page loaded in a tab of the engine's own browser, the cookies of
// the app imported again from the owner's Chrome, and the question raised and closed through the engine's question code. A run that needs an
// app asks the check before its agent starts (adapters/agent/cli.mjs); the engine's timers look again while a question is open and run the
// planted case each hour (bin/of.mjs). docs/reference/browser.md, "Sign-in check".
import { createServer, request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGate, askSignIn, closeSignIn, importOrThrow, signInCause, googleCause, KEYCHAIN_CAUSE, questionFor, HOUR_MS } from './sign-in.mjs';
import { holdsNoWork } from './stage.mjs';
import { signInWithPassword, noItem } from './password-sign-in.mjs';
import { connectKeys, isKey, loginOf } from '../cell/receiver/keys.mjs';
import { remember } from './secrets.mjs';
import { appsOf, ensureBrowser, ensureKeeper, endWorker, hostsOf, workerOf, workerDir, browserTmp, chromeFolder } from './signed-in-browser.mjs';
import { importCookies, importState, importHeld, keychainAnswered, readCookies } from './cookie-import.mjs';
import { signInWithGoogle, GOOGLE_HOST } from './google-sign-in.mjs';
import { keeperOrder } from './keeper.mjs';
import { tabDriver } from './google-tab.mjs';
import { storedCause, openCause, labelsOf } from './cause.mjs';
import { question, time } from './until.mjs';
import { sleep } from './time.mjs';

const SKIP_LABEL = 'Skip this site';
export const PLANT_NAME = 'planted-stand-in';
const RETRY_MS = 10 * 60_000;

// The check page in a new tab of the engine's own browser: { status, text } | { error }. The tab is closed in every case.
async function tabText(cdpUrl, address, { WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, ms = 30_000, settleMs = 500 } = {}) {
  let ws, target = null;
  const waits = new Map(), end = Date.now() + ms;
  let n = 0;
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const id = ++n, t = setTimeout(() => { waits.delete(id); no(new Error(`${method} timed out`)); }, Math.max(1, end - Date.now()));
    waits.set(id, r => { clearTimeout(t); r.error ? no(new Error(r.error.message || `${method} refused`)) : ok(r.result ?? {}); });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  try {
    const ws0 = (await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(5000) })).json())?.webSocketDebuggerUrl;
    if (!ws0) return { error: 'the browser gave no debugging address' };
    ws = new WebSocketImpl(ws0);
    ws.onmessage = ev => { let r; try { r = JSON.parse(String(ev.data)); } catch { return; } if (r?.id && waits.has(r.id)) { waits.get(r.id)(r); waits.delete(r.id); } };
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no debugging connection')); });
    target = (await send('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await send('Target.attachToTarget', { targetId: target, flatten: true });
    const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.value;
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: address }, sessionId);
    for (;;) {
      if (await run('document.readyState').catch(() => null) === 'complete' && (await run('location.href').catch(() => 'about:blank')) !== 'about:blank') break;
      if (Date.now() > end) return { error: 'the page did not finish loading' };
      await sleep(100);
    }
    await sleep(settleMs);
    const text = await run('document.body ? document.body.innerText : ""');
    const status = await run('performance.getEntriesByType("navigation")[0]?.responseStatus ?? 200');
    return { status: Number(status) || 200, text: String(text ?? '') };
  } catch (e) { return { error: String(e?.message ?? e) }; }
  finally {
    if (target) await send('Target.closeTarget', { targetId: target }).catch(() => {});
    try { ws?.close(); } catch { /* closed */ }
  }
}

// The real load of an app's check page, and the real import of its cookies into the worker browser through the keeper.
export async function browserLoad(browser, app, { stateDir, start = ensureBrowser } = {}) {
  const address = browser.apps?.[app]?.address;
  if (!address) return { error: `${app} has no address in the settings` };
  try {
    const r = await start(browser, { stateDir }); // the start's quiet checks go in the engine's own state folder
    if (!r.ok) return { error: r.reason };
    return await tabText(r.cdpUrl, address);
  } catch (e) { return { error: String(e?.message ?? e) }; }
}
export async function browserReimport(browser, app, { stateDir, importer = importCookies, start = ensureBrowser, keeper = ensureKeeper, order = keeperOrder } = {}) {
  const only = hostsOf(browser.apps, [app]);
  if (!only.length) throw new Error(`${app} has no host in the settings`);
  const r = await start(browser, { stateDir });
  if (!r.ok) throw new Error(r.reason);
  const k = await keeper(workerOf(browser));
  if (!k) throw new Error('the worker browser has no keeper');
  const got = [];
  await importOrThrow(importer, { profileDir: chromeFolder(browser), from: browser.from, relay: { send: async (_m, p) => { got.push(p); return { success: true }; } }, only, stateDir, workerDir: workerDir(browser), liveDir: browser.profileDir, copyDir: browserTmp(browser) });
  if (got.length) await order(k, 'cookies', { cookies: got });
}

// The vaults of the engine's Mac: the engine's own 1Password reader and the vaults the config allows (src/engine.mjs).
let vaults = null;
export const useVaults = (reader, names = []) => { vaults = { reader, names }; };
// The Login item of that title: { username, password, totp } | null. A second Mac reads the Connect of its job service's own environment; the
// engine's Mac reads through the engine's reader (src/secrets.mjs).
export async function vaultLogin(title, { env = process.env, fetchImpl = fetch } = {}) {
  if (env.OP_CONNECT_HOST && env.OP_CONNECT_TOKEN && env.OP_VAULT) return connectKeys({ host: env.OP_CONNECT_HOST, token: env.OP_CONNECT_TOKEN, vault: env.OP_VAULT, fetchImpl }).login(title);
  if (!vaults?.names.length) throw new Error('no 1Password vault is set for this machine');
  for (const name of vaults.names) {
    const [found] = await vaults.reader.vault(name, t => t === title);
    if (found) return loginOf(found);
  }
  return null;
}

// A password a site refused is not typed again while the item holds it. After a code page or a captcha the item rests for an hour: a code may
// go to a phone at each try. The hold is a file in the state folder, so every process of this machine sees it: { item, version, reason, until },
// never the password or a hash of it. It is written as 'in use' before the password is typed, so two processes never type it at once. Each claim
// is the next numbered file of the item, made whole in one step, so of two processes one wins and the other reads the winner's claim.
const HOLDS_DIR = 'sign-in-holds';
const IN_USE = 'in use';
const DAY_MS = 24 * HOUR_MS;
const HOLD_WHY = { 'wrong-password': Infinity, code: HOUR_MS, captcha: HOUR_MS, failed: HOUR_MS }; // 'failed': only once the password was typed

// { held: <the hold that stands> } | { release(why) }. `version`: of the item; a changed item holds nothing of the old one.
function claimHold(stateDir, item, version, now) {
  const dir = join(stateDir, HOLDS_DIR), id = createHash('sha1').update(item).digest('hex').slice(0, 16);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = n => join(dir, `${id}.${n}.json`);
  const turns = () => readdirSync(dir).flatMap(f => { const m = /^([0-9a-f]{16})\.(\d+)\.json$/.exec(f); return m && m[1] === id ? [Number(m[2])] : []; });
  const draft = body => { const file = join(dir, `${process.pid}-${randomBytes(6).toString('hex')}.tmp`); writeFileSync(file, JSON.stringify(body), { mode: 0o600 }); return file; };
  for (;;) {
    const top = Math.max(0, ...turns()), mine = top + 1;
    let was = null;
    try { if (top) was = JSON.parse(readFileSync(at(top), 'utf8')); }
    catch (e) {
      if (e.code === 'ENOENT') continue; // an older one, removed while it was read
      // One that does not read (a power cut) rests the item for an hour from when it was written.
      let since;
      try { since = statSync(at(top)).mtimeMs; } catch (gone) { if (gone.code === 'ENOENT') continue; throw gone; }
      was = { version, reason: 'failed', until: since + HOUR_MS };
    }
    if (was?.reason && was.version === version && (was.until == null || now() < was.until)) return { held: was };
    // A process that dies with its claim leaves the item resting for an hour: nobody knows what the site answered.
    const tmp = draft({ item, version, reason: IN_USE, until: now() + HOUR_MS });
    try { linkSync(tmp, at(mine)); } catch (e) { if (e.code === 'EEXIST') continue; throw e; } finally { rmSync(tmp, { force: true }); }
    const all = turns();
    if (Math.max(...all) > mine) { rmSync(at(mine), { force: true }); continue; }
    for (const n of all) if (n < mine - 3) rmSync(at(n), { force: true });
    return {
      // why: what the site answered, or null when the item may be used again.
      release(why) {
        const rest = why && HOLD_WHY[why] !== Infinity ? HOLD_WHY[why] : null;
        // With no version a change of the item cannot be seen, so a refused password rests for a day.
        const until = !why ? null : rest ? now() + rest : version == null ? now() + DAY_MS : null;
        renameSync(draft({ item, version, reason: why, until }), at(mine));
      },
    };
  }
}
const heldReason = (item, why) => (why === IN_USE ? `another sign-in still uses the item "${item}"`
  : `the last sign-in with the item "${item}" stopped (${why}); ${why === 'wrong-password' ? 'change the item and the engine tries it again' : 'the engine tries it again after an hour'}`);

// One sign-in with an item, in a tab of the engine's own that no run owns, closed at the end. While another process uses the item, this one
// waits and then goes by what that one found.
async function typeItem({ app, settings, password, hosts, cdpUrl, drive, readLogin, signedIn, waitMs, stateDir, holdWaitMs = 120_000, holdStepMs = 500, now = Date.now }) {
  const { item } = password;
  // Every job gets the items whose title is a variable name as keys, so a login never has such a title.
  if (isKey(item)) return { ok: false, why: 'no-item', reason: `the title of the item "${item}" is a variable name, so each job gets it as a key: give the item a normal title` };
  if (!stateDir) return { ok: false, why: 'failed', reason: `no state folder is set to record the use of the item "${item}", so nothing is typed` };
  let got = null, unread = null, claim = null, stopped = null, typed = false, tab;
  try { got = await readLogin(item); } catch (e) { unread = e; }
  remember(got?.password);
  try {
    if (got?.username && got.password) {
      for (const end = Date.now() + holdWaitMs; ;) {
        claim = claimHold(stateDir, item, got.version ?? null, now);
        if (!claim.held) break;
        const why = claim.held.reason;
        if (why !== IN_USE || Date.now() >= end) return { ok: false, why: why === IN_USE ? 'in-use' : why, reason: heldReason(item, why) };
        await sleep(holdStepMs);
      }
    }
    let first = true; // the item read above serves the flow; its later read is the one for the code of now
    const login = async () => {
      if (first) { first = false; if (unread) throw unread; return got; }
      const fresh = await readLogin(item);
      remember(fresh?.password);
      return fresh;
    };
    tab = await drive(cdpUrl, { address: settings.signInAddress || settings.address, hosts });
    const driver = { ...tab.driver, fill: async (kind, ...a) => {
      if (kind !== 'password') return tab.driver.fill(kind, ...a);
      const before = typed;
      typed = true; // a fill that gives no answer may have typed it
      const ok = await tab.driver.fill(kind, ...a);
      typed = before || !!ok;
      return ok;
    } };
    const r = await signInWithPassword({ app, settings, password, driver, login, signedIn: signedIn(tab.driver), ...(waitMs === undefined ? {} : { waitMs }) });
    // A password the site took with no sign-in after it is not typed again at once: a site locks an account after too many.
    if (!r.ok && HOLD_WHY[r.why] && (r.why !== 'failed' || typed)) stopped = r.why;
    return r;
  } catch { return { ok: false, why: 'failed', reason: 'the sign-in tab could not be opened' }; }
  finally {
    await tab?.close().catch(() => {});
    try { claim?.release?.(stopped); } catch { /* the claim ends by its time */ }
  }
}

// The keeper lets out a write only as a ticket names it: for one sign-in it also lets the engine's own tab post to these hosts.
async function posting(k, order, browser, hosts, fn) {
  try { await order(k, 'signIn', { hosts, refusedSites: browser.refusedSites ?? [] }); }
  catch { return { ok: false, why: 'failed', reason: 'the keeper of the worker browser cannot let a sign-in post' }; }
  try { return await fn(); } finally { await order(k, 'signIn', { hosts: [] }).catch(() => {}); }
}
const hostOfAddress = a => { try { return [new URL(a).hostname]; } catch { return []; } };
const hostsAround = (browser, app, more) => [...new Set([...hostsOf(browser.apps, [app]), ...hostOfAddress(browser.apps?.[app]?.address), ...hostOfAddress(browser.apps?.[app]?.signInAddress), ...more])];
// One engine sign-in at a time in one browser: its keeper holds one set of sign-in hosts, so a second one would close the first one's posts.
const signing = new Map();
function inTurn(browser, fn) {
  const next = (signing.get(browser.profileDir) ?? Promise.resolve()).then(fn);
  signing.set(browser.profileDir, next.catch(() => {}));
  return next;
}

// The browser and its keeper, both up: { cdpUrl, k } | { ok: false, why, reason }.
async function upWithKeeper(browser, { stateDir, start, keeper }) {
  const r = await start(browser, { stateDir }), k = r.ok ? await keeper(workerOf(browser)) : null;
  return k ? { cdpUrl: r.cdpUrl, k } : { ok: false, why: 'failed', reason: r.ok ? 'the worker browser has no keeper' : r.reason };
}

// The last repair step of an app: its own 1Password item (apps.<name>.password). { ok } | { ok: false, why, reason }.
export const browserPassword = (browser, app, opts) => inTurn(browser, () => passwordSignIn(browser, app, opts));
async function passwordSignIn(browser, app, { stateDir, readLogin = vaultLogin, start = ensureBrowser, keeper = ensureKeeper, order = keeperOrder, drive = tabDriver, waitMs, holdWaitMs, holdStepMs } = {}) {
  const settings = browser.apps?.[app], password = settings?.password;
  if (!password?.item || !password.hosts?.length) return { ok: false, why: 'none', reason: noItem(app) };
  if (!settings.address) return { ok: false, why: 'failed', reason: `${app} has no address in the settings` };
  const r = await upWithKeeper(browser, { stateDir, start, keeper }), k = r.k;
  if (!k) return r;
  const hosts = hostsAround(browser, app, password.hosts);
  return posting(k, order, browser, hosts, () => typeItem({ app, settings, password, hosts, cdpUrl: r.cdpUrl, drive, readLogin, waitMs, stateDir, holdWaitMs, holdStepMs,
    signedIn: () => s => String(s.text ?? '').includes(settings.signedIn) }));
}

// The Sign in with Google of an app, driven by the engine in a tab of its own: the Google login of the owner's Chrome (the profile the settings name,
// only read) is loaded into the worker browser, the app's button is pressed, and the Google login is taken out again in every case before any run
// gets a tab. Only the app's own login stays in the worker browser. The app's own flow types no password and no code (src/google-sign-in.mjs).
// Signed out of Google, an app with no item of its own gets a second try: the engine signs in to Google with the item of browser.google
// ({ item, hosts }) instead of the profile's login, presses the app's button once more, and takes the Google login out the same way.
export const GOOGLE_SITES = ['google.com', 'youtube.com'];
export const GOOGLE_SIGN_IN = 'https://accounts.google.com/ServiceLogin';
const SESSION = /^(SID|__Secure-1PSID)$/;
export const PROBE = { name: 'of-take-out-probe', value: '1', domain: '.google.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' };
// One harmless Google cookie is set and taken out through this keeper before the real login is loaded: a keeper that cannot take a cookie
// out (an order it lacks, a command the browser refuses, a cookie it never finds) loads nothing. Answers { ok } | { ok: false, reason }.
export async function proveTakeOut(k, order) {
  try {
    await order(k, 'cookies', { cookies: [{ ...PROBE, expires: Math.floor(Date.now() / 1000) + 600 }] });
    const o = await order(k, 'dropCookies', { sites: GOOGLE_SITES });
    if (o.dropped >= 1 && o.left === 0) return { ok: true };
    return { ok: false, reason: `the keeper took out ${o.dropped ?? 'an unknown number of'} cookies and left ${o.left ?? 'an unknown number'}` };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 120) }; }
}
export const browserGoogle = (browser, app, opts) => inTurn(browser, () => googleSignIn(browser, app, opts));
async function googleSignIn(browser, app, { stateDir, start = ensureBrowser, keeper = ensureKeeper, order = keeperOrder, read = readCookies, drive = tabDriver, end = endWorker, waitMs, readLogin = vaultLogin, holdWaitMs, holdStepMs } = {}) {
  const settings = browser.apps?.[app];
  if (!settings?.address) return { ok: false, why: 'failed', reason: `${app} has no address in the settings` };
  const r = await upWithKeeper(browser, { stateDir, start, keeper }), k = r.k;
  if (!k) return r;
  const proof = await proveTakeOut(k, order);
  if (!proof.ok) { try { await order(k, 'dropCookies', { sites: GOOGLE_SITES }); } catch { /* nothing was loaded */ } return { ok: false, why: 'failed', reason: `the keeper cannot take a Google login out, so none was loaded (${proof.reason})` }; }
  const google = {
    load: async () => {
      // After a refused keychain read the import asks nothing more for an hour (src/cookie-import.mjs): this read of the same file keeps to that.
      const last = stateDir ? importState(stateDir) : null;
      if (importHeld(last, Date.now())) throw new Error('the keychain did not give the key to the Google login');
      const all = (await read({ profileDir: chromeFolder(browser), from: browser.from, copyDir: browserTmp(browser) })).filter(c => GOOGLE_SITES.some(s => String(c.domain).replace(/^\./, '').endsWith(s)));
      if (!all.some(c => SESSION.test(c.name))) throw Object.assign(new Error('no Google login in the profile'), { googleOut: true });
      await order(k, 'cookies', { cookies: all });
    },
    remove: async () => { const o = await order(k, 'dropCookies', { sites: GOOGLE_SITES }); if (o.left) throw new Error('Google cookies are left'); },
  };
  const attempt = async source => {
    let tab, out;
    try {
      tab = await drive(r.cdpUrl, { ...settings, hosts: signInHosts });
      out = await signInWithGoogle({ app, settings, driver: tab.driver, google: source, signedIn: s => String(s.text ?? '').includes(settings.signedIn), closeTab: async () => { const t = tab; tab = null; await t?.close(); }, ...(waitMs === undefined ? {} : { waitMs }) });
    } catch (e) {
      // The tab could not be opened: nothing ran, but the login may be loaded, so it is taken out here.
      out = { ok: false, why: 'failed', reason: String(e?.message ?? e).slice(0, 160) };
      try { await source.remove(); } catch { out = { ...out, reason: 'the Google login could not be taken out of the worker browser', stuck: true }; }
    }
    try { await tab?.close(); } catch { /* the browser may be gone */ }
    return out;
  };
  // The chooser, the consent and the answer to the app can be posts: the engine's own tab may post to Google's sign-in host and the app's, for
  // the time of the sign-in only.
  const signInHosts = hostsAround(browser, app, [GOOGLE_HOST]);
  let out = await posting(k, order, browser, signInHosts, () => attempt(google));
  // Signed out of Google, and the app signs in only through Google: the engine signs in to Google itself, then presses the button once more.
  if (out.why === 'google-signed-out' && !out.stuck && !settings.password) {
    const item = browser.google;
    if (!item?.item || !item.hosts?.length) out = { ...out, reason: `${out.reason}; to let the engine sign in, add a Login item for Google in 1Password and name it in browser.google` };
    else {
      const hosts = [...new Set([...item.hosts, ...signInHosts])];
      const load = async () => {
        const p = await typeItem({ app: 'Google', settings: { address: GOOGLE_SIGN_IN }, password: item, hosts: item.hosts, cdpUrl: r.cdpUrl, drive, readLogin, waitMs, stateDir, holdWaitMs, holdStepMs,
          signedIn: d => async () => (await d.cookieNames(GOOGLE_SIGN_IN)).some(n => SESSION.test(n)) });
        if (!p.ok) throw Object.assign(new Error(p.reason), { googleOut: true, reason: `this Mac is signed out of Google, and the sign-in with the 1Password item stopped: ${p.reason}` });
      };
      const signedOut = out;
      out = await posting(k, order, browser, hosts, () => attempt({ load, remove: google.remove }));
      if (!out.ok && out.why === 'failed' && /cannot let a sign-in post/.test(out.reason)) out = { ...signedOut, reason: `${signedOut.reason}; ${out.reason}` };
    }
  }
  // A Google login that could not be taken out never stays in a browser that later runs use: the browser ends and its folder is deleted
  // before any run gets a tab (the next run starts a new browser with none). The alarm of the gate comes on top of this.
  // The first end asks the browser to stop; when it ended nothing, the second end is by force. `ended` says whether either one did.
  if (out.stuck) {
    let ended = false;
    try { ended = !!end(browser, { stateDir }); } catch { /* an alarm follows from the gate */ }
    if (!ended) { try { ended = !!end(browser, { stateDir, signal: 'SIGKILL' }); } catch { /* an alarm follows from the gate */ } }
    out = { ...out, ended };
  }
  return out;
}

// The stand-in app of the planted case: a server on 127.0.0.1 that ends its login on demand. Closed by `close` in every case.
async function standIn() {
  const app = { good: 'v1', jar: 'v1', owner: 'v1', sockets: new Set() };
  const server = createServer((req, res) => {
    const sid = /(?:^|; )sid=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
    res.end(sid === app.good ? 'welcome PLANTED-IN' : 'Sign in please');
  });
  server.on('connection', s => { app.sockets.add(s); s.on('close', () => app.sockets.delete(s)); });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  app.load = () => new Promise(done => {
    const r = request({ host: '127.0.0.1', port, path: '/check', agent: false, headers: { cookie: `sid=${app.jar}` } }, res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => done({ status: res.statusCode, text: t })); });
    r.on('error', e => done({ error: e.message })); r.end();
  });
  app.close = () => new Promise(ok => { for (const s of app.sockets) s.destroy(); server.close(() => ok()); });
  return app;
}

// The planted case, once: 3 stand-in tickets wait on a stand-in app whose login just ended. Even `n`: the new import repairs it. Odd `n`:
// it stays signed out, one planted question is raised and closed by the engine itself. Its line goes in browser-signouts.jsonl with
// planted: true; no question reaches the owner and no ticket of the board is touched.
export async function plantedSignOut({ dir, now = Date.now, n = 0, alarm = () => {} } = {}) {
  const app = await standIn();
  try {
    const seen = new Set();
    const plant = {
      name: PLANT_NAME, mark: 'PLANTED-IN', tickets: ['PLANT-1', 'PLANT-2', 'PLANT-3'], repairs: false,
      endLogin() { app.good = `ended-${n}-${now()}`; app.owner = this.repairs ? app.good : 'old'; },
      reimport: async () => { app.jar = app.owner; },
      restore() { app.owner = app.good; },
    };
    const gate = createGate({ apps: {}, dir, now, alarm, load: () => app.load(), reimport: async () => {}, plant, raise: o => { const joined = seen.has(o.cause.key); seen.add(o.cause.key); return { joined }; }, close: () => seen.clear() });
    return await gate.plantOnce(n);
  } finally { await app.close(); }
}

// A sign-in alarm key is engine:sign-in:<app>, or engine:sign-in-access:<app> when only the owner can clear it (Full Disk Access): the
// access key is kept as raised, so it stays in the owner class (src/alarm-classes.mjs) and never becomes a fix alarm.
export function signInAlarm(db, key, text) {
  const app = String(key).split(':').pop();
  if (String(key).startsWith('engine:sign-in-access:')) return db.alarm({ key: `engine:sign-in-access:${app}`, ticket: null, text });
  return db.alarm({ key: `engine:sign-in:${app}`, ticket: null, text });
}

// One sign-in check for an engine database. browser: the setting (or a function that gives it); load, reimport: given in tests.
export function liveSignIn({ db, browser = {}, stateDir, now = Date.now, load, reimport, google, password, mac = 'the engine Mac' } = {}) {
  const br = () => (typeof browser === 'function' ? browser() : browser) ?? {};
  const apps = () => br().apps ?? {};
  const dir = stateDir;
  const alarm = (key, text) => { try { signInAlarm(db, key, text); } catch { /* an alarm never stops a run */ } };
  const clear = key => { try { if (db.alarms().some(a => a.key === key)) db.clearAlarm(key); } catch { /* an alarm never stops a run */ } };
  const known = new Map(); // app -> { ticket, round }: the question this check made, or took up again after a restart
  // The keychain question this database has open, kept until it is answered: the owner's answer lifts the hold of the import once, so the
  // next one reads the keychain at once. Kept in the database, so an engine that started again reads the answer too.
  const KEYCHAIN_OPEN = 'sign-in-keychain-question';
  function lookKeychain() {
    const was = db.kv(KEYCHAIN_OPEN), q = open().find(o => o.key === KEYCHAIN_CAUSE.key), is = q ? JSON.stringify([q.ticket, q.round]) : '';
    if (was && was !== is) {
      const [ticket, round] = JSON.parse(was), said = db.entries(ticket, 'answer').find(x => x.round === round)?.body;
      if (dir && said && said.by !== 'engine' && said.choice !== SKIP_LABEL) keychainAnswered(dir);
    }
    db.kv(KEYCHAIN_OPEN, is);
  }
  // The apps are read at each look, so a settings change applies with no restart.
  // The look and the repair steps of this Mac.
  const looks = {
    apps: new Proxy({}, { get: (_t, k) => apps()[k] }), dir, now, alarm, clear,
    load: app => (load ?? (a => browserLoad(br(), a, { stateDir: dir })))(app),
    reimport: app => (reimport ?? (a => browserReimport(br(), a, { stateDir: dir })))(app),
    mac, google: google === null ? null : (google ?? (a => browserGoogle(br(), a, { stateDir: dir }))),
    password: password === null ? null : (password ?? (a => browserPassword(br(), a, { stateDir: dir }))),
  };
  // The same steps with nobody to ask: for a run that can still go to the other Mac.
  const quiet = createGate({ ...looks, local: true });
  const gate = createGate({
    ...looks,
    raise: o => {
      const r = askSignIn(db, o.ticket, o.cause, { waiting: o.waiting, cannotShare: o.cannotShare, tried: o.tried, pick: o.pick });
      if (r.asked) known.set(o.app, { ticket: o.ticket, round: r.asked });
      else if (!known.has(o.app)) known.set(o.app, { ticket: r.joins.ticket, round: r.joins.round });
      lookKeychain();
      return { joined: !!r.joins };
    },
    close: ({ app }) => {
      const k = known.get(app);
      if (k && db.openQuestion(k.ticket)?.round === k.round) closeSignIn(db, k.ticket, k.round);
    },
  });
  const causeOfApp = app => (gate.state(app).keychain ? KEYCHAIN_CAUSE : gate.state(app).googleOut ? googleCause(mac) : signInCause(app));
  const namesOf = ticket => appsOf(ticket?.body).filter(a => apps()[a]?.signedIn);

  // The open sign-in questions of the database, as { ticket, round, key }.
  const open = () => db.openQuestionIds().flatMap(t => { const q = db.openQuestion(t), c = q && storedCause(db, t, q); return c?.kind === 'sign-in' ? [{ ticket: t, round: q.round, key: c.key }] : []; });
  // After an engine restart: every open sign-in question is looked at again by this engine.
  function resume() {
    for (const o of open()) {
      // A keychain or Google question stands for the apps its asking ticket names: a sign-in of another app is no sign that it is solved.
      const every = () => { const named = namesOf(db.ticket(o.ticket)); return named.length ? named : Object.keys(apps()); };
      for (const app of o.key === KEYCHAIN_CAUSE.key || o.key.startsWith('google:') ? every() : apps()[o.key] ? [o.key] : []) {
        if (gate.resume(app, { tickets: [o.ticket], keychain: o.key === KEYCHAIN_CAUSE.key, googleOut: o.key.startsWith('google:') })) known.set(app, { ticket: o.ticket, round: o.round });
      }
    }
  }

  // The step waits for the owner on a sign-in question: the error to throw, with no failed try.
  const waits = (run, step, app) => out => {
    const text = `The step waits for the sign-in of ${app}.`;
    db.setStep(run, step.id, 'waiting', { question: text, ...out });
    return Object.assign(new Error(text), { signedOut: true, app });
  };
  // A question a job's own browser raised. The look of this Mac's shared browser is no proof for it, so only the owner's answer closes it.
  const ofJob = (ticket, round) => `sign-in-job:${ticket}:${round}`;

  // The job's own browser was refused as signed out, or its keychain refused, after this check let the run start: the one question of that app
  // (or of the keychain) is raised or joined, with what each step answered. Returns the error to throw; null when another question holds the
  // ticket, so the job tries again later. `elsewhere`: the other Mac is still to be tried, so nobody is asked yet.
  function refused({ run, step, ticket, app, code, tried = null, reason = '', elsewhere }) {
    if (elsewhere) return elsewhere();
    lookKeychain();
    const wait = waits(run, step, app), keychain = code === 'browser-keychain';
    if (db.kv(`sign-in-skip:${app}`)) return wait({ until: time(db.now() + HOUR_MS), signIn: app });
    const q = db.openQuestion(ticket.id), c = q && storedCause(db, ticket.id, q);
    if (c?.kind === 'sign-in') return wait({ asked: q.round, until: question(ticket.id, q.round) });
    if (q && !holdsNoWork(q.body)) return null;
    const r = askSignIn(db, ticket.id, keychain ? KEYCHAIN_CAUSE : signInCause(app), { tried: tried?.length ? tried : [{ step: 'The browser of the job', reason }] });
    const at = r.joins ?? { ticket: ticket.id, round: r.asked };
    if (r.asked) db.kv(ofJob(at.ticket, at.round), '1');
    lookKeychain();
    if (gate.resume(app, { tickets: [ticket.id], keychain })) known.set(app, { ticket: at.ticket, round: at.round });
    return wait(r.joins ? { joins: at, until: question(at.ticket, at.round) } : { asked: at.round, until: question(at.ticket, at.round) });
  }

  // Before the agent of a run starts. null: start it. Else the error to throw: the step waits (signedOut: true, no failed try) or tries again later.
  // `elsewhere`: given while the other Mac is still to be tried; it gives the error that sends the run there.
  async function start({ run, step, ticket, elsewhere }) {
    lookKeychain();
    if (elsewhere) for (const app of namesOf(ticket)) {
      if (db.kv(`sign-in-skip:${app}`)) continue;
      const r = await quiet.before(app, ticket.id);
      // A page that asks for a code counts too: the job's own proof would refuse it. An app that is down is down on the other Mac as well.
      if (r.note === 'challenge' || (!r.go && r.why !== 'down')) return elsewhere();
    }
    for (const app of namesOf(ticket)) {
      let r;
      if (db.kv(`sign-in-skip:${app}`)) r = { go: false, why: 'held' };
      else r = await gate.before(app, ticket.id);
      if (r.go) continue;
      const later = why => Object.assign(new Error(`the sign-in check of ${app} could not finish (${why}); the step starts again in 10 minutes`), { kind: 'transient', retryAt: db.now() + RETRY_MS });
      if (r.why === 'down' || r.why === 'import-failed') return later(r.why);
      const wait = waits(run, step, app);
      if (r.why === 'held') return wait({ until: time(db.now() + HOUR_MS), signIn: app });
      const q = db.openQuestion(ticket.id), c = q && storedCause(db, ticket.id, q);
      if (c?.kind === 'sign-in') return wait({ asked: q.round, until: question(ticket.id, q.round) });
      const cause = causeOfApp(app);
      const j = openCause(db, ticket.id, cause, { cls: 'other', labels: labelsOf(questionFor(cause).choices) });
      if (j) return wait({ joins: j, until: question(j.ticket, j.round) });
      return later('its question is not open yet');
    }
    return null;
  }

  // Each minute: a question that was answered looks at once (a "skip" holds the app); an open one looks again each hour.
  async function tick() {
    if (!Object.keys(apps()).length) return [];
    lookKeychain();
    resume();
    const out = [];
    for (const app of Object.keys(apps())) {
      const s = gate.state(app);
      if (s.mode !== 'asked') continue;
      const k = known.get(app);
      const answered = k && db.openQuestion(k.ticket)?.round !== k.round;
      if (!answered) { const r = k && db.kv(ofJob(k.ticket, k.round)) ? null : await gate.poll(app); if (r) out.push({ app, ...r }); continue; }
      const said = db.entries(k.ticket, 'answer').find(x => x.round === k.round)?.body?.choice;
      if (said === SKIP_LABEL) { db.kv(`sign-in-skip:${app}`, '1'); out.push({ app, ...(await gate.poll(app, { no: true })) }); known.delete(app); continue; }
      const r = await gate.poll(app, { force: true });
      if (r) out.push({ app, ...r }); else gate.reset(app);
      known.delete(app);
    }
    return out;
  }

  return { gate, start, refused, tick, resume, known };
}

// One check for each database in this process (a run's start asks it).
const checks = new WeakMap();
export function signInOf(db, opts = {}) {
  if (!checks.has(db)) checks.set(db, liveSignIn({ db, ...opts }));
  return checks.get(db);
}

// The engine's timers (src/intake.mjs periodic): the planted case each hour while the settings hold an app, never shown to the owner.
export function signInTasks({ db, browser, stateDir, now = Date.now, track = (_n, f) => f }) {
  const br = () => (typeof browser === 'function' ? browser() : browser) ?? {};
  return {
    signInPlant: { hours: () => (Object.keys(br().apps ?? {}).length ? 1 : 0), first: 120_000, run: track('signInPlant', async () => {
      const n = Number(db.kv('sign-in-plant:n') ?? 0);
      db.kv('sign-in-plant:n', String(n + 1));
      await plantedSignOut({ dir: stateDir, now, n, alarm: (key, text) => signInAlarm(db, key, text) });
      return true;
    }) },
  };
}
