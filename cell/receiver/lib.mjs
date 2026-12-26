// The small parts the receiver shares: the job protocol constants, a process runner and the state-file writer.
// The protocol is Pool Shark's job protocol, version 1: a client written for it talks to this receiver unchanged.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const REMOTE_MAX_TIMEOUT_MINUTES = 120;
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
