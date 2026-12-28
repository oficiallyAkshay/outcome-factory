// Secrets a run reads from 1Password. A runbook step names its items in `secrets`: [{ env, vault, item, field }]. The run reads
// only those items, only from a vault the config allows (adapters.agent.secretVaults; none set: none allowed), and gets each value
// as the environment variable `env`. The read never prompts: it needs a service account token (OP_SERVICE_ACCOUNT_TOKEN), and with
// none it fails with a plain reason instead of opening the 1Password app. Every value read is remembered in this process, and mask()
// replaces it in any text before the text leaves: a log line, a transcript, a comment, a question, a pull request, a commit message.
import { DAY } from './time.mjs';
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
const limitError = until => Object.assign(new Error(`1Password read refused: the daily read limit is used up; no read is tried before ${new Date(until).toISOString()}`), { retryAt: until, limited: true });
function holdLimit(message, now) {
  const m = /try again in\s+(\d+)\s*(second|minute|hour)/i.exec(message);
  const ms = m ? Number(m[1]) * { second: 1000, minute: 60_000, hour: 3600_000 }[m[2].toLowerCase()] : HOLD_DEFAULT;
  const until = now + Math.max(ms, 60_000);
  if (limitHold && now < limitHold.until) return limitHold.until;
  limitHold = { until };
  const text = `1Password's read limit is used up: no 1Password read is tried before ${new Date(until).toISOString()}; steps that need an item wait for it`;
  console.log(text);
  limitAlarm?.({ key: 'op-limit', text });
  return until;
}

// The 1Password CLI as a reader: one field of one item, with the service account token alone, stdin closed. No token: a plain
// failure, and `op` is never started, so it cannot ask for the desktop app's unlock. run: the command runner (adapters/exec.mjs).
// by: the name of this reader, counted with the item name (never a value) for the status.
export function opReader({ env = process.env, run, timeout = 30_000, by = 'engine', now = Date.now } = {}) {
  return async ({ vault, item, field }) => {
    const token = env[TOKEN_VAR] || held;
    if (!token) throw refused(`no 1Password service account token is set (${TOKEN_VAR}); the engine does not open the 1Password app to ask`);
    const wait = limitHeld(now());
    if (wait) throw limitError(wait);
    reads.push({ at: now(), by, item: `${vault} / ${item}` });
    trim(now());
    const out = await run('op', ['item', 'get', item, '--vault', vault, '--fields', `label=${field}`, '--reveal'], {
      env: { PATH: env.PATH ?? '', HOME: env.HOME ?? '', [TOKEN_VAR]: token, OP_BIOMETRIC_UNLOCK_ENABLED: 'false' }, bare: true, input: '', timeout,
    }).catch(e => {
      const msg = mask(e.message).replaceAll(token, MASK);
      if (LIMIT.test(msg)) throw limitError(holdLimit(msg, now()));
      throw refused(`op could not read ${named({ vault, item, field })}: ${msg}`);
    });
    return String(out).replace(/\r?\n$/, '');
  };
}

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

// The items a repository's steps may read (adapters.agent.repoSecrets[repo]: [{ env, vault, item, field }]); none set: none. A step
// gets exactly these for its own run, on this machine or on a Railway cell, and is refused any other item (guardedReader).
export const grantOf = (grants, repo) => (repo && grants && Object.hasOwn(grants, repo) && Array.isArray(grants[repo]) ? grants[repo] : []);
// The item the 1Password CLI says it does not hold: the item is missing, which no retry on another machine changes.
const NO_ITEM = /isn't an item|is not an item|isn.t a field|not found|no item|could not be found|doesn't exist/i;
export const itemMissing = e => NO_ITEM.test(String(e?.message ?? e));
// The one question to the owner when an allowed item is not in the vault: it names the sign-in, never a value.
export function missingQuestion(s, repo) {
  const what = `${s.vault} / ${s.item}`;
  return Object.assign(new Error(`the 1Password item ${what} that steps of ${repo ?? 'this repository'} may read does not exist`), {
    kind: 'fatal', blocked: true, noMove: true,
    question: {
      text: `Add the sign-in "${s.item}" to the 1Password vault "${s.vault}"?`.slice(0, 120),
      body: `Steps of ${repo ?? 'this repository'} may read the item "${s.item}" (field "${s.field}") from the vault "${s.vault}", and the vault holds no such item. The step needs it as ${s.env}. It stays on this machine's queue until the item exists; it does not move to another machine.`,
      choices: [], files: [], lost: [], class: 'accounts', suggestion: `Add the item "${s.item}" with a field "${s.field}" to "${s.vault}", then answer here.`,
      evidence: `1Password read of ${what} / ${s.field} found no item. No value was read.`,
    },
  });
}
// The values of a repository's granted items as { [env]: value }, read once for a run and masked from then on. An item that does
// not exist ends the step with the one question above. `extra`: the step's own items, read only when the grant holds them too.
export async function grantedEnv(grant, { vaults = [], reader, repo } = {}) {
  if (!grant?.length) return {};
  const get = guardedReader(grant, vaults, reader);
  const out = {};
  for (const s of grant) {
    try { out[s.env] = await get(s); } catch (e) { throw itemMissing(e) ? missingQuestion(s, repo) : e; }
  }
  return out;
}
