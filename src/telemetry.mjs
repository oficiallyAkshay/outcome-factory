// The engine's usage and error events to PostHog. Every event and field must be on the one allowlist
// (telemetry-allowlist.json, which the Mac app bundles and reads too), and nothing is sent unless the consent file the
// app writes (<home>/consent.json: { "usage": true|false, "install_id": "<uuid>" }) says usage sharing is on.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { engineHome } from './claim.mjs';

export const ALLOWLIST = JSON.parse(readFileSync(new URL('./telemetry-allowlist.json', import.meta.url), 'utf8'));
const { version: PKG_VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** The cause of an engine_fault that names none of its own, one row for each kind on the allowlist (a test fails a kind with no row). */
export const FAULT_CAUSE = { crash: 'crash', uncaught: 'uncaught', loop: 'loop', stuck: 'stuck', idle: 'idle', slow: 'slow', connect: 'connect' };

/** The cause of an app_fault, one row for each kind on the allowlist (a test fails a kind with no row). */
export const APP_FAULT_CAUSE = { crash: 'crash', uncaught: 'uncaught', slow: 'slow', shown: 'shown', onboarding: 'onboarding', engine_crash: 'engine_crash', engine_exit: 'engine_exit', node: 'node', start: 'start', port: 'port', missing: 'missing', update: 'update' };

export const DEFAULT_HOST = 'https://us.i.posthog.com';
export const consentFile = (home = engineHome()) => join(home, 'consent.json');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^\d+(\.\d+){0,3}$/;
// A path, an email, a title (any space), a home or drive path: never sent, whatever field it sits in.
const personal = s => /[\s/\\@~:]/.test(s);

const refuse = (at, why) => { throw new Error(`telemetry refused: ${at} ${why}`); };
const notListed = at => { throw new Error(`${at} is not on the telemetry allowlist`); };

// A file of our own code, relative to the source folder (src/engine.mjs): never absolute, never up a folder, never a space.
const SOURCE = /^(?:src|bin|adapters)(?:\/[a-z0-9][a-z0-9_-]*)+\.m?js$/;
const SYMBOL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
// A file of the Mac app or its pages (mac/Board.swift, web/views/status.js): the app's own type, since `source` refuses these folders.
const APP_SOURCE = /^(?:mac|web)(?:\/[A-Za-z0-9][\w-]*)*\/[A-Za-z0-9][\w-]*\.(?:swift|m?js|html|css)$/;

// A fault's place and kind, `<file>:<kind>` (src/git.mjs:stuck): the form SwarmJanitor reads. The one place a colon is allowed.
const PLACE = /^((?:src|bin|adapters)(?:\/[a-z0-9][a-z0-9_-]*)+\.m?js):(crash|uncaught|loop|stuck|idle|slow|connect)$/;

function check(f, v, at) {
  if (f.type === 'place') { if (typeof v !== 'string' || !PLACE.test(v)) refuse(at, 'is not a code place and kind'); return v; }
  if (f.type === 'source') { if (typeof v !== 'string' || !SOURCE.test(v)) refuse(at, 'is not a file of our own code'); return v; }
  if (f.type === 'app_source') { if (typeof v !== 'string' || !APP_SOURCE.test(v)) refuse(at, 'is not a file of the app\'s own code'); return v; }
  if (typeof v === 'string' && personal(v)) refuse(at, 'holds a path, an email or a title');
  switch (f.type) {
    case 'symbol': if (typeof v !== 'string' || v.length > 80 || !SYMBOL.test(v)) refuse(at, 'is not a function name'); return v;
    case 'number': if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) refuse(at, 'is not a number zero or above'); return v;
    case 'boolean': if (typeof v !== 'boolean') refuse(at, 'is not true or false'); return v;
    case 'word': if (!f.values.includes(v)) refuse(at, 'is not one of its listed words'); return v;
    case 'version': if (typeof v !== 'string' || !VERSION.test(v)) refuse(at, 'is not a version'); return v;
    case 'counts': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) refuse(at, 'is not a set of counts');
      for (const [k, n] of Object.entries(v)) {
        if (!f.keys.includes(k)) notListed(`${at}.${k}`);
        check({ type: 'number' }, n, `${at}.${k}`);
      }
      return v;
    }
    case 'group': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) refuse(at, 'is not a group');
      const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, f.fields[k] ? check(f.fields[k], x, `${at}.${k}`) : notListed(`${at}.${k}`)]));
      for (const [k, g] of Object.entries(f.fields)) if (g.required && v[k] === undefined) refuse(`${at}.${k}`, 'is required and missing');
      return out;
    }
    default: return refuse(at, `has an unknown type ${f.type}`);
  }
}

const testBuild = () => Boolean(process.env.NODE_TEST_CONTEXT) || process.env.OF_TELEMETRY_TEST === '1';

/** One PostHog event, checked field by field against the allowlist; throws on anything not listed or personal. */
export function buildEvent(name, props = {}, { installId, version = PKG_VERSION, os = process.versions.node, isTest = testBuild(), at = new Date() } = {}) {
  const ev = Object.hasOwn(ALLOWLIST.events, name) ? ALLOWLIST.events[name] : notListed(name);
  if (typeof installId !== 'string' || !UUID.test(installId)) refuse('install id', 'is not a random install id');
  // An engine fault names the cause of its kind or of its code: the word unknown is never sent (src/faults.mjs gives a fault with no known code its kind's row).
  if (name === 'engine_fault' && props.cause === 'unknown') refuse(`${name}.cause`, 'is unknown: name the cause of the kind');
  const properties = check({ type: 'group', fields: ev.fields }, props, name);
  check(ALLOWLIST.common.app_version, version, 'app_version');
  check(ALLOWLIST.common.os_version, os, 'os_version');
  Object.assign(properties, {
    is_test: isTest === true, app_version: version, os_version: os, $lib: 'outcome-factory-engine',
    $geoip_disable: true, $process_person_profile: false, $ip: null,
  });
  return { event: name, distinct_id: installId, properties, timestamp: at.toISOString() };
}

/** The app's consent file: { usage, installId }, or null when it is missing or unreadable. */
export function readConsent(file = consentFile()) {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    return { usage: c?.usage === true, installId: c?.install_id };
  } catch { return null; }
}

/** Send one event, only when the consent file says usage sharing is on and a PostHog key is set. Never throws on a
 *  network fault; throws when the event is not on the allowlist. */
export async function send(name, props = {}, {
  consentFile: file = consentFile(), key = process.env.OF_POSTHOG_KEY ?? '', host = process.env.OF_POSTHOG_HOST || DEFAULT_HOST,
  fetch: doFetch = globalThis.fetch, ...opts
} = {}) {
  const c = readConsent(file);
  if (!c?.usage || !c.installId || !key || !host.startsWith('https://')) return { sent: 0 };
  const event = buildEvent(name, props, { ...opts, installId: c.installId });
  try {
    const r = await doFetch(`${host.replace(/\/+$/, '')}/batch/`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: key, batch: [event] }), signal: AbortSignal.timeout(10_000),
    });
    return r.ok ? { sent: 1 } : { sent: 0, error: `PostHog answered ${r.status}` };
  } catch (e) { return { sent: 0, error: e.message }; }
}
