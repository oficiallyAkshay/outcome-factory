// Runs Connect's two programs. When one ends, the other is stopped and the container ends, so the platform starts both again.
import { spawn } from 'node:child_process';
const run = (cmd, env) => spawn(cmd, [], { env: { ...process.env, ...env }, stdio: 'inherit' });
const both = [
	run('connect-sync', { OP_HTTP_PORT: '8081', OP_BUS_PORT: '11221', OP_BUS_PEERS: 'localhost:11220' }),
	run('connect-api', { OP_HTTP_PORT: process.env.PORT ?? '8080', OP_BUS_PORT: '11220', OP_BUS_PEERS: 'localhost:11221' }),
];
const stop = code => { for (const c of both) c.kill('SIGTERM'); setTimeout(() => process.exit(code), 3000); };
for (const c of both) { c.on('error', e => { console.error(e.message); stop(1); }); c.on('exit', code => stop(code || 1)); }
for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => stop(0));
