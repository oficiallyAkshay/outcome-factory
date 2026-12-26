// What this cell can host, in the fields the engine reads (its checkSheet). cell/ is copied alone into the image, so nothing here
// comes from the engine's source.
import { REMOTE_MAX_TIMEOUT_MINUTES, repoList } from './lib.mjs';

export function sheet({ config, env = process.env, platform = process.platform } = {}) {
	// CELL_SHEET: what this machine has beside that, set by its owner (a Mac with a signed-in browser or the vault).
	const own = JSON.parse(env.CELL_SHEET || '{}');
	const repos = Object.keys(config?.service?.repos ?? repoList(env)).sort();
	return {
		os: platform === 'darwin' ? 'mac' : 'linux',
		...(repos.length ? { repos } : {}), // no list: it takes any address its GitHub token can read
		minutes: REMOTE_MAX_TIMEOUT_MINUTES,
		browser: Boolean(env.CHROME), // a signed-in browser, not the headless one of the image
		board: false,
		rewrite: false, // the pre-push hook refuses every force push
		vault: false,
		...Object.fromEntries(['browser', 'board', 'vault'].filter(k => typeof own[k] === 'boolean').map(k => [k, own[k]])),
		build: String(env.RAILWAY_GIT_COMMIT_SHA || (env.CELL_VERSION ? `cell-${env.CELL_VERSION}` : 'dev')),
	};
}
