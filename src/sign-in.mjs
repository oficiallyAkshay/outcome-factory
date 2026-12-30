// The sign-in check before a run, and one question for each site (docs/reference/browser.md, "Sign-in check"). Before the agent starts,
// the engine loads the app's check page and looks for its signed-in mark. A good result counts for 30 minutes for that app. A signed-out
// app is renewed: the engine imports its cookies again from the owner's Chrome and looks again, then tries Sign in with Google, then the
// app's 1Password item; only when it is still signed out does the owner get one question, whose cause is { kind: 'sign-in', key: <app> }, so every ticket that needs the app joins that question.
// Pure: the page load, the import, the clock, the files and the question are all given, so no test needs a browser.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openCause, joinHold, labelsOf } from './cause.mjs';
import { ask, answer } from './questions.mjs';
import { question } from './until.mjs';

export const FRESH_MS = 30 * 60_000;
export const HOUR_MS = 3_600_000;
export const CANNOT_SHARE_AFTER = 3;
export const KEEP_LINES = 1000;
export const RUNS_FILE = 'browser-runs.jsonl';
export const SIGNOUTS_FILE = 'browser-signouts.jsonl';
export const signInCause = app => ({ kind: 'sign-in', key: String(app) });
export const KEYCHAIN_CAUSE = signInCause('keychain');
export const googleCause = mac => signInCause(`google:${mac}`);
const GOOGLE_PREFIX = 'google:';

// What a page says about the login: 'in' (the mark is there), 'out', 'down' (it did not load, or the server failed: never a question),
// or 'challenge' (a code, a captcha or a password page: the engine does nothing on it). res: { status, text } or { error }.
const CHALLENGE = /captcha|verification code|one-time (?:code|password)|two-factor|2-step|enter (?:the|your) code/i;
export function judge(res, mark) {
  if (!res || res.error) return 'down';
  const status = Number(res.status);
  if (!Number.isFinite(status) || status === 0 || status >= 500) return 'down';
  if (status === 401 || status === 403) return 'out';
  if (status >= 400) return 'down';
  const text = String(res.text ?? '');
  if (mark && text.includes(mark)) return 'in';
  return CHALLENGE.test(text) ? 'challenge' : 'out';
}

// One line at the end of a file, the newest KEEP_LINES kept. A line that cannot be written never stops a run.
export function appendKept(file, line, keep = KEEP_LINES) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`);
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > keep) writeFileSync(file, `${lines.slice(-keep).join('\n')}\n`);
  } catch { /* a log line never stops the engine */ }
}

// One import of the owner's cookies for an app (src/cookie-import.mjs importCookies): a keychain that refused is an error with `refused`, so
// the gate asks the one keychain question; any other failure of the import is an alarm, never a question.
export async function importOrThrow(importer, args) {
  const line = await importer(args);
  if (!line?.ok) throw Object.assign(new Error(line?.prompt ? 'the keychain did not give the key' : line?.error ? `the import did not finish: ${line.error}` : 'the import did not finish'), { refused: !!line?.prompt });
  return line;
}

// A failed import is an engine fault, except one macOS refused for want of Full Disk Access: only the owner can grant that, so it is
// raised under its own owner-class key (src/alarm-classes.mjs) and never makes a fix ticket that cannot clear it.
export function importAlarm(alarm, app, e) {
  const text = `The import of the cookies of ${app} failed: ${String(e?.message ?? e).slice(0, 200)}`;
  alarm(/Full Disk Access/.test(String(e?.message)) ? `engine:sign-in-access:${app}` : `engine:sign-in:${app}`, text);
}

const CHOICES = [
  { label: 'I have signed in', description: 'The engine imports the login again and looks again at once; every waiting ticket then starts by itself.' },
  { label: 'Skip this site', description: 'The tickets that need it stay held with that reason, and nothing asks again.' },
];
// What each repair step answered, one line each: for the question and for the refusal of a second Mac. tried: [{ step, reason }].
const STEPS = { import: 'The new import', google: 'Sign in with Google', password: '1Password' };
export const triedText = tried => (tried ?? []).map(t => `${STEPS[t.step] ?? t.step}: ${t.reason}`);
const STILL_OUT = 'the check page still shows it signed out';

// The question text of a cause. `waiting` is how many tickets wait.
export function questionFor(cause, { waiting = 1, cannotShare = false, tried = null, pick = false } = {}) {
  const steps = triedText(tried);
  if (String(cause.key).startsWith(GOOGLE_PREFIX)) {
    const mac = cause.key.slice(GOOGLE_PREFIX.length);
    return {
      text: `Sign in to Google in Chrome on ${mac}`,
      suggestion: CHOICES[0].label,
      evidence: [`${waiting} ticket${waiting === 1 ? '' : 's'} wait for an app that offers Sign in with Google; ${mac} is signed out of Google, so the engine cannot sign in for you`, ...steps],
      choices: CHOICES,
    };
  }
  if (cause.key === KEYCHAIN_CAUSE.key) return {
    text: 'Approve the keychain window, with Always Allow',
    suggestion: 'I have approved it',
    evidence: [`${waiting} ticket${waiting === 1 ? '' : 's'} wait for the engine to read the logins of your own Chrome; the keychain refused the read or its approval is missing`, ...steps],
    choices: [{ label: 'I have approved it', description: 'The engine reads the logins again at once and every waiting ticket starts by itself.' }, CHOICES[1]],
  };
  if (pick) return {
    text: `Name the Google account for ${cause.key} in the settings`,
    suggestion: 'I have named it',
    evidence: [`${waiting} ticket${waiting === 1 ? '' : 's'} wait for ${cause.key}`, `Several Google accounts are signed in on the engine's Mac and the settings of ${cause.key} name none, so the engine will not guess one`, ...steps],
    choices: [{ label: 'I have named it', description: 'The engine reads the settings again, tries Sign in with Google at once and every waiting ticket then starts by itself.' }, CHOICES[1]],
  };
  return {
    text: `Sign in to ${cause.key} in your own Chrome`,
    suggestion: CHOICES[0].label,
    evidence: [`${waiting} ticket${waiting === 1 ? '' : 's'} wait for ${cause.key}`, cannotShare
      ? `${cause.key} signed out again within an hour of each of the last ${CANNOT_SHARE_AFTER} imports, so its login cannot be shared with the worker browser; the engine stops importing it`
      : `${cause.key} is signed out in the worker browser, and a new import from your own Chrome did not repair it`, ...steps],
    choices: CHOICES,
  };
}

// Raises the question of a cause for one ticket's waiting step, or joins the open one: the look and the ask are one transaction, so
// 3 tickets that find the same app signed out make one question. { joins } | { asked } (the round of the new question).
export function askSignIn(db, ticket, cause, { run, step, waiting = 1, cannotShare = false, tried = null, pick = false } = {}) {
  const q = questionFor(cause, { waiting, cannotShare, tried, pick });
  return db.tx(() => {
    const j = openCause(db, ticket, cause, { cls: 'other', labels: labelsOf(q.choices) });
    if (j) {
      const why = `The same sign-in stopped ${j.ticket} (${cause.key}). This ticket waits on question ${j.round} there and takes its answer.`;
      if (run) db.setStep(run, step, 'waiting', { joins: j, until: question(j.ticket, j.round) });
      db.addEntry({ ticket, kind: 'note', key: `joins:${run ?? 'none'}:${step ?? 'none'}:${j.ticket}:${j.round}`, body: { text: why } });
      joinHold(db, ticket, j, why);
      return { joins: j };
    }
    const round = ask(db, ticket, { ...q, class: 'other', cause, need: { kind: 'ticket' }, undoable: false, needsOwner: false });
    if (run) db.setStep(run, step, 'waiting', { asked: round, until: question(ticket, round) });
    return { asked: round };
  });
}

// The good result closes the question by itself: one answer reaches every joined ticket (src/questions.mjs answer).
export const closeSignIn = (db, ticket, round) => answer(db, ticket, { round, text: 'The login works again; the engine looked and found it signed in.', by: 'engine' });

// The gate. apps: { <name>: { signedIn } } from the settings (`signedIn`: text only a signed-in page has). Given: load(app) -> { status, text } | { error }; reimport(app) -> resolves
// when the cookies are loaded, throws an error with `refused` when the keychain did not give its key; google(app) and password(app) ->
// { ok } | { ok: false, why, reason }, tried in that order when the new import did not help; raise({ app, ticket, cause,
// waiting, cannotShare, planted }) -> { joined: boolean } makes or joins the question; close({ app, planted }) closes it; alarm(key, text).
// `local`: the gate of a second Mac (src/receiver-browser.mjs). It asks nobody: a site still signed out after every step (with `tried`), or a
// keychain that refused, ends as { go: false, why: 'signed-out' | 'keychain' | 'import-failed' } and the run goes to the engine's Mac, which has its own cookies.
export function createGate({ apps = {}, load, reimport, raise = () => ({ joined: false }), close = () => {}, alarm = () => {}, clear = () => {}, now = Date.now, dir, plant = null, local = false, google = null, password = null, mac = 'this Mac' } = {}) {
  const state = new Map();
  const st = app => state.get(app) ?? state.set(app, { mode: 'ok', okAt: 0, waiting: new Set(), joining: new Set(), pending: null, imports: [], relapses: 0, cannot: false, lastLook: 0, case: null, round: null }).get(app);
  // With no state folder a write is an error: a path built from nothing would be a folder named "undefined".
  const folder = () => { if (!dir) throw new Error('no state folder is set for the sign-in records'); return dir; };
  const runs = () => `${folder()}/${RUNS_FILE}`, outs = () => `${folder()}/${SIGNOUTS_FILE}`;
  const markOf = app => (app === plant?.name ? plant.mark : apps[app]?.signedIn);
  const isPlanted = app => app === plant?.name;
  // A good import, or a look that finds the app signed in, takes back the alarms an earlier failure raised for the app.
  const clearAlarms = app => { clear(`engine:sign-in:${app}`); clear(`engine:sign-in-access:${app}`); };
  const looks = async app => { try { return judge(await load(app), markOf(app)); } catch { return 'down'; } };

  const settle = (app, s, extra = {}) => {
    const c = s.case;
    if (!c) return;
    appendKept(outs(), { at: now(), app, planted: isPlanted(app), tickets: c.tickets.size, questions: c.questions, restarted: 0, failed: 0, ...extra });
    s.case = null;
  };
  const open = (s) => (s.case ??= { at: now(), tickets: new Set(), questions: 0 });

  // Raise the question for every waiting ticket not yet raised: the first makes it, the others join it. A new question writes its line
  // in browser-runs.jsonl at once: the tickets wait while it is open, so no line of a run could show it.
  function askAll(app, s, cause, { cannotShare = false, tried = s.tried, pick = false } = {}) {
    const c = open(s), done = (s.asked ??= new Set());
    for (const ticket of s.waiting) {
      if (done.has(ticket)) continue;
      const r = raise({ app, ticket, cause, waiting: s.waiting.size, cannotShare, tried, pick, planted: isPlanted(app) }) ?? {};
      done.add(ticket);
      if (!r.joined) { c.questions++; appendKept(runs(), { at: now(), run: null, ticket, app, opened: false, asked: true }); }
    }
    s.mode = 'asked'; s.keychain = cause.key === KEYCHAIN_CAUSE.key;
  }

  // After the new import did not help, before any question or refusal: the engine presses the app's Sign in with Google (src/google-sign-in.mjs).
  // One line in browser-signouts.jsonl for each try. { ok } | { ok: false, why, reason }; a stuck Google login is an alarm.
  async function viaGoogle(app) {
    if (!google || isPlanted(app)) return { ok: false, why: 'none' };
    let r;
    try { r = await google(app); } catch (e) { r = { ok: false, why: 'failed', reason: String(e?.message ?? e).slice(0, 160) }; }
    r = r ?? { ok: false, why: 'failed', reason: 'no answer' };
    if (r.why !== 'none') appendKept(outs(), { at: now(), app, mac, google: true, result: r.ok ? 'signed-in' : 'stopped', reason: r.ok ? '' : String(r.reason ?? r.why).slice(0, 160) });
    if (r.stuck) alarm(`engine:sign-in:${app}`, `The Google login of ${mac} could not be taken out of the worker browser after the sign-in of ${app}.`);
    return r;
  }

  // The 1Password item of the app (src/sign-in-live.mjs browserPassword), after Google. One line for each try, never a value.
  async function viaPassword(app) {
    if (!password || isPlanted(app)) return { ok: false, why: 'off' };
    let r;
    try { r = await password(app); } catch { r = { ok: false, why: 'failed', reason: 'the 1Password step did not finish' }; }
    r = r ?? { ok: false, why: 'failed', reason: 'no answer' };
    if (r.why !== 'none') appendKept(outs(), { at: now(), app, mac, password: true, result: r.ok ? 'signed-in' : 'stopped', reason: r.ok ? '' : String(r.reason ?? r.why).slice(0, 160) });
    return r;
  }

  // The repair order once the new import did not help: Google, then 1Password. `via`: the step after which the app shows signed in, else null.
  async function repair(app, tried = []) {
    const answered = (step, r) => tried.push({ step, reason: r.ok ? STILL_OUT : String(r.reason ?? r.why).slice(0, 300) });
    const g = await viaGoogle(app);
    if (g.ok && await looks(app) === 'in') return { via: 'google', g, tried };
    if (google && !isPlanted(app)) answered('google', g);
    const p = await viaPassword(app);
    if (p.ok && await looks(app) === 'in') return { via: 'password', g, p, tried };
    if (p.why !== 'off') answered('password', p);
    return { via: null, g, p, tried };
  }

  // The new import. null when it ran; else why it did not: { why: 'keychain' | 'import-failed', reason }. Google and 1Password are tried either way.
  async function renew(app) {
    try { await (isPlanted(app) ? plant.reimport() : reimport(app)); clearAlarms(app); return null; }
    catch (e) {
      if (e?.refused) return { why: 'keychain', reason: 'the keychain did not give the key' };
      importAlarm(alarm, app, e);
      return { why: 'import-failed', reason: String(e?.message ?? e).slice(0, 200) };
    }
  }

  async function cycle(app, ticket) {
    const s = st(app);
    const seen = await looks(app);
    if (seen === 'down') { alarm(`engine:sign-in:${app}`, `The check page of ${app} did not load, or its server failed. The engine tries again later and asks no one.`); return { go: false, why: 'down' }; }
    if (seen === 'challenge') return { go: true, note: 'challenge' };
    if (seen === 'in') { s.okAt = now(); s.mode = 'ok'; clearAlarms(app); return { go: true }; }
    if (local) {
      const miss = await renew(app);
      if (!miss && await looks(app) === 'in') { s.okAt = now(); return { go: true, repaired: true }; }
      const f = await repair(app, [{ step: 'import', reason: miss?.reason ?? STILL_OUT }]);
      if (f.via) { s.okAt = now(); return { go: true, repaired: true, via: f.via }; }
      return { go: false, why: miss?.why ?? 'signed-out', tried: f.tried };
    }
    // Signed out. A relapse within an hour of the last good import counts.
    s.relapses = s.lastImport && now() - s.lastImport < HOUR_MS ? s.relapses + 1 : 0;
    s.mode = 'renew'; for (const t of [ticket, ...s.joining]) { s.waiting.add(t); open(s).tickets.add(t); }
    const good = via => {
      s.okAt = now(); s.mode = 'ok'; s.imports.push(now());
      const n = s.case.tickets.size; settle(app, s, { restarted: n }); s.waiting.clear();
      return { go: true, repaired: true, ...(via && { via }) };
    };
    s.tried = null;
    const imported = [];
    let miss = null;
    // A login that cannot be shared is imported no more; Google and 1Password are still tried before the question.
    if (s.relapses >= CANNOT_SHARE_AFTER) s.cannot = true;
    else {
      miss = await renew(app);
      if (!miss) {
        s.lastImport = now();
        if (await looks(app) === 'in') return good();
      }
      imported.push({ step: 'import', reason: miss?.reason ?? STILL_OUT });
    }
    const f = await repair(app, imported);
    if (f.via) { s.cannot = false; s.relapses = 0; return good(f.via); }
    s.tried = f.tried;
    // Nothing repaired it. A refused keychain keeps its own question; an import that failed for another cause is an alarm and a later try.
    if (miss?.why === 'keychain') { askAll(app, s, KEYCHAIN_CAUSE); return { go: false, why: 'keychain' }; }
    if (miss) { s.mode = 'ok'; return { go: false, why: 'import-failed' }; }
    if (s.cannot) { askAll(app, s, signInCause(app), { cannotShare: true }); return { go: false, why: 'cannot-be-shared' }; }
    // With no 1Password item for the app, a Mac signed out of Google is the one thing to ask.
    if (f.g.why === 'google-signed-out' && ['off', 'none'].includes(f.p.why)) { s.googleOut = true; askAll(app, s, googleCause(mac)); return { go: false, why: 'asked' }; }
    askAll(app, s, signInCause(app), { pick: f.g.why === 'account' && !!f.g.pick });
    return { go: false, why: 'asked' };
  }

  // Before a run starts: { go: true } or { go: false, why }. A run that needs a held or asked app waits and gets no tab for it.
  async function before(app, ticket) {
    const s = st(app);
    if (s.mode === 'held') return { go: false, why: 'held' };
    if (s.pending) { s.joining.add(ticket); if (s.case) { s.waiting.add(ticket); s.case.tickets.add(ticket); } await s.pending; }
    if (s.mode === 'held') return { go: false, why: 'held' };
    if (s.mode === 'asked') { s.waiting.add(ticket); open(s).tickets.add(ticket); askAll(app, s, s.cannot ? signInCause(app) : s.keychain ? KEYCHAIN_CAUSE : s.googleOut ? googleCause(mac) : signInCause(app), { cannotShare: s.cannot }); return { go: false, why: 'asked' }; }
    if (s.okAt && now() - s.okAt < FRESH_MS) return { go: true };
    const p = cycle(app, ticket).finally(() => { s.pending = null; s.joining.clear(); });
    s.pending = p.catch(() => {});
    return p;
  }

  // Each hour while the question is open, and at once when the owner answers: import again, look again, and close the question when it
  // works. { closed: <tickets that start again> } | null.
  async function poll(app, { force = false, no = false } = {}) {
    const s = st(app);
    if (s.mode !== 'asked') return null;
    if (no) { const n = s.case?.tickets.size ?? 0; settle(app, s, { restarted: 0, failed: 0, said: 'no' }); s.mode = 'held'; return { held: n }; }
    if (!force && now() - s.lastLook < HOUR_MS) return null;
    s.lastLook = now();
    let refused = false;
    if (!s.cannot) { try { await (isPlanted(app) ? plant.reimport() : reimport(app)); s.lastImport = now(); } catch (e) { refused = !!e?.refused; } }
    const seen = await looks(app);
    // While the keychain still refuses, only another step that signs a signed-out app in closes the question: an older login that still works
    // proves nothing.
    if (refused && seen !== 'out') return null;
    if (seen !== 'in') {
      if (s.cannot || !(await repair(app)).via) return null;
      s.googleOut = false;
    }
    const n = s.case?.tickets.size ?? s.waiting.size;
    close({ app, planted: isPlanted(app) });
    settle(app, s, { restarted: n }); s.waiting.clear(); s.asked = null; s.okAt = now(); s.mode = 'ok'; s.googleOut = false;
    return { closed: n };
  }

  // The planted case, once an hour: the stand-in app of the engine ends its login with 3 stand-in tickets waiting. In turn the new import
  // repairs it (no question), or it stays signed out (one planted question, closed by the engine itself and never shown to the owner).
  async function plantOnce(n) {
    plant.repairs = n % 2 === 0; plant.endLogin();
    const out = await Promise.all(plant.tickets.map(t => before(plant.name, t)));
    if (!plant.repairs && st(plant.name).mode === 'asked') { plant.restore(); await poll(plant.name, { force: true }); }
    st(plant.name).okAt = 0;
    return out;
  }

  // An engine that started again with a question open: the app is asked again at once, so the wait and the hourly look go on.
  function resume(app, { tickets = [], keychain = false, googleOut = false } = {}) {
    const s = st(app);
    if (s.mode === 'asked') return false;
    s.mode = 'asked'; s.keychain = keychain; s.googleOut = googleOut; s.lastLook = 0; s.asked = new Set(tickets);
    for (const t of tickets) { s.waiting.add(t); open(s).tickets.add(t); }
    open(s).questions = Math.max(open(s).questions, 1);
    return true;
  }
  // The owner answered and the login still does not work: the next run looks again from the start and asks again.
  const reset = app => state.delete(app);

  return { before, poll, plantOnce, resume, reset, state: app => st(app), cycle };
}
