// One command of a question, run on this machine: the part that runs a process, and the part that proves the owner pressed.
// The engine runs a command here itself (src/command-run.mjs) and a Mac runs it through its receiver (POST /command in index.mjs):
// both use this file, so there is one way to start, watch and stop a command. Only node built-ins: a cell holds no engine code.
//
// The press. The engine signs each step with the token it shares with this receiver: HMAC over the ticket, the round, the fingerprint
// of what the card showed and the time. A request without a good signature, with an old time or with a fingerprint that is not the
// hash of the commands it carries is refused. The engine signs only inside a run that the owner's press started.
import { spawn } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { globalShapes } from '../../src/credential-shapes.mjs';

export const IDLE_MS = 10 * 60_000; // a step that prints nothing for this long fails
export const PROMPT_MS = 3000; // a last line that asks a question and nothing new for this long: the step asks for input
export const KILL_MS = 3000; // from the first signal to the last on a stopped step
export const OUTPUT_BYTES = 64 * 1024; // the tail of the output that is kept
export const PRESS_MAX_AGE_MS = 10 * 60_000;

// What a running command sees: no variable of the engine or the board (no token, no key, no OF_ or CELL_ name). The login of the machine's own
// user (its home folder) stays, since a command such as `gh auth status` reads it from there.
const KEEP = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SHELL'];
export function childEnv(env = process.env) {
  const out = {};
  for (const k of KEEP) if (typeof env[k] === 'string') out[k] = env[k];
  return { ...out, TERM: 'dumb', CI: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' };
}

// Split on spaces, keeping quoted text whole. No shell runs the command, so nothing in it is expanded or joined.
export function argvOf(text) {
  const out = []; let cur = ''; let q = null; let any = false;
  for (const ch of String(text)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

const ASKS = /(\[y\/n\]|\(y\/n\)|\(yes\/no\)|password[^\n]*:|passphrase[^\n]*:|username for[^\n]*:|enter [^\n]*:|press enter|continue\?)\s*$/i;
const lastLine = text => String(text).replace(/\s+$/, m => (m.includes('\n') ? '' : m)).split('\n').pop();
export const quietWords = ms => (ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}` : `${Math.max(1, Math.round(ms / 1000))} seconds`);

// Run one command and give { code, output, reason?, stopped? }. `clean` takes the whole output before it is given back. A stopped, quiet or
// asking command is ended with its whole process group (the signal goes to the group, then a last one after KILL_MS).
export function runStep({ argv, cwd, env = childEnv(), idleMs = IDLE_MS, promptMs = PROMPT_MS, killMs = KILL_MS, tick = 200, signal, clean = t => t, maxBytes = OUTPUT_BYTES, start = spawn }) {
  return new Promise(resolve => {
    let out = '', why = null, done = false, last = Date.now();
    let child;
    try { child = start(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ code: null, output: '', reason: `could not start: ${e.code ?? e.message}` }); }
    const group = sig => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* it has ended */ } } };
    const end = reason => {
      if (why || done) return;
      why = reason;
      group('SIGTERM');
      setTimeout(() => group('SIGKILL'), killMs).unref();
    };
    const feed = d => { last = Date.now(); out += d; if (out.length > maxBytes * 2) out = out.slice(-maxBytes); };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    const watch = setInterval(() => {
      const quiet = Date.now() - last;
      if (quiet >= idleMs) end(`printed nothing for ${quietWords(idleMs)}`);
      else if (quiet >= promptMs && ASKS.test(lastLine(out))) end('asked for input, and nothing can answer it here');
    }, tick);
    const onAbort = () => end('stopped by the owner');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code, reason) => {
      if (done) return;
      done = true;
      clearInterval(watch);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, output: clean(out.slice(-maxBytes)), ...(reason ? { reason } : {}), ...(why === 'stopped by the owner' ? { stopped: true } : {}) });
    };
    child.on('error', e => finish(null, `could not start: ${e.code ?? e.message}`));
    child.on('close', (code, sig) => finish(code, why ?? (code === 0 ? null : sig ? `ended by the signal ${sig}` : `exited with code ${code}`)));
  });
}

// ---- what the card showed, and the owner's press
const sorted = v => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v);
// canon: { commands: [text], needs: [[need]], machine, folder, scripts: [{ repo, path, commit } | null] }
export const fingerprintOf = canon => createHash('sha256').update(JSON.stringify(sorted(canon))).digest('hex');

const mac = (token, p) => createHmac('sha256', String(token)).update([p.ticket, p.round, p.fingerprint, p.at].join('|')).digest();
export const signPress = (token, p) => ({ ticket: p.ticket, round: p.round, fingerprint: p.fingerprint, at: p.at, sig: mac(token, p).toString('hex') });
// The reason a press is not good, or null.
export function pressFault(token, press, canon, now = Date.now()) {
  if (!press || typeof press !== 'object' || typeof press.sig !== 'string') return 'the request carries no press of the owner';
  const sent = Buffer.from(press.sig, 'hex'), want = mac(token, press);
  if (sent.length !== want.length || !timingSafeEqual(sent, want)) return 'the press is not signed by the engine';
  if (!(Number.isFinite(press.at) && now - press.at <= PRESS_MAX_AGE_MS && press.at - now <= 60_000)) return 'the press is too old';
  if (fingerprintOf(canon) !== press.fingerprint) return 'the commands are not the ones the card showed';
  return null;
}

// The words a command's output may not show, replaced before it is stored or shown.
export function cleanText(text, extra = []) {
  let s = String(text ?? '');
  for (const e of extra.filter(x => typeof x === 'string' && x.length >= 4)) s = s.split(e).join('[removed]');
  for (const re of globalShapes()) s = s.replace(re, '[removed]');
  return s.replace(/\b(?:token|otp|password|passkey|secret|api[_-]?key)\s*[=:]\s*\S+/gi, '[removed]').replace(/_authToken\s*=\s*\S+/gi, '[removed]');
}
