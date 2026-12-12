// Secrets a run reads from 1Password. A runbook step names its items in `secrets`: [{ env, vault, item, field }]. The run reads
// only those items, only from a vault the config allows (adapters.agent.secretVaults; none set: none allowed), and gets each value
// as the environment variable `env`. The read never prompts: it needs a service account token (OP_SERVICE_ACCOUNT_TOKEN), and with
// none it fails with a plain reason instead of opening the 1Password app. Every value read is remembered in this process, and mask()
// replaces it in any text before the text leaves: a log line, a transcript, a comment, a question, a pull request, a commit message.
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

// The 1Password CLI as a reader: one field of one item, with the service account token alone, stdin closed. No token: a plain
// failure, and `op` is never started, so it cannot ask for the desktop app's unlock. run: the command runner (adapters/exec.mjs).
export function opReader({ env = process.env, run, timeout = 30_000 } = {}) {
  return async ({ vault, item, field }) => {
    const token = env[TOKEN_VAR] || held;
    if (!token) throw refused(`no 1Password service account token is set (${TOKEN_VAR}); the engine does not open the 1Password app to ask`);
    const out = await run('op', ['item', 'get', item, '--vault', vault, '--fields', `label=${field}`, '--reveal'], {
      env: { PATH: env.PATH ?? '', HOME: env.HOME ?? '', [TOKEN_VAR]: token, OP_BIOMETRIC_UNLOCK_ENABLED: 'false' }, bare: true, input: '', timeout,
    }).catch(e => { throw refused(`op could not read ${named({ vault, item, field })}: ${mask(e.message).replaceAll(token, MASK)}`); });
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
