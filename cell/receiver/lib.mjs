// The small parts the receiver shares: the job protocol constants, a process runner and the state-file writer.
// The protocol is Pool Shark's job protocol, version 1: a client written for it talks to this receiver unchanged.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const REMOTE_MAX_TIMEOUT_MINUTES = 120;
// The engine's own Mac has no limit of its own: its receiver takes a job up to a day (the engine sends the step's own limit).
export const OWN_MAX_TIMEOUT_MINUTES = 24 * 60;
export const JOB_ID_PART = '[0-9a-f]{12}';
export const JOB_ID_RE = new RegExp(`^${JOB_ID_PART}$`);
export const MESSAGE_MAX_BYTES = 4096;
export const STEP_MAX = 200;
export const STEPS_MAX = 1000;
export const BUILT_IN_KINDS = Object.freeze(['mechanical', 'judgment']);

// The address of a GitHub repository, owner/name. GitHub reads it without regard to case, so two are compared in lower case.
const ADDRESS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const validAddress = a => typeof a === 'string' && ADDRESS_RE.test(a) && !/\/\.{1,2}$|\.git$/i.test(a);
export const sameAddress = (a, b) => validAddress(a) && validAddress(b) && a.toLowerCase() === b.toLowerCase();
/** CELL_REPOS, { short name: owner/name }. It is optional: with none, a job must give its address. */
// The receivers of an older version that finish their own jobs after a change: one socket each, named by its pid.
export function retiring(dir) {
	let names = [];
	try { names = fs.readdirSync(dir).filter(n => /^\d+\.sock$/.test(n)); } catch { return []; }
	return names.filter(n => { try { process.kill(Number.parseInt(n, 10), 0); return true; } catch { fs.rmSync(path.join(dir, n), { force: true }); return false; } }).map(n => path.join(dir, n));
}
export const repoList = env => JSON.parse(String(env.CELL_REPOS ?? '').trim() || '{}') ?? {};

let count = 0;
export function stateFolder(dir) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
}
// A whole file through a temporary file and a rename; { exclusive } creates it and throws EEXIST when it is there.
export function writeState(file, text, { exclusive = false } = {}) {
	stateFolder(path.dirname(file));
	if (exclusive) return fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
	const tmp = `${file}.${process.pid}.${count++}.tmp`;
	try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

// Runs a program in its own process group: { code, stdout, stderr, aborted, timedOut }. Never throws for a program that fails to
// start (code null). A time limit or an abort sends the group SIGTERM, then SIGKILL after the grace. Output is capped in memory.
export const KILL_GRACE_MS = 10_000;
export const MAX_OUTPUT = 20 * 1024 * 1024;
export function exec(cmd, args, { env = process.env, input, timeoutMs = 60_000, cwd, signal, killGraceMs = KILL_GRACE_MS, maxOutput = MAX_OUTPUT } = {}) {
	return new Promise(resolve => {
		let out = '', err = '', timedOut = false, done = false, killer = null, backstop = null;
		const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
		const group = sig => { if (child.pid) try { process.kill(-child.pid, sig); } catch { /* gone */ } };
		const finish = r => {
			if (done) return;
			done = true;
			clearTimeout(timer); clearTimeout(killer); clearTimeout(backstop);
			signal?.removeEventListener('abort', stop);
			group('SIGKILL');
			resolve({ stdout: out, stderr: err, aborted: !!signal?.aborted, timedOut, ...r });
		};
		const stop = (grace = killGraceMs) => {
			if (done || killer) return;
			group('SIGTERM');
			// The backstop: a process that left the group may still hold the output open.
			killer = setTimeout(() => { group('SIGKILL'); backstop = setTimeout(() => finish({ code: child.exitCode }), 2000); }, typeof grace === 'number' ? grace : killGraceMs);
		};
		const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
		child.stdout.on('data', d => { if (out.length < maxOutput) out += String(d).slice(0, maxOutput - out.length); });
		child.stderr.on('data', d => { if (err.length < maxOutput) err += String(d).slice(0, maxOutput - err.length); });
		child.on('error', e => finish({ code: null, stderr: String(e.message) }));
		// What the program left in its group (a tool server that holds the output open) ends with it.
		child.on('exit', () => stop(Math.min(1000, killGraceMs)));
		child.on('close', code => finish({ code }));
		child.stdin.on('error', () => {});
		child.stdin.end(input ?? '');
		if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
	});
}

// The processes a job left behind: those whose environment holds `mark` (NAME=value, its value is of one job only), all they started,
// and the rest of their process groups. A program put in the background leaves the job's own group and loses its parent, so neither
// finds it. macOS hides the environment of its own programs (a shell, tee); the group brings those in. Reads environments, prints none.
export async function leftBy(mark, { env = process.env, run = exec, platform = process.platform } = {}) {
	const mac = platform === 'darwin';
	const r = await run('ps', mac ? ['-A', '-E', '-ww', '-o', 'pid=,ppid=,pgid=,command='] : ['-A', '-o', 'pid=,ppid=,pgid='], { env, timeoutMs: 15_000 });
	const all = r.stdout.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(\d+)(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: +m[1], ppid: +m[2], group: +m[3], text: m[4] }));
	const holds = p => {
		if (mac) return `${p.text} `.includes(` ${mark} `);
		try { return fs.readFileSync(`/proc/${p.pid}/environ`, 'utf8').split('\0').includes(mark); } catch { return false; }
	};
	const own = all.find(p => p.pid === process.pid)?.group;
	const found = new Set(all.filter(p => p.pid !== process.pid && holds(p)).map(p => p.pid));
	for (let size = -1; size !== found.size;) {
		size = found.size;
		const groups = new Set(all.filter(p => found.has(p.pid) && p.group !== own && p.group > 1).map(p => p.group));
		for (const p of all) if (p.pid !== process.pid && (found.has(p.ppid) || groups.has(p.group))) found.add(p.pid);
	}
	return [...found];
}

// Ends them: SIGTERM, then SIGKILL after the grace. Gives how many there were.
export async function endLeft(mark, { graceMs = 2000, ...options } = {}) {
	const first = await leftBy(mark, options);
	const send = (pids, sig) => { for (const pid of pids) try { process.kill(pid, sig); } catch { /* gone */ } };
	send(first, 'SIGTERM');
	for (let round = 0, left = first; left.length && round < 3; round++) {
		await new Promise(r => setTimeout(r, graceMs));
		left = await leftBy(mark, options);
		send(left, 'SIGKILL');
	}
	return first.length;
}
