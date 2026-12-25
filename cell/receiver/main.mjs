// The cell's start: reads the settings from the environment, picks the key source, and serves. A cell has no private name: the
// repositories it serves, the token and the keys' names all come from variables the engine sets when it starts the cell.
import { serve } from './index.mjs';
import { keyProvider } from './keys.mjs';

const env = process.env;
const config = {
	name: 'cell',
	stateDir: env.POOLSHARK_STATE_DIR ?? '/var/lib/poolshark',
	service: {
		port: Number(env.PORT ?? 8000), host: '0.0.0.0', tokenField: 'CELL_TOKEN', maxConcurrent: Number(env.CELL_SLOTS ?? 1), maxLoad: null, minFreeMemMb: 512,
		repos: JSON.parse(env.CELL_REPOS ?? '{}'), keys: (env.CELL_KEYS ?? '').split(',').filter(Boolean),
	},
};
const ac = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => ac.abort());
process.exit(await serve({ config, token: env.CELL_TOKEN, command: ['poolshark'], keys: keyProvider(env), signal: ac.signal, stderr: t => process.stderr.write(t), env }));
