#!/usr/bin/env node
// The engine's client of a cell's job service: the command of the contract in adapters/agent/remote.mjs, for calls with --host.
//   client.mjs run --kind --repo [--address <owner/name>] --branch --timeout --host [--permission-mode] [--model] [--caller] [--steps] [--needs design] [--helpers <file>]   (prompt on stdin)
//                                                        --helpers: a JSON file of helpers the service runs for the step (receiver/fan.mjs); the
//                                                        answer's list of them is said as "helpers <json>"
//   client.mjs status <id> | cancel <id>                 the host of the job is read from its state file (0600)
//                                                        cancel waits until the job has ended, inside OF_WAIT_MS (the engine's own
//                                                        wait); both then say "saved <commit>", "nothing to save" or why not
//   client.mjs sheet --host <address>
//   client.mjs repos --host <address>                    the repositories on its list, one a line; none when it takes any address
//   client.mjs --version                                 the cell version (cell/VERSION); needs no address, token or network
//   client.mjs --at <address> [--keychain <service>:<account>] <verb> ...   a fixed machine, such as a Mac on the tailnet: --at
//                                                        stands for --host, and the token is read from the macOS login Keychain
// Exit 0 done, 1 failed, 2 a call it does not accept, 3 not taken, 4 not read back (the job may run), 5 no answer after the
// request left. A job is sent once: after a lost answer it is asked for by its id. It speaks to the receiver of this folder
// (GET /version answers) and to an older job service (404). The token comes from CELL_TOKEN only, goes to --host only and is
// never printed. Other variables: CELL_SPILLPROOF_LIST (the private
// hash list file), CELL_STATE_DIR (default ~/.outcome-factory/cell-jobs).
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validAddress } from './receiver/lib.mjs';
import { fanFault } from './receiver/fan.mjs';

const EXIT = { OK: 0, FAILED: 1, USAGE: 2, NOT_TAKEN: 3, PENDING: 4, SETTLED: 5 };
const HOST_RE = /^(?:https:\/\/[a-z0-9-]+\.up\.railway\.app|http:\/\/127\.0\.0\.1:\d{1,5})\/?$/;
// A Mac of the owner's tailnet: Tailscale encrypts the way there, so plain http is fine. The numbers are the shared range of RFC 6598, which Tailscale uses.
const TAILNET_RE = /^http:\/\/(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.[a-z0-9-]+\.ts\.net):\d{1,5}\/?$/;
const ID_RE = /^[0-9a-f]{12}$/;
const REQUEST_MS = 30_000, HOLD_S = 25, PACE_MS = 3000, LOST_PACE_MS = 2000, LOST_TRIES = 5;
const EDGE_MS = 2 * 60_000, EDGE_PACE_MS = 5000, BUSY_TRIES = 3, DRAIN_PACE_S = 30, DRAIN_WAIT_MS = 30 * 60_000, GRACE_MS = 2 * 60_000, KEEP_MS = 3 * 86_400_000;
const CANCEL_WAIT_MS = 60_000; // the engine's wait for one answer when OF_WAIT_MS does not name it
const LIST_HEADER = '# spillproof wordlist v2';
const MAX_BODY_BYTES = 2 * 1024 * 1024; // the receiver's limit (receiver/index.mjs)
// The browser the engine's run names for this job (adapters/agent/cli.mjs): { run, ticket, body, machine } as JSON in OF_BROWSER_JOB.
const browserOf = env => { try { const b = JSON.parse(env.OF_BROWSER_JOB ?? 'null'); return b && typeof b.run === 'string' ? b : null; } catch { return null; } };
const NEEDS = ['os', 'repos', 'minutes', 'browser', 'board', 'rewrite', 'vault', 'build'];
// What a sheet may add (src/needs.mjs SHEET_EXTRA): whether it reaches the live engine, whether the desktop app is there, why it lacks a thing,
// and the state of its configuration repositories.
const EXTRA = ['engine', 'app', 'lacks', 'config'];
const VALUES = { '--kind': 'kind', '--repo': 'repo', '--address': 'address', '--branch': 'branch', '--timeout': 'timeout', '--permission-mode': 'permissionMode', '--model': 'model', '--caller': 'caller', '--host': 'host', '--needs': 'needs', '--session': 'session', '--helpers': 'helpers' };

// ---- A brief that names a push to another branch is refused (only commands are read, never prose or quoted text). ----
const PUSH_RE = /\bgit\s+push\b/;
function commandsOf(prompt) {
  let fence = null;
  const own = String(prompt).split('\n').filter(line => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) { if (mark === fence) fence = null; return false; }
    fence = mark ?? null;
    return !fence && !/^\s*>/.test(line);
  }).join('\n').replace(/"[^"\n]*"|“[^”\n]*”|(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, s => (PUSH_RE.test(s) ? '' : s));
  const places = [];
  for (const line of own.split('\n')) {
    const rest = line.replace(/^\s*(?:\$\s*|[-*+]\s+|\d+[.)]\s+)?/, '');
    if (rest.search(PUSH_RE) === 0) places.push(rest);
    for (const span of line.matchAll(/`([^`\n]+)`/g)) places.push(span[1]);
  }
  return places.flatMap(p => p.split(/&&|;|\|/)).map(c => c.trim()).filter(c => c.search(PUSH_RE) === 0);
}
export function otherBranchPush(prompt, branch) {
  for (const command of commandsOf(prompt)) {
    const args = command.replace(/^git\s+push\b/, '').split('&')[0].replace(/(?:^|\s)\d*(?:>>?|<(?![^\s<>]*>))\s*\S*/g, ' ').split(/\s+/).filter(t => t && !t.startsWith('-'));
    for (const spec of args.slice(1)) {
      const dest = spec.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '').replace(/^["'<`]+|["'>.,`]+$/g, '');
      if (dest && dest !== 'HEAD' && dest !== branch) return `the brief asks to push to branch ${dest}, but this job may push only to ${branch}; name that one branch and nothing else`;
    }
  }
  return null;
}

function parse(args) {
  const out = { rest: [] };
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].startsWith('--') && args[i].includes('=') ? [args[i].slice(0, args[i].indexOf('=')), args[i].slice(args[i].indexOf('=') + 1)] : [args[i]];
    if (flag === '--steps') out.steps = true;
    else if (VALUES[flag]) { const v = inline ?? args[++i]; if (v === undefined) return { error: `${flag} needs a value` }; out[VALUES[flag]] = v; }
    else if (flag.startsWith('--')) return { error: `unknown argument ${flag}` };
    else out.rest.push(flag);
  }
  return out;
}

const stateDir = env => env.CELL_STATE_DIR || join(homedir(), '.outcome-factory', 'cell-jobs');
function remember(env, id, host) {
  const dir = stateDir(env);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(dir)) { try { if (Date.now() - statSync(join(dir, f)).mtimeMs > KEEP_MS) rmSync(join(dir, f)); } catch {} }
    writeFileSync(join(dir, id), host, { mode: 0o600 });
  } catch {}
}
const hostOf = (env, id) => { try { return readFileSync(join(stateDir(env), id), 'utf8').trim(); } catch { return null; } };

const codeOf = e => String(e?.cause?.code ?? e?.code ?? e?.name ?? 'network error');
const notSent = e => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(codeOf(e));
const oneLine = t => String(t ?? '').replace(/\s+/g, ' ').trim();
// What a job's answer says of its work, in the words the engine reads (jobSaved in adapters/agent/remote.mjs). A reason is free text:
// the words the engine takes for a save or a running job are left out of it. Null: the service says nothing of it (an older one).
const MISREAD = /\b(?:saved|queued|running|nothing (?:to save|changed|to commit)|no (?:changes|edits)|had changed nothing)\b/gi;
function keptWords(j) {
  if (/^[0-9a-f]{40}$/.test(j?.saved ?? '')) return `saved ${j.saved}`;
  if (j?.saved === null && j.nothing === true) return 'nothing to save';
  return typeof j?.unsaved === 'string' ? `not all its work reached origin: ${oneLine(j.unsaved).replace(MISREAD, '...').slice(0, 600)}` : null;
}

// One service: every request carries the token, follows no redirect and ends after 30 seconds or `ms`. ask() gives { status, json, text,
// edge, retryAfter } or { error }.
function service(host, token, fetch) {
  const base = host.replace(/\/+$/, '');
  return async (method, path, { body, headers = {}, auth = true, ms = REQUEST_MS } = {}) => {
    try {
      const res = await fetch(`${base}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(ms), headers: { ...(auth && { authorization: `Bearer ${token}`, 'x-protocol-version': '1' }), ...(body && { 'content-type': 'application/json' }), ...headers }, ...(body && { body: JSON.stringify(body) }) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const edge = res.status === 404 && (res.headers.get('x-railway-fallback') === 'true' || typeof json?.error !== 'string');
      return { status: res.status, json, text, edge, retryAfter: Number.parseInt(res.headers.get('retry-after') ?? '', 10) };
    } catch (error) { return { error }; }
  };
}

const sleepFor = ms => new Promise(r => setTimeout(r, ms));

export async function main(argv, { env = process.env, fetch = globalThis.fetch, stdin = readStdin, stdout = t => process.stdout.write(t), stderr = t => process.stderr.write(t), sleep = sleepFor, now = Date.now, keychain = readKeychain, tailnet = TAILNET_RE } = {}) {
  let at = null, from = null;
  for (argv = [...argv]; argv[0] === '--at' || argv[0] === '--keychain';) { const [flag, v] = argv.splice(0, 2); if (flag === '--at') at = v; else from = v; }
  if (argv[0] === '--version') { stdout(`${readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim()}\n`); return EXIT.OK; }
  const token = from ? keychain(from) : env.CELL_TOKEN ?? '';
  const hide = t => (token ? String(t).replaceAll(token, '[secret]') : String(t));
  const say = t => stderr(`[cell] ${hide(t)}\n`);
  const end = (code, line) => { if (line) say(line); return code; };
  const [verb, ...args] = argv;
  const o = parse(args);
  if (o.error) return end(EXIT.USAGE, o.error);
  if (at) o.host ??= at;
  const known = h => HOST_RE.test(h) || (h === at && tailnet.test(h));

  if (verb === 'status' || verb === 'cancel') {
    const [id] = o.rest;
    if (!ID_RE.test(id ?? '')) return end(EXIT.USAGE, `${verb} takes a job id`);
    const host = hostOf(env, id) ?? o.host;
    if (!host || !known(host)) return end(EXIT.FAILED, `this machine sent no job ${id} to a cell`);
    if (!token) return end(EXIT.FAILED, 'the cell token is not set (CELL_TOKEN)');
    const ask = service(host, token, fetch);
    // A part of the engine's wait is kept for the start of this command and its last answer.
    const until = now() + (Number(env.OF_WAIT_MS) > 0 ? Number(env.OF_WAIT_MS) : CANCEL_WAIT_MS) * 5 / 6, left = () => until - now();
    const holdS = () => Math.max(0, Math.min(HOLD_S, Math.floor(left() / 1000) - 1));
    const a = verb === 'cancel' ? await ask('POST', `/jobs/${id}/cancel${holdS() < HOLD_S ? `?hold=${holdS()}` : ''}`) : await ask('GET', `/jobs/${id}`);
    if (a.error) return end(EXIT.FAILED, `the job service is unreachable (${codeOf(a.error)})`);
    if (verb === 'cancel') {
      if (a.status !== 200 || !['cancelled', 'already-done'].includes(a.json?.state)) return end(EXIT.FAILED, `the job service answered ${a.status}${a.json?.error ? `: ${a.json.error}` : ''}; job ${id} was not cancelled`);
      const was = a.json.state === 'already-done';
      let kept = keptWords(a.json), over = was || !!kept, state = null;
      // The job had not ended at the answer (or the service is an older one, which never waits): its status is asked until it has.
      while (!over && left() > 0) {
        const s = await ask('GET', `/jobs/${id}?hold=${holdS()}`, { ms: Math.max(1, Math.min(REQUEST_MS, left())) });
        if (!s.error) state = s.status === 202 ? 'running' : null;
        if (!s.error && ((s.status !== 202 && s.json?.jobId === id) || (s.status === 404 && !s.edge))) { over = true; kept = keptWords(s.json); }
        else if (!s.json?.held) await sleep(Math.max(0, Math.min(PACE_MS, left())));
      }
      if (!over) stdout(state === 'running' ? `job ${id} is still running: it was told to stop\n` : `job ${id} was told to stop; no answer says that it did\n`);
      else if (was) stdout(`job ${id} was already done; ${kept ?? 'nothing to cancel'}\n`);
      else stdout(`job ${id} cancelled${kept ? `; ${kept}` : ': its worker was stopped'}\n`);
      return EXIT.OK;
    }
    if (a.status === 202) { stdout(`job ${id} is ${a.json?.status === 'queued' ? 'queued' : 'running'}\n`); return EXIT.OK; }
    if (a.status === 200 && a.json?.jobId === id) { const kept = keptWords(a.json); stdout(`job ${id} is done${kept ? `; ${kept}` : ''}\n`); return EXIT.OK; }
    return end(EXIT.FAILED, `the job service answered ${a.status}${a.json?.error ? `: ${a.json.error}` : ''}`);
  }

  if (!['run', 'sheet', 'repos'].includes(verb)) return end(EXIT.USAGE, `unknown command ${verb ?? ''}`);
  if (!o.host || !known(o.host)) return end(EXIT.USAGE, '--host must be a cell address, https://<name>.up.railway.app');

  if (verb === 'sheet') {
    if (!token) return end(EXIT.FAILED, 'the cell token is not set (CELL_TOKEN)');
    const a = await service(o.host, token, fetch)('GET', '/sheet');
    if (a.error || a.status !== 200 || !NEEDS.every(k => a.json && (k === 'repos' || Object.hasOwn(a.json, k)))) return end(EXIT.FAILED, `sheet: ${a.error ? codeOf(a.error) : a.status === 200 ? 'the sheet lacks a field' : `the cell answered ${a.status}`}`);
    stdout(`${JSON.stringify(Object.fromEntries([...NEEDS, ...EXTRA].filter(k => Object.hasOwn(a.json, k)).map(k => [k, a.json[k]])))}\n`);
    return EXIT.OK;
  }

  if (verb === 'repos') {
    if (!token) return end(EXIT.FAILED, 'the cell token is not set (CELL_TOKEN)');
    const a = await service(o.host, token, fetch)('GET', '/repos');
    if (a.error || a.status !== 200 || !Array.isArray(a.json?.repos)) return end(EXIT.FAILED, `repos: ${a.error ? codeOf(a.error) : `the job service answered ${a.status}`}`);
    stdout(`${a.json.repos.join('\n')}\n`);
    return EXIT.OK;
  }

  const minutes = Number(o.timeout ?? 15);
  if (!['mechanical', 'judgment'].includes(o.kind)) return end(EXIT.USAGE, '--kind must be mechanical or judgment');
  if (!o.repo || !o.branch) return end(EXIT.USAGE, '--repo and --branch are needed');
  if (o.address !== undefined && !validAddress(o.address)) return end(EXIT.USAGE, '--address must be the owner/name of a GitHub repository');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) return end(EXIT.USAGE, '--timeout must be a whole number of minutes from 1 to 120');
  const prompt = String(await stdin()).trim();
  if (!prompt) return end(EXIT.USAGE, 'no prompt on stdin');
  const other = otherBranchPush(prompt, o.branch);
  if (other) return end(EXIT.USAGE, other);
  let fan = null;
  if (o.helpers !== undefined) {
    try { fan = JSON.parse(readFileSync(o.helpers, 'utf8')); } catch { return end(EXIT.USAGE, '--helpers names a file that could not be read as JSON'); }
    const fault = fanFault(fan);
    if (fault) return end(EXIT.USAGE, `--helpers: ${fault}`);
  }
  // The session the job goes on in and its words there, beside the whole prompt. A receiver from before it ignores the field and runs the prompt.
  let session = null;
  if (o.session !== undefined) {
    try { session = JSON.parse(readFileSync(o.session, 'utf8')); } catch { return end(EXIT.USAGE, '--session names a file that could not be read as JSON'); }
    const elsewhere = otherBranchPush(String(session?.prompt ?? ''), o.branch);
    if (elsewhere) return end(EXIT.USAGE, elsewhere);
  }
  if (!token) return end(EXIT.NOT_TAKEN, 'the cell token is not set (CELL_TOKEN), so the job was not sent');

  const ask = service(o.host, token, fetch);
  const v = await ask('GET', '/version', { auth: false });
  if (v.error) return end(EXIT.NOT_TAKEN, `the job service is unreachable (${codeOf(v.error)})`);
  const receiver = v.status === 200 && Number.isInteger(v.json?.cell);
  if (fan && v.json?.fan !== true) return end(EXIT.USAGE, 'this job service cannot start helpers yet: it needs an update');

  let list = null;
  if (env.CELL_SPILLPROOF_LIST) {
    try { const text = readFileSync(env.CELL_SPILLPROOF_LIST, 'utf8'); if (text.startsWith(LIST_HEADER)) list = { sha256: createHash('sha256').update(text).digest('hex'), text }; } catch {}
  }
  let id = randomBytes(6).toString('hex');
  const body = { protocol: 1, jobId: id, kind: o.kind, prompt, detach: true, repo: o.repo, ...(o.address && { address: o.address }), branch: o.branch, timeoutMin: minutes,
    ...(o.permissionMode && { permissionMode: o.permissionMode }), ...(o.model && { model: o.model }), ...(o.caller && { caller: o.caller }), ...(o.needs && { needs: o.needs }), ...(o.steps && { steps: true }), ...(session && { session }), ...(fan && { fan }), ...(browserOf(env) && { browser: browserOf(env) }), ...(list && { words: { sha256: list.sha256 } }), ...((env.OF_LIMITER_URL && env.OF_LIMITER_TOKEN) || env.OF_LIMITER_OFF === '1' ? { limiter: { ...(env.OF_LIMITER_URL && env.OF_LIMITER_TOKEN && { url: env.OF_LIMITER_URL, token: env.OF_LIMITER_TOKEN }), ...(env.OF_LIMITER_OFF === '1' && { off: true }) } } : {}) };
  if (receiver) remember(env, id, o.host); // the id is ours: a stop during the send still finds the job

  const refused = `the job service rejected the job`;
  let taken = false, sentWords = false;
  for (let busy = 0, drainSince = null; ;) {
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) return end(EXIT.USAGE, `the job is over ${MAX_BODY_BYTES} bytes, so it was not sent: shorten the prompt or the helpers`);
    const a = await ask('POST', '/run', { body });
    if (a.error) {
      if (notSent(a.error)) return end(EXIT.NOT_TAKEN, `the job service is unreachable (${codeOf(a.error)})`);
      // The receiver knows the job by our id: ask for it, send nothing again.
      if (receiver) { say(`no answer after the request left (${codeOf(a.error)}); asking for job ${id}`); break; }
      return end(EXIT.SETTLED, `settled: no answer from the job service after the request left (${codeOf(a.error)}); the job may be running there`);
    }
    const why = a.json?.error ? `: ${oneLine(a.json.error).slice(0, 2000)}` : '';
    if (a.status === 202 || (a.status === 409 && a.json?.seen)) {
      if (!ID_RE.test(a.json?.jobId ?? '')) return end(EXIT.SETTLED, 'settled: the job service accepted the job but returned no job id');
      id = a.json.jobId; taken = true; break;
    }
    if (a.status === 409 && a.json?.wordsWanted) {
      if (!list || sentWords) return end(EXIT.FAILED, `job failed: the job service wants the private hash list of this public repository, and ${list ? 'it did not take the one sent' : 'CELL_SPILLPROOF_LIST names no readable Spillproof hash list'}`);
      body.words = list; sentWords = true; continue;
    }
    if (a.status === 503 && a.json?.draining) {
      // A service that is stopping hands over, or frees a slot, within moments: ask again at least every 30 seconds, for as long as it
      // lasts (the wait an older service names is the longest time limit of its jobs, and is never slept whole).
      drainSince ??= now();
      if (now() - drainSince < DRAIN_WAIT_MS) { await sleep(Math.max(1, Math.min(a.retryAfter >= 0 ? a.retryAfter : DRAIN_PACE_S, DRAIN_PACE_S)) * 1000); continue; }
      return end(EXIT.NOT_TAKEN, 'the job service is restarting');
    }
    if (a.status === 429) {
      if (++busy <= BUSY_TRIES && a.retryAfter >= 0 && a.retryAfter <= minutes * 60) { await sleep(a.retryAfter * 1000); continue; }
      return end(EXIT.NOT_TAKEN, `the job service is at capacity${why}`);
    }
    if ([400, 408, 413, 422].includes(a.status)) return end(EXIT.FAILED, `job failed: ${refused}${why}`);
    if (a.status === 401) return end(EXIT.NOT_TAKEN, 'the job service refused the token');
    return end(EXIT.NOT_TAKEN, `${a.edge ? 'no cell answers at that address' : 'the job service'} answered ${a.status}${why}`);
  }
  if (taken) { remember(env, id, o.host); say(`job ${id} is queued on the job service until it starts`); }

  const deadline = now() + minutes * 60_000 + GRACE_MS;
  let lost = 0, edgeSince = null, running = false, seen = 0;
  const steps = list_ => {
    if (!o.steps || !Array.isArray(list_)) return;
    for (const s of list_) { const t = oneLine(typeof s === 'string' ? s : s?.step); if (t) say(`step ${t}`.slice(0, 200)); seen++; }
  };
  for (;;) {
    const a = await ask('GET', `/jobs/${id}?hold=${HOLD_S}${o.steps ? `&steps=${seen}` : ''}`);
    const unread = a.error || (a.status >= 500 && a.json?.jobId !== id);
    if (unread) {
      if (++lost >= LOST_TRIES) return end(EXIT.PENDING, `job ${id} could not be read ${LOST_TRIES} times in a row; it may still run there`);
      await sleep(LOST_PACE_MS);
    } else if (a.status === 404 && a.edge) {
      edgeSince ??= now();
      if (now() - edgeSince >= EDGE_MS) return end(EXIT.PENDING, `the network in front of the job service answered 404; job ${id} may still run there`);
      await sleep(EDGE_PACE_MS);
    } else if (a.status === 404) {
      if (!taken) return end(EXIT.NOT_TAKEN, 'the job did not reach the job service');
      return end(EXIT.FAILED, `job failed: the job service has no job ${id}: it was lost in a restart or finished long ago`);
    } else if (a.status === 202) {
      lost = 0; edgeSince = null;
      if (!taken) { taken = true; say(`job ${id} is queued on the job service until it starts`); }
      steps(a.json?.steps);
      if (a.json?.status === 'running' && !running) { running = true; say(`job ${id} is running on the job service`); }
      if (!a.json?.held) await sleep(PACE_MS);
    } else {
      const j = a.json;
      if (j?.jobId !== id) return end(EXIT.FAILED, `job failed: the job service answered ${a.status}${j?.error ? `: ${oneLine(j.error)}` : ''}`);
      steps(j.steps);
      if (Array.isArray(j.browserLines) && j.browserLines.length) say(`browser-lines ${JSON.stringify(j.browserLines)}`);
      if (Array.isArray(j.helpers) && j.helpers.length) say(`helpers ${JSON.stringify(j.helpers)}`);
      if (j.session) say(`session ${JSON.stringify(j.session)}`);
      if (a.status === 200 && j.exitCode === 0) { stdout(`${typeof j.result === 'string' ? j.result : ''}\n`); return EXIT.OK; }
      const reason = oneLine(j.reason ?? j.error).replace(/^the job ran past its timeout/, 'timed out').slice(0, 2000);
      if (j.exitCode === 3) return end(EXIT.NOT_TAKEN, `the job service has no lane with room${reason ? ` (${reason})` : ''}`);
      return end(EXIT.FAILED, `job failed: ${[400, 408, 413, 422].includes(a.status) ? `${refused}: ` : ''}${reason || `the job failed on the service (exit ${j.exitCode})`}`);
    }
    if (now() >= deadline) return end(EXIT.PENDING, `job ${id} has not been read back; it may still run there`);
  }
}

// The token's own words never leave this function: a failed read gives an empty token.
function readKeychain(name) {
  const [service_, account] = String(name).split(':');
  try { return execFileSync('/usr/bin/security', ['find-generic-password', '-s', service_, ...(account ? ['-a', account] : []), '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim(); } catch { return ''; }
}

async function readStdin() {
  let out = '';
  process.stdin.setEncoding('utf8');
  for await (const c of process.stdin) out += c;
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
