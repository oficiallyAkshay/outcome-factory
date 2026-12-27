// Alerts to the phone: web push (RFC 8030, VAPID RFC 8292, payload encryption RFC 8291) with the engine's own keys, one stored
// subscription for each saved phone, and the three alerts the owner needs: a new question, no work left, and a stop. Built on
// node:crypto alone. The keys are made on this machine at first use and stay in its database: no route returns the private key.
// An alert passes through the phone maker's push service, so it names no ticket, question or person: only its kind, a count and
// the page to open. The send is injected (`fetch`), so a test swaps in a fake push service.
import { createCipheriv, createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { isIP } from 'node:net';
import { ownerPass, ACCEPTED, ACCEPTED_QUESTIONS } from './owner-alerts.mjs';
import { kvJson } from './kv-json.mjs';

const KEYS = 'push:keys';
const SUB = 'push:sub:';
const TOLD = 'push:told'; // the open questions an alert already named
const IDLE = 'push:idle'; // '1' once the "no work" alert went out, until work comes back
export const SETTLE_MS = 10_000; // questions that arrive within this time of the first one share one alert
export const IDLE_MS = 5 * 60_000; // no work for this long is "out of work"
const SEND_MS = 10_000;
const TTL = 3600;

const b64 = buf => Buffer.from(buf).toString('base64url');
const unb64 = s => Buffer.from(String(s), 'base64url');

// The VAPID keys: made on the first use and kept in the database. { privateKey (KeyObject), publicKey (base64url, 65 bytes) }.
export function keys(db) {
  const kept = db.kv(KEYS);
  const jwk = kept ? JSON.parse(kept) : (() => {
    const j = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
    db.kv(KEYS, JSON.stringify(j));
    return j;
  })();
  return { privateKey: createPrivateKey({ key: jwk, format: 'jwk' }), publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])) };
}

// A push address is an https address of a push service: never a local or numeric one, so a subscription cannot aim the engine at its own network.
export function endpointFault(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return 'endpoint is not an address'; }
  if (u.protocol !== 'https:' || u.username || u.password) return 'endpoint must be an https address';
  if (isIP(u.hostname.replace(/^\[|\]$/g, '')) || u.hostname === 'localhost' || !u.hostname.includes('.')) return 'endpoint must name a push service';
  return null;
}

const idOf = endpoint => createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
export function subscriptions(db) { return [...db.kvPrefixed(SUB).values()].map(v => JSON.parse(v)); }

/** Saves one phone's subscription: { endpoint, keys: { p256dh, auth } } as the browser's PushSubscription gives it. */
export function subscribe(db, sub) {
  const endpoint = String(sub?.endpoint ?? ''), p256dh = String(sub?.keys?.p256dh ?? ''), auth = String(sub?.keys?.auth ?? '');
  const fault = endpointFault(endpoint) ?? (unb64(p256dh).length !== 65 || unb64(p256dh)[0] !== 4 ? 'keys.p256dh must be a 65 byte public key' : unb64(auth).length !== 16 ? 'keys.auth must be 16 bytes' : null);
  if (fault) throw Object.assign(new Error(fault), { status: 400 });
  db.kv(`${SUB}${idOf(endpoint)}`, JSON.stringify({ endpoint, keys: { p256dh, auth } }));
  return subscriptions(db).length;
}
/** Removes a phone's subscription; true when it was saved. */
export const unsubscribe = (db, endpoint) => db.kvDelete(`${SUB}${idOf(String(endpoint ?? ''))}`);

// RFC 8291: the payload for one subscription, as one aes128gcm record.
export function encrypt(payload, { p256dh, auth }) {
  const ua = unb64(p256dh), secret = unb64(auth), salt = randomBytes(16);
  const as = createECDH('prime256v1'); as.generateKeys();
  const asPublic = as.getPublicKey();
  const ikm = Buffer.from(hkdfSync('sha256', as.computeSecret(ua), secret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

// RFC 8292: the Authorization header, a signed token for the push service's own origin.
function vapid(k, endpoint, subject, at) {
  const part = o => b64(JSON.stringify(o));
  const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(at / 1000) + 12 * 3600, sub: subject })}`;
  return `vapid t=${head}.${b64(sign('sha256', Buffer.from(head), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }))}, k=${k.publicKey}`;
}

// What an alert says, from its kind and count alone.
export const TEXT = {
  questions: a => `${a.count} question${a.count === 1 ? '' : 's'} wait`,
  idle: () => 'The factory has no work',
  alarm: a => `${a.count} thing${a.count === 1 ? ' needs' : 's need'} you`,
  stopped: () => 'The factory stopped',
  test: () => 'Test alert',
};
export const alertOf = (kind, count = 0) => ({ kind, ...((kind === 'questions' || kind === 'alarm') && { count }), text: TEXT[kind]({ count }), url: '/' });

/**
 * Sends one alert to each saved phone. A subscription the push service reports gone (404 or 410) is removed. A failed send is counted
 * and never thrown: a run never waits on a phone. Answers { sent, gone, failed }.
 */
export async function send(db, alert, { fetch = globalThis.fetch, subject = 'mailto:noreply@outcome-factory.invalid', now = Date.now } = {}) {
  const out = { sent: 0, gone: 0, failed: 0 };
  let subs, k;
  try { subs = subscriptions(db); k = subs.length ? keys(db) : null; } catch { return { ...out, failed: 1 }; }
  const payload = JSON.stringify({ kind: alert.kind, ...(alert.count != null && { count: alert.count }), text: alert.text, url: alert.url });
  await Promise.all(subs.map(async s => {
    try {
      const r = await fetch(s.endpoint, { method: 'POST', body: encrypt(payload, s.keys), signal: AbortSignal.timeout(SEND_MS),
        headers: { authorization: vapid(k, s.endpoint, subject, now()), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(TTL), urgency: 'high' } });
      if (r.status === 404 || r.status === 410) { unsubscribe(db, s.endpoint); out.gone++; }
      else if (r.status >= 200 && r.status < 300) { out.sent++; db.kv(ACCEPTED, String(now())); if (alert.kind === 'questions') db.kv(ACCEPTED_QUESTIONS, String(now())); }
      else out.failed++;
    } catch { out.failed++; }
  }));
  return out;
}

const openKeys = db => new Set(db.openQuestionIds().map(t => `${t}:${db.openQuestion(t)?.round}`));
const toldSet = db => { const l = kvJson(db, TOLD, null); return Array.isArray(l) ? new Set(l) : null; };

/**
 * The alerts of one engine: `look()` runs every few seconds and `stopping()` once, as the engine stops. `idle()` says whether the
 * factory has no work (nothing running and nothing to start) and is false while paused.
 */
export function createAlerts(db, { fetch, subject, idle = () => false, now = Date.now, settleMs = SETTLE_MS, idleMs = IDLE_MS, log = () => {} } = {}) {
  // True when a phone took the alert, or none is saved; a failed send is logged and left unmarked, so the next pass tries again.
  const go = async a => {
    const r = await send(db, a, { fetch, subject, now }).catch(e => { log(`alert not sent: ${e.message}`); return null; });
    if (!r) return false;
    if (r.failed && !r.sent) { log(`alert not sent: ${a.kind}, ${r.failed} failed`); return false; }
    return true;
  };
  let pending = null, idleSince = null;
  const alarmState = { pending: null };
  return {
    async look() {
      // Alarms only the owner can clear: one alert for each cause (src/owner-alerts.mjs). Paused or not.
      await ownerPass(db, { send: a => send(db, a, { fetch, subject, now }), alertOf, now, settleMs, state: alarmState }).catch(e => { log(`alarm alert not sent: ${e.message}`); });
      // Questions: those that are open and were not named yet. Answered ones fall out before the alert is made.
      const open = openKeys(db), told = toldSet(db);
      if (!told) { db.kv(TOLD, JSON.stringify([...open])); } // the first look only learns what is open: no alert for old questions
      else {
        const kept = [...told].filter(x => open.has(x));
        const fresh = [...open].filter(x => !told.has(x));
        if (!fresh.length) { pending = null; if (kept.length !== told.size) db.kv(TOLD, JSON.stringify(kept)); }
        else if (pending == null) pending = now();
        else if (now() - pending >= settleMs && await go(alertOf('questions', open.size))) { pending = null; db.kv(TOLD, JSON.stringify([...open])); }
      }
      // No work: told once, and again only after work came back.
      if (!idle()) { idleSince = null; db.kvDelete(IDLE); }
      else {
        idleSince ??= now();
        if (now() - idleSince >= idleMs && db.kv(IDLE) !== '1' && await go(alertOf('idle'))) db.kv(IDLE, '1');
      }
    },
    stopping: () => go(alertOf('stopped')),
  };
}
