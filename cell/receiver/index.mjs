// The job service of a cell: a client sends a job, this machine runs it with `poolshark run`, which picks the Claude account.
//
//   GET  /health   no auth: { ok, draining, cell, version, poolshark?, spillproof?, config?, slots, callSlots }, the versions taken at start; 503 with `failed` when the cell cannot work
//                  config, only with a list of configuration repositories (./config-repos.mjs): { "1": { commit, current } }, by place in the list and with no name
//                  slots and callSlots: { limit, inUse }; callSlots is null when calls share the slots of the other jobs
//   GET  /version  no auth: { cell, version, protocol, callOptions, waits: true, fan: true }, callOptions the options of /run it honours for a call;
//                  fan says that /run takes helpers
//   POST /run      { jobId?, kind, prompt, model?, timeoutMin?, repo?, address?, branch?, permissionMode?, detach?, steps?, caller?, parent?, words?, maxTokens?, textOnly?, needs?, fan? }
//                  address: the repository to clone, owner/name; without it `repo` is looked up in the machine's own list (CELL_REPOS)
//                  fan: helpers to run in the job's checkout (./fan.mjs), with a repo only; the answer then holds `helpers`, and timeoutMin covers them
//                  maxTokens (1 or more) and textOnly (true): for a call only, given to `poolshark run` as --max-tokens and --text-only
//                  detach: 202 { jobId, status: "queued" }; else 200 { jobId, lane, account, exitCode, result, ... }
//                  needs: the kind of work, such as design: with a listed repository for it that is not current the job is not taken,
//                  503 { code: "config-behind", error: "config-behind: ..." }
//                  409 { seen } the caller's own jobId is known: the job was taken before; 409 { wordsWanted } asks for the private hash list; 429 at capacity (after a wait for a slot); 503 { draining }
//                  429's error: at capacity: <used> of <slots> slots busy [<caller> <seconds>s[ stopping], ...]: who holds the slots and for how long, never a word of a brief
//   GET  /jobs/<id>[?hold=<s>&steps=<n>]   202 while it runs (held until it ends or a step past n), then the stored answer
//        [?waitMs=<ms>&steps=<n>]        the same, held until the job ends or the time is over; a new step does not end it
//   POST /jobs/<id>/cancel[?hold=<s>]      stop it; held until it has ended: { state, saved: <commit> | null, nothing?: true, unsaved?: <why> }.
//                  `saved` is a commit origin took. No `saved` in the answer: the job has not ended yet, so ask GET /jobs/<id>
//   POST /jobs/<id>/message                give its agent a message before its next tool call
//   POST /command { press, canon, n, idleMs? }: one command of a question the owner pressed to run; the step runs here and its answer is held until it ends:
//                  200 { ok, code, output, reason?, stopped? }; 403 with no press of the owner, a press the engine did not sign, an old press or
//                  commands that are not the ones the press names; the request closing stops the step with its whole process group
//   GET  /repos, /room (with slots and callSlots, as /health), /sheet (config by repository name)
// A job with no `repo` is a call: it works in an empty folder of its own. With config.callSlots set, calls have slots and a line of their own.
// Every route but /health and /version needs the bearer token. Every refusal is { ok: false, error }.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { sendRecords, notePushed, linesOf } from './records.mjs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { retiring, endLeft, exec as defaultExec, stateFolder, writeState, KILL_GRACE_MS, JOB_ID_PART, JOB_ID_RE, validAddress, PROTOCOL_VERSION, REMOTE_MAX_TIMEOUT_MINUTES, OWN_MAX_TIMEOUT_MINUTES, BUILT_IN_KINDS, MESSAGE_MAX_BYTES, STEP_MAX, STEPS_MAX } from './lib.mjs';
import { NEVER_A_KEY } from './keys.mjs';
import { LIST_HEADER } from './screen.mjs';
import { createFan, fanFault } from './fan.mjs';
import { globalShapes } from '../../src/credential-shapes.mjs';
import { poolTokenEnv } from './pool-credit.mjs';
import { runStep, argvOf, childEnv, pressFault, cleanText, IDLE_MS } from './command.mjs';
import { validNeed, START_MS, UPDATE_LEAST_MS } from './config-repos.mjs';

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const RETRY_AFTER_S = 30;
// Under the client's 30 s request limit: the longest a GET, a cancel or a POST at capacity is held.
export const HOLD_MAX_MS = 25_000;
// The longest a GET with waitMs is held.
export const WAIT_MAX_MS = 20_000;
// What /run takes for a call beside the fields of every job.
export const CALL_OPTIONS = Object.freeze(['maxTokens', 'textOnly']);
const DEFAULT_TIMEOUT_MIN = 15;
// How long a read of the older services' jobs is kept, and how often it is read again while one is there.
const OLDER_TTL_MS = 1000;
const TIMEOUT_GRACE_MS = 30_000;
const KEEP_MS = 14 * 24 * 3600 * 1000;
const STEP_READ_MS = 500;
// The commit that brings pictures home, as the engine reads it (adapters/agent/remote.mjs).
const PICTURES_MARK = 'of: pictures';
const PICTURES_DIR = '.report/design';
// The answer of a drawing: its RESULT line lists the pictures.
// A brief of a change names today's saved screens ("today") the same way (live: they stayed here and the brief failed for want of them).
const NAMES_PICTURES = /^\W*RESULT:.*"(?:pictures|today)"\s*:\s*\[\s*["{]/m;
const GIT_MS = 120_000;
// How often a running job's lent GitHub token is asked for again: Pool Shark gives the same one until 10 minutes before its end.
const RENEW_MS = 5 * 60_000;
const HOOK = fileURLToPath(new URL('./message-hook.mjs', import.meta.url));
// The capture the agents of a job run by hand, as OF_CAPTURE: a redraw takes its pictures without helpers.
const CAPTURE_SCRIPT = fileURLToPath(new URL('./capture.mjs', import.meta.url));
const MODES = ['default', 'plan', 'acceptEdits', 'bypassPermissions'];
const NAME_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const HOLDERS_MAX = 16; // jobs a refusal at capacity names
const REPO_RE = /^[A-Za-z0-9._:/-]{1,140}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

// What a job gets of the receiver's environment. Anything not here never reaches it: the service token, the key store's sign-in,
// the logins and the hash list among them.
const JOB_ENV = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'GH_TOKEN', 'RUSTUP_HOME', 'CARGO_HOME', 'CARGO_TARGET_DIR', 'PLAYWRIGHT_BROWSERS_PATH',
	'CHROME', 'SPILLPROOF_CLI', 'SPILLPROOF_HOME', 'POOLSHARK_CONFIG', 'POOLSHARK_STATE_DIR', 'DISABLE_AUTOUPDATER'];
const GIT_CONFIG_RE = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;
export const jobEnv = env => Object.fromEntries(Object.entries(env).filter(([k]) => JOB_ENV.includes(k) || GIT_CONFIG_RE.test(k)));
// The keys of a job: every key of the vault (./keys.mjs all), the same for every job, less a name that is never a key.
// The engine's limiter, where this job's GitHub writes take their turn (cell/receiver/limit.mjs): its address and the job's own narrow token.
// The engine's config `limiter.enabled` false, sent with the job as limiter.off (an older engine sends none: on).
export const limiterOff = b => b?.limiter?.off === true;
export const limiterEnv = b => (typeof b?.limiter?.url === 'string' && /^https?:\/\//.test(b.limiter.url) && typeof b.limiter.token === 'string' && b.limiter.token ? { OF_LIMITER_URL: b.limiter.url, OF_LIMITER_TOKEN: b.limiter.token } : {});
// The live engine, for a job on a Mac whose settings hold the engine link (cell/mac.mjs `engine`): its address and the file token, which
// opens every route but the owner-only ones. A machine with no link gives neither, and the token is masked in all the job writes.
export const engineEnv = env => (env?.CELL_ENGINE_ADDRESS && env?.CELL_ENGINE_TOKEN ? { OF_ENGINE_ADDRESS: env.CELL_ENGINE_ADDRESS, OF_ENGINE_TOKEN: env.CELL_ENGINE_TOKEN } : {});
// The copy of the board on this Mac, for a job: the folder, named only when the file in it can be read (cell/mac.mjs `boardDir`).
export const boardEnv = (env, readable = f => { fs.accessSync(f, fs.constants.R_OK); return true; }) => {
	if (process.platform !== 'darwin' && !env?.CELL_BOARD_DIR) return {};
	const dir = env?.CELL_BOARD_DIR || path.join(env?.HOME || os.homedir(), '.outcome-factory', 'board');
	try { return readable(path.join(dir, 'state', 'work.db')) ? { OF_BOARD_COPY: path.join(dir, 'state', 'work.db') } : {}; } catch { return {}; }
};
export const jobKeys = given => Object.fromEntries(Object.entries(given ?? {}).filter(([n]) => !NEVER_A_KEY.test(n)));

const SHAPES = globalShapes();
// The owner names of the repository addresses a job works with are public: a setting that holds one is no key, and hiding it breaks every address that names it.
export const ownersOf = addresses => new Set(addresses.map(a => String(a ?? '').split('/')[0].toLowerCase()).filter(Boolean));
export const withoutOwners = (values, addresses) => { const own = ownersOf(addresses); return values.filter(v => !(typeof v === 'string' && own.has(v.toLowerCase()))); };
function mask(text, values) {
	let out = String(text ?? '');
	for (const v of values) if (typeof v === 'string' && v.length >= 6) out = out.replaceAll(v, '[redacted]');
	return out;
}
export function redact(text, values = []) {
	let out = mask(text, values);
	for (const re of SHAPES) out = out.replace(re, '[redacted]');
	return out;
}
// The token counts and the cost in the record `poolshark run --json` prints, as `usage` and `cost`; what it did not report is left out.
const TOKEN_COUNTS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
function spentOf(rec) {
	const usage = Object.fromEntries(TOKEN_COUNTS.filter(k => Number.isFinite(rec?.[k])).map(k => [k, rec[k]]));
	return { ...(Object.keys(usage).length ? { usage } : {}), ...(Number.isFinite(rec?.total_cost_usd) ? { cost: rec.total_cost_usd } : {}) };
}
const SESSION_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The Claude session a job with a repository ran in, for the job that goes on in it. An older Pool Shark names none.
const sessionOf = rec => (SESSION_RE.test(rec?.session_id ?? '') ? { session: { id: rec.session_id } } : {});
// A session can end as too long after it worked here, so the new one looks before it starts.
const AFTER_LOST = 'An earlier session of this job ended before it was done and may have worked in this checkout. Run `git status` and `git log -5` first, keep what is there and do not redo it.\n\n';
// Why the session a job named cannot go on here, or null. Pool Shark says it (`session_lost`); one that does not know --resume refuses the call.
function sessionLost(r) {
	if (r.timedOut || r.aborted) return null;
	let rec = null;
	try { rec = JSON.parse(String(r.stdout).trim()); } catch { /* a refused call prints no JSON */ }
	if (rec?.session_lost === true) return String(rec.reason ?? '') || 'the session is not on this machine';
	return r.code === 2 && /unknown argument --resume/.test(String(r.stderr)) ? 'the Pool Shark of this machine cannot go on in a session' : null;
}
// What the stored answer of a job says of its work; empty when it says nothing.
const keptOf = body => (body && 'saved' in body ? { saved: body.saved, ...(body.nothing ? { nothing: true } : {}), ...(body.unsaved ? { unsaved: body.unsaved } : {}) } : {});
const sha256 = text => createHash('sha256').update(String(text)).digest();
const refuse = (status, error, extra = {}, headers = {}) => ({ status, body: { ok: false, error, ...extra }, headers });

// main and master are taken too: a job on one of them reads only, since its checkout names the branch read-only and the push check
// refuses every push to it (./checkout.mjs, ./prepush.mjs). A job that pushes nothing (the engine's receiver update, a ticket with no
// repository) works in the default branch, and refusing that name here sent each of them back to the engine's machine.
export function validBranch(b) {
	return typeof b === 'string' && BRANCH_RE.test(b) && !b.includes('..') && !b.includes('//') && !b.endsWith('/') && !b.endsWith('.') && !b.endsWith('.lock');
}

// Why a /run body cannot be taken, or null. repos: the machine's own list, { short name: owner/name }.
export function bodyError(body, repos, maxMinutes = REMOTE_MAX_TIMEOUT_MINUTES) {
	if (body === null || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'body must be one JSON object');
	const { kind, prompt, model, timeoutMin, repo, address, branch, permissionMode, detach, steps, caller, parent, jobId, maxTokens, textOnly } = body;
	if (!BUILT_IN_KINDS.includes(kind)) return refuse(400, `kind must be ${BUILT_IN_KINDS.join(', ')}`);
	if (jobId !== undefined && !(typeof jobId === 'string' && JOB_ID_RE.test(jobId))) return refuse(400, 'jobId must be 12 hex characters');
	if (body.browser !== undefined && !(body.browser && typeof body.browser === 'object' && typeof body.browser.run === 'string' && body.browser.run)) return refuse(400, 'browser must be an object with a run');
	if (typeof prompt !== 'string' || !prompt.trim()) return refuse(400, 'prompt must be a non-empty string');
	if (model !== undefined && !(typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(model))) return refuse(400, 'model must be a model id');
	if (timeoutMin !== undefined && !(Number.isInteger(timeoutMin) && timeoutMin >= 1 && timeoutMin <= maxMinutes)) return refuse(400, `timeoutMin must be a whole number from 1 to ${maxMinutes}`);
	for (const [name, v] of [['detach', detach], ['steps', steps]]) if (v !== undefined && typeof v !== 'boolean') return refuse(400, `${name} must be true or false`);
	for (const [name, v] of [['caller', caller], ['parent', parent]]) if (v !== undefined && !(typeof v === 'string' && NAME_RE.test(v))) return refuse(400, `${name} must be a short name`);
	if (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && maxTokens >= 1)) return refuse(400, 'maxTokens must be a whole number, 1 or more');
	if (textOnly !== undefined && textOnly !== true) return refuse(400, 'textOnly must be true when it is given');
	if (body.needs !== undefined && !validNeed(body.needs)) return refuse(400, 'needs must be a short name, such as design');
	if ((repo === undefined) !== (branch === undefined)) return refuse(400, 'repo and branch go together');
	if (address !== undefined) {
		if (!validAddress(address)) return refuse(400, 'address must be the owner/name of a GitHub repository', { code: 'bad-address' });
		if (!(typeof repo === 'string' && REPO_RE.test(repo))) return refuse(400, 'address needs repo, a short name, and branch');
	} else if (repo !== undefined) {
		const names = Object.keys(repos);
		if (!names.includes(repo)) return refuse(400, `repo must be one of ${names.join(', ') || '(none): this machine has no list, so the job must give the address'}`, { code: 'repo-not-listed' });
		if (!validAddress(repos[repo])) return refuse(400, `this machine's list does not give ${repo} as owner/name`, { code: 'bad-address' });
	}
	if (branch !== undefined && !validBranch(branch)) return refuse(400, 'branch is not a valid branch name');
	if (permissionMode !== undefined && !(repo !== undefined && MODES.includes(permissionMode))) return refuse(400, `permissionMode needs repo and branch, and is one of ${MODES.join(', ')}`);
	if (body.session !== undefined) {
		if (repo === undefined) return refuse(400, 'session needs repo and branch');
		if (!(body.session && typeof body.session === 'object' && SESSION_RE.test(body.session.id ?? '') && typeof body.session.prompt === 'string' && body.session.prompt.trim())) return refuse(400, 'session must be { id, prompt }: a session id and the words it goes on with');
	}
	if (body.fan !== undefined) {
		if (repo === undefined) return refuse(400, 'fan needs repo and branch');
		const why = fanFault(body.fan);
		if (why) return refuse(400, why);
	}
	return null;
}

/** The `poolshark run` arguments of one job in `dir`; the prompt goes on stdin. Without --cwd Pool Shark runs every job in one shared folder; it refuses --cwd beside --text-only. */
export function runArgs(body, dir, resume = null) {
	const args = ['run', '--kind', body.kind, '--json', '--caller', body.caller ?? 'service', '--timeout', String(body.timeoutMin ?? DEFAULT_TIMEOUT_MIN)];
	if (body.model) args.push('--model', body.model);
	if (body.repo === undefined) {
		if (body.maxTokens) args.push('--max-tokens', String(body.maxTokens));
		if (body.textOnly) return [...args, '--text-only'];
	}
	args.push('--cwd', dir, ...(resume ? ['--resume', resume] : []), ...(body.permissionMode ? ['--permission-mode', body.permissionMode] : []));
	return args;
}

/**
 * config: { stateDir, scratch, slots, callSlots?, service: { repos } }. checkouts: ./checkout.mjs. keys: ./keys.mjs. health and preflight resolve
 * to the list of what is wrong: health for /health, preflight before each job (the keys are read by the job itself). secrets: the
 * logins' values, a list that may fill later; no answer or log line shows one. lender: ./gh-lend.mjs, or none. pins: ./config-repos.mjs
 * receiverRepos, or none.
 */
export function createService({ config, token, checkouts, keys, command: baseCommand = ['poolshark'], swap = null, env = process.env, exec = defaultExec, now = Date.now, cellVersion = '0.0.0', poolshark, spillproof,
	sendRecords: sendOut = null, health = async () => [], preflight = health, sheet = () => null, holdMs = HOLD_MAX_MS, killGraceMs = KILL_GRACE_MS, healthTtlMs = 15_000, secrets = [], lender = null, renewMs = RENEW_MS, browserJob = null, pins = null, startMs = START_MS, updateLeastMs = UPDATE_LEAST_MS, platform = process.platform, log: logTo = () => {} }) {
	const major = Number.parseInt(cellVersion, 10); // `cell` stays a whole number: a client from before 5.1.0 knows a receiver by it
	if (!token) throw new Error('the service needs a token');
	const log = text => logTo(mask(text, secrets));
	const repos = config.service?.repos ?? {};
	const jobsDir = path.join(config.stateDir, 'jobs');
	const runDir = path.join(config.stateDir, 'run');
	const listFile = path.join(config.stateDir, 'spillproof', 'list');
	stateFolder(jobsDir);
	// An older receiver may still be finishing its jobs after a change: its folders and its records are not ours to clear.
	const retiringDir = env.CELL_RETIRING_DIR ?? '';
	const fileOf = id => path.join(jobsDir, `${id}.json`);
	// A job's record holds the process that runs it: a record whose process is alive and is not this one belongs to another service
	// (one that left no socket, or an older version that holds the port), so it is not cut off and its folders are not cleared.
	const write = (id, rec) => writeState(fileOf(id), `${JSON.stringify({ ...rec, ...(rec.state === 'done' ? {} : { pid: process.pid }) })}\n`);
	const read = id => { try { return JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { return null; } };
	const runsElsewhere = rec => rec?.state !== 'done' && Number.isInteger(rec?.pid) && rec.pid !== process.pid && (() => { try { process.kill(rec.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } })();
	const elsewhere = new Set(fs.readdirSync(jobsDir).map(n => n.replace(/\.json$/, '')).filter(id => JOB_ID_RE.test(id) && runsElsewhere(read(id))));
	const sockets = retiringDir ? retiring(retiringDir).length > 0 : false;
	const older = sockets || elsewhere.size > 0;
	if (!older) fs.rmSync(runDir, { recursive: true, force: true });
	stateFolder(runDir);
	const callsDir = path.join(config.scratch, 'jobs');
	if (!older) fs.rmSync(callsDir, { recursive: true, force: true }); // the folders of calls a restart cut off
	const finishedAs = (status, body) => ({ state: 'done', status, body, endedAt: new Date(now()).toISOString() });
	// The ended jobs, oldest first, so a prune reads no record: thousands of calls end in a day.
	const ended = new Map(); // id -> when it ended
	const prune = () => {
		for (const [id, at] of ended) {
			if (now() - at <= KEEP_MS) break;
			fs.rmSync(fileOf(id), { force: true });
			ended.delete(id);
		}
	};
	const live = new Map(); // id -> the running job
	// A record a restart cut off is stored as failed: the job is never started again.
	const found = [];
	for (const name of fs.readdirSync(jobsDir)) {
		const id = name.replace(/\.json$/, '');
		const rec = JOB_ID_RE.test(id) ? read(id) : null;
		if (JOB_ID_RE.test(id)) found.push([id, rec?.state === 'done' ? Date.parse(rec.endedAt) || 0 : now()]);
		if (!JOB_ID_RE.test(id) || rec?.state === 'done' || sockets || elsewhere.has(id)) continue;
		const reason = 'the job service restarted while this job ran; it was not started again';
		write(id, finishedAs(200, { jobId: id, ...(rec?.address && { address: rec.address }), exitCode: 1, reason, saved: null, unsaved: reason }));
	}
	for (const [id, at] of found.sort((a, b) => a[1] - b[1])) ended.set(id, at);
	prune();

	let draining = false, closed = false, onIdle = null;
	// Each kind of job has its own slots and its own line, so neither waits for the other. With no callSlots there is one of both.
	const jobSlots = { limit: config.slots, inUse: 0, line: [] };
	const callSlots = config.callSlots === undefined ? null : { limit: config.callSlots, inUse: 0, line: [] };
	const slotsOf = body => (callSlots && body.repo === undefined ? callSlots : jobSlots);
	const shown = s => s && { limit: s.limit, inUse: s.inUse };
	// The jobs the older services (their sockets in retiringDir) still run, by kind: they share this machine, so the two together
	// never pass one limit. Read from each one's /room, kept for OLDER_TTL_MS, and read again each second while one is there.
	let olderUse = { jobs: 0, calls: 0 }, olderAt = -Infinity, olderRead = null, olderTimer = null;
	const olderOf = slots => (slots === jobSlots ? olderUse.jobs : olderUse.calls);
	const room = socketPath => new Promise(resolve => {
		const out = http.request({ socketPath, method: 'GET', path: '/room', headers: { authorization: `Bearer ${token}`, 'x-protocol-version': String(PROTOCOL_VERSION) }, timeout: 2000 }, r => {
			const chunks = [];
			r.on('data', c => chunks.push(c));
			r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
			r.on('error', () => resolve(null));
		});
		out.on('error', () => resolve(null));
		out.on('timeout', () => out.destroy());
		out.end();
	});
	const readOlder = () => {
		if (!retiringDir) return Promise.resolve();
		olderRead ??= (async () => {
			const next = { jobs: 0, calls: 0 };
			for (const socketPath of retiring(retiringDir)) {
				const r = await room(socketPath);
				const n = x => (Number.isInteger(x?.inUse) && x.inUse > 0 ? x.inUse : 0);
				next.jobs += n(r?.slots);
				// An older service with no line of its own for calls counts them with its jobs.
				if (callSlots) next.calls += n(r?.callSlots);
				else next.jobs += n(r?.callSlots);
			}
			olderUse = next;
			olderAt = now();
			// A slot an older job gave back goes to the first in each line.
			for (const slots of [jobSlots, callSlots]) while (slots?.line.length && slots.inUse + olderOf(slots) < slots.limit) { slots.inUse++; slots.line[0](true); }
			if (olderTimer && !next.jobs && !next.calls && !retiring(retiringDir).length) { clearInterval(olderTimer); olderTimer = null; }
		})().finally(() => { olderRead = null; });
		return olderRead;
	};
	const olderFresh = () => (now() - olderAt < OLDER_TTL_MS ? Promise.resolve() : readOlder());
	const watchOlder = () => { if (!olderTimer && retiringDir && retiring(retiringDir).length) { olderTimer = setInterval(() => { readOlder(); }, OLDER_TTL_MS); olderTimer.unref(); } };
	watchOlder();
	const limits = () => ({ slots: shown(jobSlots), callSlots: shown(callSlots) });
	// Resolves with true once the slot is taken, in the order of arrival, or with false after holdMs, at a drain and when the caller hangs up.
	const takeSlot = (slots, res) => new Promise(resolve => {
		if (res.destroyed) return resolve(false);
		if (slots.inUse + olderOf(slots) < slots.limit) { slots.inUse++; return resolve(true); }
		const leave = got => {
			clearTimeout(timer);
			res.off('close', gone);
			if (slots.line.includes(leave)) slots.line.splice(slots.line.indexOf(leave), 1);
			resolve(got);
		};
		const gone = () => leave(false);
		const timer = setTimeout(gone, holdMs);
		res.on('close', gone);
		slots.line.push(leave);
	});
	// Job starts take turns while the configuration copies are brought up to date, so no start swaps them under another.
	let startsTail = Promise.resolve();
	const startTurn = () => {
		let done;
		const mine = startsTail;
		startsTail = new Promise(resolve => (done = resolve));
		return mine.then(() => done);
	};
	// A freed slot goes straight to the first in the line.
	const freeSlot = slots => { if (slots.line.length) slots.line[0](true); else slots.inUse--; };
	// One event, the time limit or the caller of `res` hanging up, whichever comes first.
	const wait = (set, ms, res) => new Promise(resolve => {
		const done = () => { clearTimeout(timer); res.off('close', done); set.delete(done); resolve(); };
		const timer = setTimeout(done, ms);
		res.on('close', done);
		set.add(done);
	});
	const release = set => { for (const done of [...set]) done(); };
	const wake = job => release(job.waiters);
	const wakeAll = job => { wake(job); release(job.endWaiters); };

	let healthAt = null, healthNow = null;
	const unhealthy = () => {
		if (healthAt === null || now() - healthAt >= healthTtlMs) {
			healthAt = now();
			healthNow = Promise.resolve().then(health).catch(e => [`the health check failed: ${String(e?.message ?? e).slice(0, 100)}`]);
		}
		return healthNow;
	};

	// Every token lent so far is hidden from what this job says.
	const hideLent = job => { for (const v of lender?.values ?? []) if (!job.secrets.includes(v)) job.secrets.push(v); };
	const say = (job, text) => { addStep(job, text); wake(job); };

	// Points the job's gh at the lent token (gh-read.mjs) and keeps it fresh. When none can be lent the job reads with GH_TOKEN.
	async function lendReads(job, childEnv) {
		let lent = false, told = null;
		const reads = path.join(job.dir, 'gh-reads');
		const once = async () => {
			const got = await lender.lend().catch(e => ({ why: String(e?.message ?? e) }));
			hideLent(job);
			const line = got.file ? 'github read: lent token' : `github read: GH_TOKEN (nothing could be lent: ${got.why})`;
			if (line !== told) say(job, (told = line));
			if (got.file) Object.assign(childEnv, { CELL_GH_TOKEN_FILE: got.file, CELL_GH_READS: reads });
			lent ||= !!got.file;
		};
		await once();
		// A job that began with no token keeps GH_TOKEN: its environment is set.
		const timer = lent ? setInterval(once, renewMs) : null;
		return () => {
			clearInterval(timer);
			hideLent(job);
			let words = [];
			try { words = fs.readFileSync(reads, 'utf8').split('\n').filter(Boolean); } catch { /* no read */ }
			const fell = words.filter(w => w.startsWith('fallback'));
			if (fell.length) say(job, `github read: ${fell.length} of ${words.length} reads were not answered for the lent token and used GH_TOKEN; the last: ${fell.at(-1).slice(9)}`);
			return { githubRead: lent ? 'lent token' : 'GH_TOKEN' };
		};
	}

	// The step lines the hook has written since the last read, masked and cut.
	function readSteps(job) {
		hideLent(job);
		if (job.steps.length >= STEPS_MAX) return;
		let text = '';
		try {
			const fd = fs.openSync(job.stepFile, 'r');
			try {
				const buf = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - job.stepsRead));
				if (buf.length) text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, job.stepsRead)).toString('latin1');
			} finally { fs.closeSync(fd); }
		} catch { return; }
		const end = text.lastIndexOf('\n') + 1;
		if (!end) return;
		const raw = Buffer.from(text.slice(0, end), 'latin1');
		job.stepsRead += raw.length;
		for (const line of raw.toString('utf8').split('\n').slice(0, -1)) {
			try { addStep(job, JSON.parse(line)); } catch { /* a torn line */ }
		}
		wake(job);
	}
	function addStep(job, text) {
		if (job.steps.length < STEPS_MAX) job.steps.push(redact(text, job.secrets).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, STEP_MAX));
	}

	// The hooks of this job (its steps and messages), as a settings file Pool Shark adds to Claude's --settings.
	// A helper (`dir`) keeps its own place in its own transcript and reads an empty inbox: a message is for the job's main agent.
	function settingsFile(job, dir = job.dir) {
		const q = s => `'${String(s).replaceAll("'", "'\\''")}'`;
		const at = n => path.join(dir, n);
		const command_ = [process.execPath, HOOK, dir === job.dir ? job.inbox : at('inbox'), at('read'), job.stepFile, at('seen')].map(q).join(' ');
		const hook = [{ hooks: [{ type: 'command', command: command_ }] }];
		const file = at('settings.json');
		writeState(file, JSON.stringify({ hooks: { PreToolUse: hook, PostToolUse: hook, Stop: hook } }));
		return file;
	}

	// The job's helpers. Each is its own `poolshark run` in the same checkout, with its own mark for what it leaves running.
	function helpersOf(job, body, { cwd, env: helperEnv, brief, signal, command }) {
		let count = 0;
		const start = async (node, promptText, { signal: stop, minutes }) => {
			const dir = path.join(job.dir, `helper-${count++}`);
			stateFolder(dir);
			const own = { ...helperEnv, CELL_JOB_SETTINGS: settingsFile(job, dir) };
			let r;
			try {
				r = await exec(command[0], [...command.slice(1), ...runArgs({ ...body, model: node.model ?? body.model, timeoutMin: minutes }, cwd)], {
					env: own, cwd, input: `${brief}${promptText}`, signal: stop, killGraceMs, timeoutMs: minutes * 60_000 + TIMEOUT_GRACE_MS,
				});
			} finally {
				const left = await endLeft(`CELL_JOB_SETTINGS=${own.CELL_JOB_SETTINGS}`, { env, graceMs: Math.min(2000, killGraceMs) }).catch(() => 0);
				if (left) log(`job ${job.id} helper ${node.id} left ${left} processes running: ended`);
			}
			hideLent(job);
			const out = readOutput(job.id, r, job);
			return { ok: out.exitCode === 0, text: out.result, reason: out.reason, noRoom: out.exitCode === 3, timedOut: r.timedOut };
		};
		return createFan({ fan: body.fan, store: path.join(config.stateDir, 'fan'), cwd, start, signal, say: line => say(job, line), now });
	}

	// The pictures a drawing's helpers and agent made come home as one commit on the branch (the engine lifts it off), with no agent
	// asked to: the job's finish pushes it. Every git here runs in the job's own environment, so its hooks stay on.
	async function keepPictures(job, cwd, branch, jobGit) {
		if (branch === 'main' || branch === 'master') return;
		let drawn = false;
		try { drawn = fs.readdirSync(path.join(cwd, PICTURES_DIR), { recursive: true, withFileTypes: true }).some(f => !f.isDirectory()); } catch { /* none */ }
		if (!drawn) return;
		const git = args => exec('git', ['-C', cwd, ...args], { env: jobGit, timeoutMs: GIT_MS });
		const not = why => say(job, `the pictures were not committed: ${why}`);
		const added = await git(['add', '-f', '--', PICTURES_DIR]);
		if (added.code !== 0) return not(added.stderr);
		if ((await git(['diff', '--cached', '--quiet', '--', PICTURES_DIR])).code === 0) return;
		const amend = String((await git(['log', '-1', '--format=%s'])).stdout).trim() === PICTURES_MARK;
		if (amend) {
			// A commit origin holds is never changed.
			const asked = await git(['ls-remote', 'origin', `refs/heads/${branch}`]);
			const tip = String(asked.stdout).split('\t')[0];
			const held = async ref => (await git(['merge-base', '--is-ancestor', 'HEAD', ref])).code === 0;
			if (asked.code !== 0 || (tip && await held(tip)) || await held(`refs/remotes/origin/${branch}`)) {
				await git(['reset', '--quiet', '--', PICTURES_DIR]);
				return not('the last commit is already a pictures commit on origin, or origin could not be asked');
			}
		}
		const who = (await git(['var', 'GIT_COMMITTER_IDENT'])).code === 0 ? [] : ['-c', 'user.name=Job service', '-c', 'user.email=noreply@example.invalid'];
		const made = await git([...who, 'commit', '--quiet', ...(amend ? ['--amend'] : []), '-m', PICTURES_MARK, '--', PICTURES_DIR]);
		if (made.code !== 0) {
			await git(['reset', '--quiet', '--', PICTURES_DIR]);
			return not(made.stderr);
		}
	}

	async function runJob(job, body) {
		const { id } = job;
		const signal = job.ac.signal;
		const fail = (reason, status = 200) => ({ status, body: { jobId: id, exitCode: 1, reason } });
		let work = null, given = {}, answer, stoppedMain = false, browserRun = null, browserLines = [];
		try {
			// A job that names the signed-in browser gets its own from this machine (src/receiver-browser.mjs), before anything else: a machine that
			// cannot serve it (a Railway cell holds no browser) refuses in about a second, with no key read, checkout or agent, and the engine sends
			// the run to the next place, asking no one. A browser that started is ended by the `finally` below however the job ends.
			if (body.browser && browserJob) {
				browserRun = await browserJob({ request: body.browser, signal });
				// A job cancelled while it waited is not a refusal: the run goes to no other place.
				if (!browserRun.ok) return fail(signal.aborted ? 'cancelled before it started' : `${browserRun.code}: ${browserRun.reason}`);
			}
			if (job.address) {
				work = await checkouts.prepare({ jobId: id, address: job.address, branch: body.branch, listFile, limiterOff: limiterOff(body), step: text => { addStep(job, text); wake(job); } });
				if (work.error) { const error = redact(work.error, job.secrets), { code } = work; work = null; return { status: 422, body: { jobId: id, error, ...(code && { code }) } }; }
			}
			if (signal.aborted) return fail('cancelled before it started');
			// Keys are read at the start of every job, so a changed key reaches this one with no restart.
			let why = null;
			given = await Promise.resolve(keys?.all ? keys.all() : {}).then(jobKeys, e => { why = String(e?.message ?? e); return null; });
			if (!given) { given = {}; return fail(`the keys could not be read: ${why}`); }
			job.secrets.push(...withoutOwners(Object.values(given), [job.address, ...Object.values(repos)]), ...(body.limiter?.token ? [body.limiter.token] : []), ...(engineEnv(env).OF_ENGINE_TOKEN ? [env.CELL_ENGINE_TOKEN] : []));
			const childEnv = { ...jobEnv(env), ...given, ...(work?.env ?? {}), ...limiterEnv(body), ...engineEnv(env), ...boardEnv(env), ...(browserRun?.env ?? {}), CELL_SECRET_NAMES: Object.keys(given).join(' '), CELL_JOB_SETTINGS: settingsFile(job),
				OF_CAPTURE: CAPTURE_SCRIPT };
			// A call builds nothing in the folder the repositories' builds share, and reads no instruction file of the machine.
			if (!work) { delete childEnv.CARGO_TARGET_DIR; childEnv.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1'; }
			const cwd = work?.dir ?? path.join(callsDir, id);
			// The Pool Shark in use when the job starts is the one it ends with, its helpers too: a swap moves the next job only.
			const command = swap ? swap.command() : baseCommand;
			job.state = 'running';
			write(id, { state: 'running', address: job.address });
			const lentDone = lender ? await lendReads(job, childEnv) : null;
			const reading = setInterval(() => readSteps(job), STEP_READ_MS);
			let read = {};
			// With helpers the job's time covers them and the main agent together.
			const minutes = body.timeoutMin ?? DEFAULT_TIMEOUT_MIN, began = now();
			const helping = new AbortController();
			let fan = null, clock = null, outOfTime = false;
			const timedOutWords = `the helpers did not end in the job's ${minutes} min; then timed out`;
			try {
				if (!work) stateFolder(cwd);
				let block = '';
				if (body.fan) {
					signal.addEventListener('abort', () => helping.abort(), { once: true });
					if (signal.aborted) helping.abort();
					clock = setTimeout(() => { outOfTime = true; helping.abort(); }, minutes * 60_000);
					// The signed-in browser is the main agent's alone.
					const helperEnv = { ...childEnv };
					for (const k of Object.keys(browserRun?.env ?? {})) delete helperEnv[k];
					fan = helpersOf(job, body, { cwd, env: helperEnv, brief: work.brief ?? '', signal: helping.signal, command });
					const first = await fan.before();
					if (first.ok) block = first.text;
					else answer = { jobId: id, lane: null, account: null, exitCode: 1, result: '', reason: outOfTime ? timedOutWords : first.reason };
				}
				if (!answer) {
					const main = (prompt, resume) => {
						const leftMs = fan || went ? Math.max(60_000, minutes * 60_000 - (now() - began)) : minutes * 60_000;
						return exec(command[0], [...command.slice(1), ...runArgs(fan || went ? { ...body, timeoutMin: Math.ceil(leftMs / 60_000) } : body, cwd, resume)], {
							env: { ...childEnv, ...poolTokenEnv(env) }, cwd, input: `${work?.brief ?? ''}${browserRun?.note ?? ''}${prompt}${block ? `\n\n${block}` : ''}`, signal, killGraceMs,
							timeoutMs: leftMs + TIMEOUT_GRACE_MS,
						});
					};
					// The job goes on in the session it names, with that session's own words. A session that cannot go on here (it is gone, it is
					// too long, or this Pool Shark cannot do it) costs no try: the same job starts a new one with the whole prompt.
					let went = false, lost = null, r = null;
					if (body.session) {
						r = await main(body.session.prompt, body.session.id);
						went = true;
						lost = sessionLost(r);
						if (lost && !signal.aborted) { say(job, `the session could not go on, so a new one starts: ${redact(lost, job.secrets).slice(0, 200)}`); r = null; }
					}
					r ??= await main(`${lost ? AFTER_LOST : ''}${body.prompt}`);
					stoppedMain = r.timedOut || r.aborted;
					answer = readOutput(id, r, job);
					if (answer.session && body.session) Object.assign(answer.session, lost ? { resumed: false, why: redact(lost, job.secrets).slice(0, 300) } : { resumed: true });
					if (fan && answer.exitCode === 0) {
						const rest = await fan.after(answer.result);
						if (!rest.ok) Object.assign(answer, { exitCode: 1, reason: outOfTime ? timedOutWords : rest.reason });
					}
					// A redraw has no helpers: its answer names the pictures it took (live, 2026-12-29: they stayed here, and the design was drawn again each time).
					if (work && answer.exitCode === 0 && (fan || NAMES_PICTURES.test(answer.result))) await keepPictures(job, cwd, body.branch, childEnv);
				}
			} finally {
				clearTimeout(clock);
				await fan?.stop();
				clearInterval(reading);
				readSteps(job);
				read = lentDone?.() ?? {};
				if (browserRun?.ok) { browserLines = await browserRun.finish({ keys: Object.keys(given).length > 0 }); browserRun = null; }
				// A script the job put in the background would run on for hours, with no one to read its result, and keep the machine full.
				const left = await endLeft(`CELL_JOB_SETTINGS=${childEnv.CELL_JOB_SETTINGS}`, { env, graceMs: Math.min(2000, killGraceMs) }).catch(() => 0);
				if (left) log(`job ${id} left ${left} processes running: ended`);
				if (!work) fs.rmSync(cwd, { recursive: true, force: true });
			}
			answer = { ...answer, ...read, ...(browserLines.length && { browserLines }), ...(fan && { helpers: fan.list() }) };
			return { status: 200, body: answer, stopped: stoppedMain || /(^|; then )timed out$/.test(answer.reason ?? '') };
		} catch (e) {
			return fail(`the job could not be run: ${redact(e?.message ?? e, job.secrets).slice(0, 200)}`);
		} finally {
			// A job that ended before its agent (a failed checkout, unreadable keys, a cancel) still ends the browser it started.
			if (browserRun?.ok) await browserRun.finish({ keys: false }).catch(() => {});
			if (work) job.finish = () => work.finish({ stopped: signal.aborted || /timed out$/.test(answer?.reason ?? ''), exitCode: answer?.exitCode ?? 1, keys: given });
		}
	}

	function readOutput(id, r, { secrets, address }) {
		let rec = null;
		try { rec = JSON.parse(String(r.stdout).trim()); } catch { /* a crash prints no JSON */ }
		const exitCode = r.timedOut || r.aborted ? 1 : (r.code ?? 1);
		let reason = r.timedOut ? 'timed out' : r.aborted ? 'aborted' : '';
		if (!reason && exitCode !== 0) reason = typeof rec?.reason === 'string' ? rec.reason : String(r.stderr).split('\n').filter(Boolean).slice(-5).join(' | ');
		reason = redact(reason, secrets).slice(0, 600);
		const model = rec?.model_run ?? rec?.model;
		return { jobId: id, lane: rec?.lane ?? null, account: rec?.account ?? null, exitCode, result: typeof rec?.result === 'string' ? redact(rec.result, secrets) : '', ...(model ? { model } : {}), ...(address ? sessionOf(rec) : spentOf(rec)), ...(reason ? { reason } : {}) };
	}

	// Runs a job to its stored answer. The slot is taken before this is called and freed whatever happens.
	async function carry(job, body) {
		let out;
		try {
			out = await runJob(job, body);
			if (job.finish) {
				const done = await job.finish().catch(e => { const note = `the job's work could not be saved: ${String(e?.message ?? e).slice(0, 200)}`; return { pushRefused: true, note, saved: null, unsaved: note }; });
				const note = redact(done?.note ?? '', job.secrets);
				if (note) out.body.reason = [out.body.reason, note].filter(Boolean).join('; ');
				// Commits that did not reach origin are lost with the checkout: the job then reads as failed, never as done.
				if (done?.pushRefused && out.body.exitCode === 0) out.body.exitCode = 1;
				if (done?.patch) out.body.patch = done.patch;
				notePushed(env.POOLSHARK_STATE_DIR ?? '/var/lib/poolshark', job.caller, done?.pushed);
				Object.assign(out.body, keptOf(done?.unsaved ? { ...done, unsaved: redact(done.unsaved, job.secrets).slice(0, 600) } : done));
			}
			// A stopped job with no checkout had nothing to save.
			if (job.cancelled && !job.finish) Object.assign(out.body, { saved: null, nothing: true });
			if (job.cancelled) out = { status: 200, body: { ...out.body, jobId: job.id, exitCode: 1, state: 'cancelled', reason: ['cancelled by the caller', out.body.reason].filter(Boolean).join('; ') } };
			if (job.address) out.body.address = job.address;
			const messages = readMessages(job);
			if (messages.length) out.body.messages = messages;
			if (body.steps) out.body.steps = job.steps;
			// Before the answer is stored (the engine may then remove this cell), its Pool Shark records go to the engine. A failed send is logged and holds nothing.
			await (sendOut ?? (() => sendRecords({ env, stateDir: env.POOLSHARK_STATE_DIR ?? '/var/lib/poolshark', log })))().catch(() => {});
			write(job.id, finishedAs(out.status, out.body));
			ended.set(job.id, now());
			log(`job ${job.id} ended: exit ${out.body.exitCode ?? '-'} status ${out.status}`);
			return out;
		} finally {
			live.delete(job.id);
			fs.rmSync(job.dir, { recursive: true, force: true });
			wakeAll(job);
			freeSlot(job.slots);
			if (live.size === 0) onIdle?.();
			prune();
		}
	}
	const readMessages = job => { try { return fs.readFileSync(job.inbox, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

	// The caller's private list, as salted hashes. Equal to the stored one: nothing moves. Else 409 asks for it.
	function takeWords(words) {
		if (words === null || typeof words !== 'object' || !/^[0-9a-f]{64}$/.test(words.sha256)) return refuse(400, 'words must be {sha256, text?}');
		let held = null;
		try { held = sha256(fs.readFileSync(listFile, 'utf8')).toString('hex'); } catch { /* no list yet */ }
		if (held === words.sha256) return null;
		if (words.text === undefined) return refuse(409, "the job service's private list differs from the caller's; send it", { wordsWanted: true });
		if (typeof words.text !== 'string' || sha256(words.text).toString('hex') !== words.sha256) return refuse(400, 'words.text does not match its sha256');
		if (!words.text.startsWith(LIST_HEADER)) return refuse(400, 'words.text is not a Spillproof hash list');
		writeState(listFile, words.text);
		return null;
	}

	// What a refusal for no free slot says: the slots in use and, for each job that holds one, the caller's name and how long it has run.
	// It is one line of text, so it reaches the engine through every client, and it holds no word of a brief.
	const fullWords = slots => {
		const held = [...live.values()].filter(j => j.slots === slots).slice(0, HOLDERS_MAX);
		const list = held.map(j => `${j.caller} ${Math.round((now() - j.since) / 1000)}s${j.cancelled ? ' stopping' : ''}`);
		return `at capacity: ${slots.inUse + olderOf(slots)} of ${slots.limit} slots busy [${list.join(', ')}]`;
	};

	const drainingAnswer = () => {
		// The caller asks again soon, never after the longest time limit left: a slot may be free by then, here or on the next service.
		const left = Math.max(0, ...[...live.values()].map(j => j.deadline - now()));
		return refuse(503, 'restarting: running jobs are finishing first', { draining: true }, { 'retry-after': String(left ? Math.min(RETRY_AFTER_S, Math.ceil(left / 1000)) : RETRY_AFTER_S) });
	};

	async function postRun(req, res, send) {
		const arrived = Date.now();
		const raw = await readBody(req);
		if (raw === null) return send(refuse(413, `the body is over ${MAX_BODY_BYTES} bytes`));
		let body;
		try { body = JSON.parse(raw); } catch { return send(refuse(400, 'body is not JSON')); }
		const bad = bodyError(body, repos, platform === 'darwin' ? OWN_MAX_TIMEOUT_MINUTES : REMOTE_MAX_TIMEOUT_MINUTES);
		if (bad) return send(bad);
		// A caller that lost our answer sends its own id again: the job runs once.
		const seen = () => body.jobId !== undefined && (live.has(body.jobId) || read(body.jobId)) && refuse(409, 'the job was taken before', { seen: true, jobId: body.jobId });
		if (seen()) return send(seen());
		if (draining) return send(drainingAnswer());
		const slots = slotsOf(body);
		// Not a 429: no wait helps, so the caller goes to its next machine at once.
		if (slots.limit === 0) return send(slots === callSlots ? refuse(503, 'this machine takes no calls (jobs with no repository): its limit for them is 0', { code: 'no-calls' })
			: refuse(503, 'this machine takes only calls (jobs with no repository)', { code: 'calls-only' }));
		if (body.repo !== undefined && body.words !== undefined) {
			const no = takeWords(body.words);
			if (no) return send(no);
		}
		const unfit = await Promise.resolve().then(preflight).catch(e => [String(e?.message ?? e).slice(0, 100)]);
		if (unfit.length) return send(refuse(503, `this cell cannot take a job: ${unfit.join('; ')}`, { code: 'cell-unfit', failed: unfit }));
		// At capacity the request is held until a job ends, then refused with no wait named: the caller asks again on its own event.
		if (!draining) await olderFresh();
		const got = !draining && await takeSlot(slots, res);
		const not = res.destroyed ? () => {} : draining ? () => send(drainingAnswer()) : !got ? () => send(refuse(429, fullWords(slots))) : seen() ? () => send(seen()) : null;
		if (not) { if (got) freeSlot(slots); return not(); }
		if (!pins) return take(body, slots, res, send);
		// The wait for the copies ends here, whatever GitHub does. Then a job with no need starts on the files as they are.
		const deadline = Math.max(arrived + startMs, Date.now() + updateLeastMs);
		// Turns only where a swap must not reach a running job (a Linux cell). On a Mac, starts that arrive together share one update.
		const done = pins.swapsUnderJobs ? () => {} : await startTurn();
		let taken;
		try {
			let refusal = null;
			if (!res.destroyed && !draining && !seen()) {
				try {
					const ms = deadline - Date.now();
					const behind = pins.behind(body.needs, ms > 0 ? await pins.before(live.size > 0, ms) : {});
					if (behind.length) refusal = () => send(refuse(503, `config-behind: this ${body.needs} job needs the latest ${behind.join(', ')}, and this machine does not have it`, { code: 'config-behind' }));
				} catch (e) { freeSlot(slots); throw e; }
			}
			// The update took time: the caller may have left, or the service begun to stop.
			const late = res.destroyed ? () => {} : draining ? () => send(drainingAnswer()) : seen() ? () => send(seen()) : refusal;
			if (late) { freeSlot(slots); return late(); }
			// The job is in `live` when take() returns, so the next start sees it.
			taken = take(body, slots, res, send);
		} finally { done(); }
		return taken;
	}

	// The job of a taken slot: it is in `live` before the first await.
	async function take(body, slots, res, send) {
		let id = body.jobId ?? randomBytes(6).toString('hex');
		while (live.has(id) || read(id)) id = randomBytes(6).toString('hex');
		const dir = path.join(runDir, id);
		// The address is settled once, here, and kept in the job's record.
		const job = { id, slots, caller: String(body.caller ?? 'service'), since: now(), address: body.repo === undefined ? undefined : body.address ?? repos[body.repo], dir, inbox: path.join(dir, 'inbox'), stepFile: path.join(dir, 'steps'), stepsRead: 0, steps: [], secrets: [token, env.GH_TOKEN, ...withoutOwners(secrets, [body.address, ...Object.values(repos)])], waiters: new Set(), endWaiters: new Set(), ac: new AbortController(), state: 'queued', cancelled: false, finish: null, deadline: now() + (body.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000 };
		try {
			stateFolder(dir);
			write(id, { state: 'queued', address: job.address });
		} catch (e) { freeSlot(slots); throw e; }
		live.set(id, job);
		if (body.detach) {
			send({ status: 202, body: { jobId: id, status: 'queued' } });
			return carry(job, body).catch(e => log(`job ${id} could not be stored: ${String(e?.message ?? e).slice(0, 200)}`));
		}
		// A caller that hangs up cannot read the answer, so the job stops.
		res.on('close', () => { if (!res.writableEnded) job.ac.abort(); });
		return send(await carry(job, body));
	}

	async function getJob(id, url, res, send) {
		const seconds = Number(url.searchParams.get('hold'));
		// waitMs waits for the end alone, so a job with many steps does not answer its caller at each one.
		const waitMs = Number(url.searchParams.get('waitMs')), toEnd = waitMs > 0;
		const hold = toEnd ? Math.min(waitMs, WAIT_MAX_MS) : seconds > 0 ? Math.min(seconds * 1000, holdMs) : 0;
		const raw = url.searchParams.get('steps');
		const from = raw !== null && /^\d{1,6}$/.test(raw) ? Number(raw) : null;
		const steps = list => (from === null || !list ? {} : { steps: list.slice(from) });
		const until = now() + hold;
		let job = live.get(id);
		while (job && !closed && !res.destroyed && until > now() && (toEnd || !(from !== null && job.steps.length > from))) {
			await wait(toEnd ? job.endWaiters : job.waiters, until - now(), res);
			job = live.get(id);
		}
		if (job) return send({ status: 202, body: { jobId: id, ...(job.address && { address: job.address }), status: job.state, ...(hold ? { held: true } : {}), ...steps(job.steps) } });
		const rec = read(id);
		if (rec?.state !== 'done') return send(refuse(404, 'no such job'));
		const { steps: stored, ...body } = rec.body;
		return send({ status: rec.status, body: { ...body, ...steps(stored ?? (from === null ? null : [])) } });
	}

	async function action(id, what, url, req, res, send) {
		const job = live.get(id);
		if (!job && !read(id)) return send(refuse(404, 'no such job'));
		if (what === 'cancel') {
			const state = job ? 'cancelled' : 'already-done';
			if (job) {
				job.cancelled = true;
				job.ac.abort();
				// Held until the job has ended and its work is saved and pushed. Every cancel reads the same stored answer.
				const seconds = Number(url.searchParams.get('hold') ?? NaN);
				const until = now() + (seconds >= 0 ? Math.min(seconds * 1000, holdMs) : holdMs);
				while (live.has(id) && !closed && !res.destroyed && until > now()) await wait(job.waiters, until - now(), res);
			}
			const rec = live.has(id) ? null : read(id);
			return send({ status: 200, body: { jobId: id, state, ...(rec?.state === 'done' ? keptOf(rec.body) : {}) } });
		}
		if (!job) return send(refuse(409, 'the job is not running'));
		const raw = await readBody(req);
		if (raw === null) return send(refuse(413, 'the body is too big'));
		let text;
		try { text = JSON.parse(raw).text; } catch { return send(refuse(400, 'body is not JSON')); }
		text = typeof text === 'string' ? text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim() : '';
		if (!text) return send(refuse(400, 'text must be a non-empty string'));
		if (Buffer.byteLength(text) > MESSAGE_MAX_BYTES) return send(refuse(413, `text is over ${MESSAGE_MAX_BYTES} bytes`));
		if (!live.has(id)) return send(refuse(409, 'the job is not running'));
		fs.appendFileSync(job.inbox, `${JSON.stringify({ at: new Date(now()).toISOString(), text })}\n`, { mode: 0o600 });
		return send({ status: 200, body: { jobId: id, state: 'delivered' } });
	}

	// One command of a question the owner pressed (src/command-run.mjs). The press is proved by the engine's signature with the shared token.
	async function postCommand(req, res, send) {
		const raw = await readBody(req);
		if (raw === null) return send(refuse(413, 'the body is too big'));
		let b;
		try { b = JSON.parse(raw); } catch { return send(refuse(400, 'body is not JSON')); }
		const canon = b?.canon, n = b?.n;
		if (!canon || !Array.isArray(canon.commands) || !Number.isInteger(n) || typeof canon.commands[n] !== 'string') return send(refuse(400, 'canon.commands and n name the command to run'));
		const fault = pressFault(token, b.press, canon, now());
		if (fault) return send(refuse(403, fault, { code: 'no_press' }));
		if (config.commandFolders && canon.folder != null && !(canon.folder in config.commandFolders)) return send(refuse(403, `this machine has no folder named ${canon.folder}`, { code: 'no_folder' }));
		const ac = new AbortController();
		res.on('close', () => { if (!res.writableEnded) ac.abort(); });
		const idleMs = Number.isInteger(b.idleMs) && b.idleMs >= 1000 && b.idleMs <= IDLE_MS ? b.idleMs : IDLE_MS;
		const out = await runStep({ argv: argvOf(canon.commands[n]), cwd: config.commandFolders?.[canon.folder] ?? config.scratch ?? undefined, env: childEnv(env), idleMs, signal: ac.signal, clean: t => cleanText(t, secrets) });
		return send({ status: 200, body: { ok: out.code === 0, ...out } });
	}

	// The body, or null when it is over the limit.
	const readBody = req => new Promise(resolve => {
		let size = 0;
		const chunks = [];
		req.on('data', c => { size += c.length; if (size <= MAX_BODY_BYTES) chunks.push(c); });
		req.on('end', () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8')));
		req.on('error', () => resolve(''));
	});

	const want = sha256(`Bearer ${token}`);
	async function handle(req, res) {
		const url = new URL(req.url, 'http://service');
		const send = ({ status, body, headers = {} }) => {
			if (res.destroyed || res.writableEnded) return;
			res.writeHead(status, { 'content-type': 'application/json', ...headers });
			res.end(mask(JSON.stringify(body), secrets));
		};
		const get = req.method === 'GET';
		const route = url.pathname;
		if (get && route === '/health') {
			const failed = await unhealthy();
			return send({ status: failed.length ? 503 : 200, body: { ok: !failed.length, draining, cell: major, version: cellVersion, ...((swap?.version() ?? poolshark) ? { poolshark: swap?.version() ?? poolshark } : {}), ...(swap?.alarms().length ? { alarms: swap.alarms() } : {}), ...(spillproof ? { spillproof } : {}), ...(pins ? { config: pins.health() } : {}), ...limits(), ...(failed.length ? { failed } : {}) } });
		}
		if (get && route === '/version') return send({ status: 200, body: { cell: major, version: cellVersion, protocol: PROTOCOL_VERSION, callOptions: CALL_OPTIONS, waits: true, fan: true } });
		if (!timingSafeEqual(sha256(req.headers.authorization ?? ''), want)) return send(refuse(401, 'unauthorized'));
		const version = Number(req.headers['x-protocol-version'] ?? PROTOCOL_VERSION);
		if (version !== PROTOCOL_VERSION) return send(refuse(426, `this service serves protocol ${PROTOCOL_VERSION}`));
		if (get && route === '/repos') return send({ status: 200, body: { repos: Object.keys(repos) } });
		// The engine reads a cell's Pool Shark job records here before it removes the cell (bearer token checked above).
		if (get && route === '/poolshark/records') return send({ status: 200, body: { records: linesOf(env.POOLSHARK_STATE_DIR ?? '/var/lib/poolshark', 'railway', env.RAILWAY_SERVICE_ID ?? 'cell') } });
		if (get && route === '/sheet') {
			let body = await sheet();
			if (body && pins) body = { ...body, config: pins.sheet() };
			return send(body ? { status: 200, body } : refuse(404, 'not found'));
		}
		if (get && route === '/room') {
			// `room` is for a job with a repository; a caller of calls reads callSlots.
			const why = draining ? 'the service is restarting' : jobSlots.limit === 0 ? 'this machine takes only calls' : jobSlots.inUse + olderOf(jobSlots) >= jobSlots.limit ? 'at capacity' : (await unhealthy()).join('; ');
			return send({ status: 200, body: { room: !why, ...(why ? { reason: why } : {}), ...limits() } });
		}
		const m = new RegExp(`^/jobs/(${JOB_ID_PART})(?:/(cancel|message))?$`).exec(route);
		// A job an older receiver is still running is asked of that one.
		if (m && !live.has(m[1]) && read(m[1])?.state !== 'done' && retiringDir && retiring(retiringDir).length) {
			const raw = req.method === 'POST' ? await readBody(req) : '';
			if (raw === null) return send(refuse(413, 'the body is too big'));
			for (const socketPath of retiring(retiringDir)) {
				const answer = await ask(socketPath, req, raw);
				if (answer && answer.status !== 404) { res.writeHead(answer.status, { 'content-type': 'application/json' }); return res.end(answer.text); }
			}
			return send(refuse(404, 'no such job'));
		}
		if (m && get && !m[2]) return getJob(m[1], url, res, send);
		if (m && req.method === 'POST' && m[2]) return action(m[1], m[2], url, req, res, send);
		if (req.method === 'POST' && route === '/command') return postCommand(req, res, send);
		if (req.method === 'POST' && route === '/run') return postRun(req, res, send);
		return send(refuse(404, 'not found'));
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch(e => {
			log(`request failed: ${redact(e?.message ?? e, [token]).slice(0, 200)}`);
			if (res.headersSent) return res.destroy();
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: false, error: 'internal error' }));
		});
	});
	const ask = (socketPath, req, raw) => new Promise(resolve => {
		const out = http.request({ socketPath, method: req.method, path: req.url, headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' } }, r => {
			const chunks = [];
			r.on('data', c => chunks.push(c));
			r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
			r.on('error', () => resolve(null));
		});
		out.on('error', () => resolve(null));
		out.end(raw);
	});
	// A change of version: the port is freed at once for the new version, and this one answers for its own jobs on a socket until they end.
	let retired = null;
	const retire = () => (retired ??= retireOnce());
	const retireOnce = () => {
		const ending = drain();
		if (!retiringDir) return ending;
		stateFolder(retiringDir);
		const socketPath = path.join(retiringDir, `${process.pid}.sock`);
		fs.rmSync(socketPath, { force: true });
		const side = http.createServer(server.listeners('request')[0]);
		const refuses = address => new Promise(resolve => {
			const probe = () => { const c = net.connect(address.port, address.family === 'IPv6' ? '::1' : '127.0.0.1'); c.on('connect', () => { c.destroy(); setImmediate(probe); }); c.on('error', () => resolve()); };
			probe();
		});
		const freed = new Promise(resolve => side.listen(socketPath, () => { const address = server.address(); server.close(); server.closeIdleConnections(); resolve(address ? refuses(address) : undefined); }));
		// `freed` settles once a call to the port is refused, not once close was asked: a caller waits on it and never on a clock.
		return Object.assign(ending.then(() => new Promise(resolve => { side.close(resolve); side.closeAllConnections(); fs.rmSync(socketPath, { force: true }); })), { freed });
	};
	// Takes no new job; resolves once every running one has ended.
	const drain = () => {
		draining = true;
		for (const slots of [jobSlots, callSlots]) for (const leave of [...slots?.line ?? []]) leave(false);
		return live.size === 0 ? Promise.resolve() : new Promise(resolve => (onIdle = resolve));
	};
	const stopAll = () => { for (const job of live.values()) job.ac.abort(); };
	const close = () => new Promise(resolve => {
		closed = true;
		clearInterval(olderTimer);
		for (const job of live.values()) wakeAll(job);
		server.close(resolve);
		server.closeIdleConnections();
	});
	return { server, drain, retire, stopAll, close, jobs: live, waiting: () => ({ slots: jobSlots.line.length, callSlots: callSlots?.line.length ?? 0, ends: [...live.values()].reduce((n, job) => n + job.endWaiters.size, 0) }) };
}
