// The real parts of the sign-in check (src/sign-in.mjs createGate): the check page loaded in a tab of the engine's own browser, the cookies of
// the app imported again from the owner's Chrome, and the question raised and closed through the engine's question code. A run that needs an
// app asks the check before its agent starts (adapters/agent/cli.mjs); the engine's timers look again while a question is open and run the
// planted case each hour (bin/of.mjs). docs/reference/browser.md, "Sign-in check".
import { createServer, request } from 'node:http';
import { createGate, askSignIn, closeSignIn, importOrThrow, signInCause, googleCause, KEYCHAIN_CAUSE, questionFor, HOUR_MS } from './sign-in.mjs';
import { appsOf, ensureBrowser, ensureKeeper, endWorker, hostsOf, workerOf, workerDir, browserTmp, chromeFolder } from './signed-in-browser.mjs';
import { importCookies, readCookies } from './cookie-import.mjs';
import { signInWithGoogle } from './google-sign-in.mjs';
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

// The Sign in with Google of an app, driven by the engine in a tab of its own: the Google login of the owner's Chrome (the profile the settings name,
// only read) is loaded into the worker browser, the app's button is pressed, and the Google login is taken out again in every case before any run
// gets a tab. Only the app's own login stays in the worker browser. Never types a password or a code (src/google-sign-in.mjs).
export const GOOGLE_SITES = ['google.com', 'youtube.com'];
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
export async function browserGoogle(browser, app, { stateDir, start = ensureBrowser, keeper = ensureKeeper, order = keeperOrder, read = readCookies, drive = tabDriver, end = endWorker, waitMs } = {}) {
  const settings = browser.apps?.[app];
  if (!settings?.address) return { ok: false, why: 'failed', reason: `${app} has no address in the settings` };
  const r = await start(browser, { stateDir });
  if (!r.ok) return { ok: false, why: 'failed', reason: r.reason };
  const k = await keeper(workerOf(browser));
  if (!k) return { ok: false, why: 'failed', reason: 'the worker browser has no keeper' };
  const proof = await proveTakeOut(k, order);
  if (!proof.ok) { try { await order(k, 'dropCookies', { sites: GOOGLE_SITES }); } catch { /* nothing was loaded */ } return { ok: false, why: 'failed', reason: `the keeper cannot take a Google login out, so none was loaded (${proof.reason})` }; }
  const google = {
    load: async () => {
      const all = (await read({ profileDir: chromeFolder(browser), from: browser.from, copyDir: browserTmp(browser) })).filter(c => GOOGLE_SITES.some(s => String(c.domain).replace(/^\./, '').endsWith(s)));
      if (!all.some(c => /^(SID|__Secure-1PSID)$/.test(c.name))) throw Object.assign(new Error('no Google login in the profile'), { googleOut: true });
      await order(k, 'cookies', { cookies: all });
    },
    remove: async () => { const o = await order(k, 'dropCookies', { sites: GOOGLE_SITES }); if (o.left) throw new Error('Google cookies are left'); },
  };
  let tab, out;
  try {
    tab = await drive(r.cdpUrl, settings);
    out = await signInWithGoogle({ app, settings, driver: tab.driver, google, signedIn: s => String(s.text ?? '').includes(settings.signedIn), closeTab: async () => { const t = tab; tab = null; await t?.close(); }, ...(waitMs === undefined ? {} : { waitMs }) });
  } catch (e) {
    // The tab could not be opened: nothing ran, but the login may be loaded, so it is taken out here.
    out = { ok: false, why: 'failed', reason: String(e?.message ?? e).slice(0, 160) };
    try { await google.remove(); } catch { out = { ...out, reason: 'the Google login could not be taken out of the worker browser', stuck: true }; }
  }
  try { await tab?.close(); } catch { /* the browser may be gone */ }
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
export function liveSignIn({ db, browser = {}, stateDir, now = Date.now, load, reimport, google, mac = 'the engine Mac' } = {}) {
  const br = () => (typeof browser === 'function' ? browser() : browser) ?? {};
  const apps = () => br().apps ?? {};
  const dir = stateDir;
  const alarm = (key, text) => { try { signInAlarm(db, key, text); } catch { /* an alarm never stops a run */ } };
  const clear = key => { try { if (db.alarms().some(a => a.key === key)) db.clearAlarm(key); } catch { /* an alarm never stops a run */ } };
  const known = new Map(); // app -> { ticket, round }: the question this check made, or took up again after a restart
  // The apps are read at each look, so a settings change applies with no restart.
  const gate = createGate({
    apps: new Proxy({}, { get: (_t, k) => apps()[k] }), dir, now, alarm, clear,
    load: app => (load ?? (a => browserLoad(br(), a, { stateDir: dir })))(app),
    reimport: app => (reimport ?? (a => browserReimport(br(), a, { stateDir: dir })))(app),
    mac, google: google === null ? null : (google ?? (a => browserGoogle(br(), a, { stateDir: dir }))),
    raise: o => {
      const r = askSignIn(db, o.ticket, o.cause, { waiting: o.waiting, cannotShare: o.cannotShare, why: o.why, pick: o.pick });
      if (r.asked) known.set(o.app, { ticket: o.ticket, round: r.asked });
      else if (!known.has(o.app)) known.set(o.app, { ticket: r.joins.ticket, round: r.joins.round });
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
      for (const app of o.key === KEYCHAIN_CAUSE.key || o.key.startsWith('google:') ? Object.keys(apps()) : apps()[o.key] ? [o.key] : []) {
        if (gate.resume(app, { tickets: [o.ticket], keychain: o.key === KEYCHAIN_CAUSE.key, googleOut: o.key.startsWith('google:') })) known.set(app, { ticket: o.ticket, round: o.round });
      }
    }
  }

  // Before the agent of a run starts. null: start it. Else the error to throw: the step waits (signedOut: true, no failed try) or tries again later.
  async function start({ run, step, ticket }) {
    for (const app of namesOf(ticket)) {
      let r;
      if (db.kv(`sign-in-skip:${app}`)) r = { go: false, why: 'held' };
      else r = await gate.before(app, ticket.id);
      if (r.go) continue;
      const later = why => Object.assign(new Error(`the sign-in check of ${app} could not finish (${why}); the step starts again in 10 minutes`), { kind: 'transient', retryAt: db.now() + RETRY_MS });
      if (r.why === 'down' || r.why === 'import-failed') return later(r.why);
      const text = `The step waits for the sign-in of ${app}.`;
      const wait = out => { db.setStep(run, step.id, 'waiting', { question: text, ...out }); return Object.assign(new Error(text), { signedOut: true, app }); };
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
    resume();
    const out = [];
    for (const app of Object.keys(apps())) {
      const s = gate.state(app);
      if (s.mode !== 'asked') continue;
      const k = known.get(app);
      const answered = k && db.openQuestion(k.ticket)?.round !== k.round;
      if (!answered) { const r = await gate.poll(app); if (r) out.push({ app, ...r }); continue; }
      const said = db.entries(k.ticket, 'answer').find(x => x.round === k.round)?.body?.choice;
      if (said === SKIP_LABEL) { db.kv(`sign-in-skip:${app}`, '1'); out.push({ app, ...(await gate.poll(app, { no: true })) }); known.delete(app); continue; }
      const r = await gate.poll(app, { force: true });
      if (r) out.push({ app, ...r }); else gate.reset(app);
      known.delete(app);
    }
    return out;
  }

  return { gate, start, tick, resume, known };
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
