// The small parts the receiver shares: the job protocol constants, a process runner and the state-file writer.
// The protocol is Pool Shark's job protocol, version 1: a client written for it talks to this receiver unchanged.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const REMOTE_MAX_TIMEOUT_MINUTES = 120;
export const JOB_ID_PART = '[0-9a-f]{12}';
export const JOB_ID_RE = new RegExp(`^${JOB_ID_PART}$`);
export const BUILT_IN_KINDS = Object.freeze(['mechanical', 'judgment']);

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

// Runs a program: { code, stdout, stderr, aborted, timedOut }. Never throws for a program that fails to start (code null).
export function exec(cmd, args, { env = process.env, input, timeoutMs = 60_000, cwd, signal } = {}) {
	return new Promise(resolve => {
		let out = '', err = '', timedOut = false, done = false;
		const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
		const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve({ stdout: out, stderr: err, aborted: !!signal?.aborted, timedOut, ...r }); } };
		const kill = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } };
		const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
		signal?.addEventListener('abort', kill, { once: true });
		child.stdout.on('data', d => { out += d; });
		child.stderr.on('data', d => { err += d; });
		child.on('error', e => finish({ code: null, stderr: String(e.message) }));
		child.on('close', code => finish({ code }));
		child.stdin.on('error', () => {});
		child.stdin.end(input ?? '');
	});
}
