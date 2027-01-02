// Secrets a run reads from 1Password. A runbook step names its items in `secrets`: [{ env, vault, item, field }]. The run reads
// only those items, only from a vault the config allows (adapters.agent.secretVaults; none set: none allowed), and gets each value
// as the environment variable `env`. The read never prompts: it needs a service account token (OP_SERVICE_ACCOUNT_TOKEN), and with
// none it fails with a plain reason instead of opening the 1Password app. Every value read is remembered in this process, and mask()
// replaces it in any text before the text leaves: a log line, a transcript, a comment, a question, a pull request, a commit message.
// A step on the engine machine also gets every key of those vaults (adapters/agent/vault-keys.mjs), listed by the reader's `vault`.
import { readFileSync } from 'node:fs';
import { DAY, clock } from './time.mjs';
import { connectApi } from '../cell/receiver/keys.mjs';
export const MASK = '[secret]';
export const TOKEN_VAR = 'OP_SERVICE_ACCOUNT_TOKEN';
const MIN = 4; // a shorter value is too common a string to mask by its text, so it is refused
const read = new Set();
// The token read from the user's shell at start (adapters/agent/claude-env.mjs): the Mac app loads no shell profile, so the engine
// it starts has none in its environment. Held here, never in process.env, so no child process inherits it.
let held = null;
export const holdToken = v => { held = typeof v === 'string' && v ? v : null; };

const refused = reason => Object.assign(new Error(`1Password read refused: ${reason}`), { kind: 'fatal' });
const sameRef = (a, b) => a.vault === b.vault && a.item === b.item && a.field === b.field;
const named = s => `${s.vault} / ${s.item} / ${s.field}`;

// The text with every value read in this process replaced by the mask; the longest first, so a value inside another goes too.
export function mask(text) {
  if (text == null || !read.size) return text;
  let out = String(text);
  for (const v of [...read].sort((a, b) => b.length - a.length)) out = out.split(v).join(MASK);
  return out;
}
// What leaves the machine in a ticket or a comment: secret values masked (mask), then each email address and each home folder path.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const HOME_ROOTS = ['Users', 'home'];
const HOME = new RegExp('(?:\\/(?:' + HOME_ROOTS.join('|') + ')\\/|[A-Za-z]:\\\\Users\\\\)[^\\s/\\\\:\'"`)\\]]+', 'g');
export function scrub(text) {
  if (text == null) return text;
  return String(mask(text)).replace(EMAIL, '[email]').replace(HOME, '[home]');
}
export const remember = v => { if (typeof v === 'string' && v.length >= MIN) read.add(v); };
export const forget = () => read.clear(); // tests only

// The faults of a step's `secrets` list, one plain sentence each; empty when it holds.
export function secretFaults(list, vaults = []) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ['"secrets" is not a list'];
  return list.flatMap((s, i) => {
    const at = `secret ${i + 1}`;
    if (!s || typeof s !== 'object') return [`${at} is not an object`];
    const out = ['vault', 'item', 'field'].filter(k => typeof s[k] !== 'string' || !s[k].trim()).map(k => `${at} has no "${k}"`);
    if (typeof s.env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(s.env)) out.push(`${at} has no "env" in capitals (the variable the run reads)`);
    else if (s.env === TOKEN_VAR) out.push(`${at} may not set ${TOKEN_VAR}`);
    if (typeof s.vault === 'string' && !vaults.includes(s.vault)) out.push(`${at} reads vault "${s.vault}", which the config does not allow (adapters.agent.secretVaults)`);
    return out;
  });
}

// The reads made in the last 24 hours, by reader and item name: { at, by, item }, never a value. Shown in the engine's status.
const reads = [];
const trim = now => { while (reads.length && reads[0].at < now - DAY) reads.shift(); };
export function readCounts(now = Date.now()) {
  trim(now);
  const out = {};
  for (const r of reads) { const k = `${r.by} | ${r.item}`; out[k] = (out[k] ?? 0) + 1; }
  return out;
}
// The one hold for 1Password's read limit, shared by every reader: no read is tried before it ends. The first refusal for the limit
// sets it, writes one log line and raises one alarm that names the end time. Without a time in the refusal, the next try is in an hour.
const LIMIT = /too many requests|rate.?limited/i;
const HOLD_DEFAULT = 3600_000;
let limitHold = null, limitAlarm = null;
export const onLimit = fn => { limitAlarm = fn; };
export const limitHeld = (now = Date.now()) => (limitHold && now < limitHold.until ? limitHold.until : null);
export const forgetLimit = () => { limitHold = null; reads.length = 0; };
const limitError = until => Object.assign(new Error(`1Password read refused: the daily read limit is used up; no read is tried before ${clock(until)}`), { retryAt: until, limited: true });
function holdLimit(message, now) {
  const m = /try again in\s+(\d+)\s*(second|minute|hour)/i.exec(message);
  const ms = m ? Number(m[1]) * { second: 1000, minute: 60_000, hour: 3600_000 }[m[2].toLowerCase()] : HOLD_DEFAULT;
  const until = now + Math.max(ms, 60_000);
  if (limitHold && now < limitHold.until) return limitHold.until;
  limitHold = { until };
  const text = `1Password's read limit is used up: no 1Password read is tried before ${clock(until)}; steps that need an item wait for it`;
  console.log(text);
  limitAlarm?.({ key: 'op-limit', text, until });
  return until;
}

// The 1Password CLI as a reader: one field of one item, with the service account token alone, stdin closed. No token: a plain
// failure, and `op` is never started, so it cannot ask for the desktop app's unlock. run: the command runner (adapters/exec.mjs).
// by: the name of this reader, counted with the item name (never a value) for the status.
export function opReader({ env = process.env, run, timeout = 30_000, by = 'engine', now = Date.now } = {}) {
  const tokenOf = () => env[TOKEN_VAR] || held;
  const noToken = () => refused(`no 1Password service account token is set (${TOKEN_VAR}); the engine does not open the 1Password app to ask`);
  // One call of op with the token alone and stdin closed; `item` names the read for the count, `failed` its failure, never a value.
  const op = async (token, args, item, failed) => {
    const wait = limitHeld(now());
    if (wait) throw limitError(wait);
    reads.push({ at: now(), by, item });
    trim(now());
    return run('op', args, {
      env: { PATH: env.PATH ?? '', HOME: env.HOME ?? '', [TOKEN_VAR]: token, OP_BIOMETRIC_UNLOCK_ENABLED: 'false' }, bare: true, input: '', timeout,
    }).catch(e => {
      const msg = mask(e.message).replaceAll(token, MASK);
      if (LIMIT.test(msg)) throw limitError(holdLimit(msg, now()));
      throw refused(`${failed}: ${msg}`);
    });
  };
  const reader = async ({ vault, item, field }) => {
    const token = tokenOf();
    if (!token) throw noToken();
    const out = await op(token, ['item', 'get', item, '--vault', vault, '--fields', `label=${field}`, '--reveal'], `${vault} / ${item}`, `op could not read ${named({ vault, item, field })}`);
    return String(out).replace(/\r?\n$/, '');
  };
  // Every item of one vault whose title `want` keeps, as [{ title, fields }]: one read for the vault's list, then one for each kept
  // item, VAULT_READS at a time. An item `want` drops is never read. A read that fails names the vault, never a value.
  reader.vault = async (vault, want = () => true) => {
    const token = tokenOf();
    if (!token) throw noToken();
    const json = async (args, item) => {
      const out = await op(token, args, `${vault} / ${item}`, `op could not read the vault ${vault}`);
      try { return JSON.parse(String(out)); } catch { throw refused(`op gave no list for the vault ${vault}`); }
    };
    const list = await json(['item', 'list', '--vault', vault, '--format', 'json'], '(list)');
    if (!Array.isArray(list)) throw refused(`op gave no list for the vault ${vault}`);
    const kept = list.filter(i => typeof i?.id === 'string' && typeof i?.title === 'string' && want(i.title));
    const out = new Array(kept.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(VAULT_READS, kept.length) }, async () => {
      while (next < kept.length) {
        const n = next++, i = kept[n];
        const item = await json(['item', 'get', i.id, '--vault', vault, '--format', 'json', '--reveal'], i.title);
        out[n] = { title: i.title, fields: Array.isArray(item?.fields) ? item.fields : [], ...(item?.version != null && { version: item.version }) };
      }
    }));
    return out;
  };
  return reader;
}
// 1Password Connect as the reader (adapters.agent.connect: { host, tokenFile }). With it set the engine reads 1Password only through
// Connect's HTTP API (the calls of cell/receiver/keys.mjs connectApi) and never starts `op`, also when Connect fails: a failure is a
// short wait (retryAt) and one alarm that names Connect. The token is read from its file at each read: never from the config, never
// logged, never given to a step (isEngineToken). The direct read limit hold does not apply: Connect has no such limit.
let connectHeld = null, connectAlarm = null;
export const onConnectFault = fn => { connectAlarm = fn; };
const CONNECT_WAIT = 60_000;
export const connectFaults = c => (c === undefined ? [] : !c || typeof c !== 'object' || typeof c.host !== 'string' || !/^https?:\/\//.test(c.host) || typeof c.tokenFile !== 'string' || !c.tokenFile.trim()
  ? ['adapters.agent.connect must be { "host": "http://...", "tokenFile": "<path>" }'] : []);
export function connectReader({ connect, readFile = p => readFileSync(p, 'utf8'), fetchImpl = fetch, by = 'engine', now = Date.now, timeoutMs = 10_000 } = {}) {
  // One hold for every read: a read inside the wait is refused at once, with no call and no new alarm, so one outage raises one alarm.
  let hold = null;
  const fail = why => {
    const until = now() + CONNECT_WAIT;
    hold = { until, why };
    const text = `1Password Connect could not be read (${why}); the engine does not read 1Password directly, so steps that need an item wait and try again at ${clock(until)}`;
    connectAlarm?.({ key: 'op-connect', text });
    return Object.assign(new Error(`1Password Connect read refused: ${why}`), { retryAt: until, connect: true });
  };
  // One read: the token from its file, then fn(api). The message is masked and never holds the token.
  const withApi = async (item, fn) => {
    if (hold && now() < hold.until) throw Object.assign(new Error(`1Password Connect read refused: ${hold.why}`), { retryAt: hold.until, connect: true });
    let token;
    try { token = readFile(connect.tokenFile).trim(); } catch { throw fail('its token file cannot be read'); }
    if (!token) throw fail('its token file is empty');
    connectHeld = token;
    const api = connectApi({ host: connect.host, token, fetchImpl, timeoutMs });
    reads.push({ at: now(), by, item });
    trim(now());
    try { return await fn(api); } catch (e) { throw fail(mask(String(e?.message ?? e)).replaceAll(token, MASK).replace(/\s+/g, ' ').slice(0, 200)); }
  };
  const reader = ({ vault, item, field }) => withApi(`${vault} / ${item}`, async api => {
    const full = await api.named(vault, item);
    const v = (full?.fields ?? []).find(f => f.label === field)?.value;
    if (typeof v !== 'string') throw new Error(`no item ${named({ vault, item, field })}`);
    return v.replace(/\r?\n$/, '');
  });
  reader.vault = (vault, want = () => true) => withApi(`${vault} / (vault)`, async api => {
    const at = await api.items(vault), list = await api.call(at);
    if (!Array.isArray(list)) throw new Error(`no list for the vault ${vault}`);
    const kept = list.filter(i => typeof i?.id === 'string' && typeof i?.title === 'string' && want(i.title));
    return Promise.all(kept.map(async i => { const item = await api.call(`${at}/${encodeURIComponent(i.id)}`); return { title: i.title, fields: Array.isArray(item?.fields) ? item.fields : [], ...(item?.version != null && { version: item.version }) }; }));
  });
  return reader;
}
// The reader of this engine: Connect when adapters.agent.connect is set, else the 1Password CLI (opReader).
export const secretReaderOf = ({ connect, ...rest } = {}) => (connect ? connectReader({ connect, by: rest.by, now: rest.now, fetchImpl: rest.fetchImpl, readFile: rest.readFile }) : opReader(rest));
const VAULT_READS = 4; // the reads of one vault's items that run at once
// True for the token the engine reads 1Password with: no step gets it, whatever item holds it.
export const isEngineToken = v => typeof v === 'string' && v !== '' && (v === (process.env[TOKEN_VAR] || held) || v === connectHeld);

// The reader a run gets: it reads only the items its step named, from an allowed vault, and remembers each value to mask it.
export function guardedReader(list, vaults, reader) {
  const faults = secretFaults(list, vaults);
  if (faults.length) throw refused(faults.join('; '));
  return async ref => {
    if (!list.some(s => sameRef(s, ref))) throw refused(`${named(ref)} is not named in this step's "secrets"`);
    const v = await reader(ref);
    if (typeof v !== 'string' || v.length < MIN) throw refused(`${named(ref)} gave a value shorter than ${MIN} characters, too short to mask`);
    remember(v);
    return v;
  };
}

// The environment variables a step's run gets: { [env]: value } for each named item. No list: none, and nothing is read.
export async function secretEnv(list, { vaults = [], reader } = {}) {
  if (!list?.length) return {};
  const get = guardedReader(list, vaults, reader);
  const out = {};
  for (const s of list) out[s.env] = await get(s);
  return out;
}
