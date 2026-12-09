// Event intake: signed webhooks from Linear and GitHub, and a poll with a cursor for when a hook is missed.
// Each payload becomes one engine event with a stable key, so a webhook and a pull of the same change add it once.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { linear, MARKER } from '../adapters/tracker/linear.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { backoff } from './runner.mjs';

const LIMIT = 1 << 20; // 1 MiB of body at most

// The intake key-value table (created by db migration 6): cursors and the Linear id → identifier map.
export const cursor = (db, name, value) => db.kv(name, value);

// HMAC SHA-256 of the exact body, hex; GitHub puts "sha256=" in front.
export function verify(secret, raw, signature) {
  if (!secret || typeof signature !== 'string') return false;
  const got = signature.replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/i.test(got)) return false;
  const want = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(want, Buffer.from(got, 'hex'));
}

// The webhook's issue goes through the Linear adapter's own mapping (job labels, state map), so a
// webhook and a pull make the same ticket. A webhook carries no blockers, so it leaves them as they are.
export function fromLinear(body, { db, tracker = linear({}) } = {}) {
  const d = body?.data;
  if (!d) return null;
  if (body.type === 'Issue' && ['create', 'update', 'remove'].includes(body.action)) {
    const removed = body.action === 'remove';
    if (db && d.id && d.identifier) cursor(db, `linear-id:${d.id}`, d.identifier);
    const parent = d.parent?.identifier ?? (db && d.parentId ? cursor(db, `linear-id:${d.parentId}`) : null);
    // A webhook carries no children: a parent the engine knows (it has a child) stays a parent, so it keeps its review job.
    const kids = db && d.identifier ? db.tickets('parent=?', d.identifier).length : 0;
    const issue = { ...d, ...(removed ? { removed } : {}), project: d.project ?? null, parent: parent ? { identifier: parent } : null,
      inverseRelations: { nodes: [] }, labels: { nodes: d.labels ?? [] }, children: { nodes: kids ? [{ id: 'known' }] : [] } };
    const { blockers, parent: _, ...t } = tracker.toTicket(issue);
    const payload = { ...t, ...(parent ? { parent } : {}) };
    // A removal keeps its own key: the last update of the same issue shares its updatedAt.
    return { key: `linear:${d.identifier}:${d.updatedAt}${removed ? ':removed' : ''}`, source: 'linear', type: 'ticket.upsert', ticket: d.identifier, payload };
  }
  if (body.type === 'Comment' && body.action === 'create') {
    if (d.body?.includes(MARKER)) return null; // the engine's own comment, never a note
    const ticket = d.issue?.identifier ?? (db && d.issueId ? cursor(db, `linear-id:${d.issueId}`) : null);
    return { key: `linear:comment:${d.id}`, source: 'linear', type: 'note', ticket, payload: { text: d.body } };
  }
  return null;
}

// The ticket of a branch: a branch the engine named (<prefix><ticket>) is its ticket; any other branch or a title
// is read for an id such as ENG-12.
const ticketIn = prefix => (branch, ...texts) => {
  if (branch?.startsWith(prefix) && branch.length > prefix.length) return branch.slice(prefix.length);
  for (const t of [branch, ...texts]) { const m = t?.match(/\b([A-Za-z][A-Za-z0-9]*-\d+)\b/); if (m) return m[1].toUpperCase(); }
  return null;
};

export function fromGithub(event, body, { prefix = 'of/', ticketFor = ticketIn(prefix) } = {}) {
  const repo = body?.repository?.full_name;
  if (event === 'pull_request' && body.action === 'closed' && body.pull_request?.merged) {
    const pr = body.pull_request;
    return { key: `github:${repo}#${pr.number}:merged`, source: 'github', type: 'pr.merged', ticket: ticketFor(pr.head?.ref, pr.title),
      payload: { repo, number: pr.number, sha: pr.merge_commit_sha, branch: pr.head?.ref, url: pr.html_url } };
  }
  if (event === 'check_run' && body.action === 'completed') {
    const c = body.check_run;
    const prs = (c.pull_requests ?? []).map(p => p.number);
    const branch = c.pull_requests?.[0]?.head?.ref ?? c.check_suite?.head_branch;
    return { key: `github:${repo}:check:${c.id}:${c.conclusion}`, source: 'github', type: 'check.finished', ticket: ticketFor(branch),
      payload: { repo, name: c.name, conclusion: c.conclusion, sha: c.head_sha, branch, prs, url: c.html_url } };
  }
  return null;
}

export const readRaw = req => new Promise((ok, no) => {
  const parts = []; let n = 0;
  // Over the limit: keep the socket and drain the rest unstored, so the 413 reaches the client. The reply does not close the connection:
  // a close while the client still writes resets the socket (ECONNRESET on Node 24) and the client never sees the 413.
  req.on('data', d => { n += d.length; if (n > LIMIT) { parts.length = 0; no(Object.assign(new Error('too large'), { status: 413, code: 'payload_too_large' })); } else if (n <= LIMIT) parts.push(d); });
  req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
  req.on('error', no); req.on('aborted', () => no(Object.assign(new Error('aborted'), { status: 400 })));
});

// The /hooks/<source> handler. Secrets come from the environment; a hook with no secret takes nothing.
export function createHooks(db, { linear: linearSecret = process.env.OF_LINEAR_WEBHOOK_SECRET, github: githubSecret = process.env.OF_GITHUB_WEBHOOK_SECRET,
  now = () => Date.now(), maxSkew = 60_000, tracker, prefix, ticketFor } = {}) {
  const reply = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const sources = {
    linear: { secret: linearSecret, sig: h => h['linear-signature'],
      toEvent: (body) => {
        // Linear signs a timestamp in the body; an old one is a replay.
        if (typeof body.webhookTimestamp !== 'number' || Math.abs(now() - body.webhookTimestamp) > maxSkew) return { refuse: 'stale' };
        return fromLinear(body, { db, ...(tracker ? { tracker } : {}) });
      } },
    github: { secret: githubSecret, sig: h => h['x-hub-signature-256'], toEvent: (body, h) => fromGithub(h['x-github-event'], body, { ...(prefix && { prefix }), ...(ticketFor && { ticketFor }) }) },
  };
  // names: the sources served at /hooks/<name>.
  return Object.assign(async (req, res, name) => {
    const s = sources[name];
    if (!s) return reply(res, 404, { error: 'no hook', code: 'not_found' });
    if (!s.secret) return reply(res, 503, { error: 'hook has no secret', code: 'unavailable' });
    let raw;
    try { raw = await readRaw(req); } catch (e) { return reply(res, e.status ?? 400, { error: e.message, code: e.code ?? 'bad_request' }, e.close ? { connection: 'close' } : {}); }
    if (!verify(s.secret, raw, s.sig(req.headers))) return reply(res, 401, { error: 'signature', code: 'unauthorized' });
    let body;
    try { body = JSON.parse(raw); } catch { return reply(res, 400, { error: 'json', code: 'bad_request' }); }
    let ev;
    try { ev = s.toEvent(body, req.headers); } catch { return reply(res, 400, { error: 'bad hook body', code: 'bad_request' }); }
    if (ev?.refuse) return reply(res, 401, { error: ev.refuse, code: 'unauthorized' });
    if (!ev) return reply(res, 202, { ignored: true });
    return reply(res, 200, { added: db.addEvent(ev), key: ev.key });
  }, { names: Object.keys(sources) });
}

// Run fn one at a time; calls that come while a run waits to start share it, a call during a run queues one more.
export function serial(onError = () => {}) {
  let chain = Promise.resolve();
  return fn => {
    let queued = false;
    return () => {
      if (queued) return chain;
      queued = true;
      chain = chain.then(async () => { queued = false; try { await fn(); } catch (e) { onError(e); } });
      return chain;
    };
  };
}

// What the last tracker calls did, kept in the intake table: { ok: last success (ms), error: last error or null, failures: in a row }.
const calls = ['pull', 'push'];
function record(db, call, err) {
  const prev = trackerHealth(db)?.[call] ?? {};
  const next = err ? { ...prev, error: err.message, failures: (prev.failures ?? 0) + 1, at: Date.now() } : { ok: Date.now(), error: null, failures: 0 };
  cursor(db, `tracker:${call}`, JSON.stringify(next));
  // Five failures in a row raise an alarm the stream sends; the next success clears it.
  if (err && next.failures >= 5) db.alarm({ key: `tracker:${call}`, text: `the tracker ${call} failed ${next.failures} times in a row: ${err.message}` });
  else if (!err) db.clearAlarm?.(`tracker:${call}`);
}
export function trackerHealth(db) {
  const out = {};
  for (const c of calls) { const v = cursor(db, `tracker:${c}`); if (v) out[c] = JSON.parse(v); }
  return Object.keys(out).length ? out : null;
}

// One loop turn: pull from the tracker, tick the controller, push back. A failing pull or push
// (no LINEAR_API_KEY, Linear down) logs one line, is recorded for status and /api/stats, and never stops the tick, so events posted to
// /api/events still become tickets and jobs.
// After a failed pull the next pull waits, doubling per failure in a row (see backedOff), so a down or rate-limited tracker is not hit every tick.
// With webhooks registered (hooked), the pull is a slow fallback: once per webhooks.fallbackMinutes (default in src/policy.mjs).
export async function pullAndTick({ cfg, db, adapters, ctl, hooked = false }, { warn = m => console.error(m), pull: pulls = true } = {}) {
  // { pull: false } is the event wake: tick, then push at once; the pull stays on the slow beat.
  if (cfg.paused) return ctl.tick(); // paused: read and serve only; the tick ends running sessions and starts no job
  const pull = trackerHealth(db)?.pull;
  const due = !hooked || Date.now() - (pull?.ok ?? 0) >= (cfg.webhooks?.fallbackMinutes != null ? cfg.webhooks.fallbackMinutes * 60_000 : DEFAULT_POLICY.webhookFallback);
  // After failures in a row the pull waits base * 2^failures (base cfg.pullBackoffSeconds, at most cfg.pullBackoffMaxMinutes; defaults in src/policy.mjs) from the last failure.
  const wait = pull?.failures ? backoff(pull.failures + 1, cfg.pullBackoffSeconds != null ? cfg.pullBackoffSeconds * 1000 : DEFAULT_POLICY.pullBackoff, cfg.pullBackoffMaxMinutes != null ? cfg.pullBackoffMaxMinutes * 60_000 : DEFAULT_POLICY.pullBackoffMax) : 0;
  const backedOff = wait > 0 && Date.now() - (pull.at ?? 0) < wait;
  if (pulls && adapters.tracker && due && !backedOff) {
    // The read position moves in the transaction that stores the events, so a crash between the two replays or loses none.
    try { const evs = await adapters.tracker.pull(db); db.tx(() => { for (const ev of evs) db.addEvent(ev); evs.commit?.(); }); record(db, 'pull'); } catch (e) { warn(`tracker pull failed: ${e.message}`); record(db, 'pull', e); }
  }
  const started = await ctl.tick();
  if (adapters.tracker?.push) {
    try { await adapters.tracker.push(db); record(db, 'push'); } catch (e) { warn(`tracker push failed: ${e.message}`); record(db, 'push', e); } // stage changes and questions back to the tracker
  }
  return started;
}

// Named periodic work with live due-times. `tasks` maps a name to { hours(): the interval now (0 or less is off), first: ms from start to the
// first run (default one interval), run }. `due()` reads the live config through those functions and runs what is due; while `paused()` is true
// it runs nothing. Call it from one timer. A change to an interval takes effect at the next call.
export function periodic(tasks, { paused = () => false, now = Date.now } = {}) {
  const start = now();
  const last = {};
  return async function due() {
    if (paused()) return [];
    const ran = [];
    for (const [name, t] of Object.entries(tasks)) {
      const ms = Number(t.hours()) * 3600_000;
      if (!(ms > 0)) continue;
      const since = last[name] ?? start;
      if (now() - since < (last[name] === undefined ? (t.first ?? ms) : ms)) continue;
      last[name] = now();
      ran.push(name);
      // Not awaited: one slow task (a learning pass, a hung update) never holds the others. Each run has its own serial wrapper.
      try { Promise.resolve(t.run()).catch(e => console.error(`${name}: ${e?.message ?? e}`)); } catch (e) { console.error(`${name}: ${e?.message ?? e}`); }
    }
    return ran;
  };
}
