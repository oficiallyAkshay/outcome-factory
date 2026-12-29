import { runTree } from './exec.mjs';

// Reads the npm registry for the npm setup card (src/npm-setup.mjs): is the package listed, and was its latest version published by a trusted
// publisher, and from which repository. A fault of the read throws; it is never taken as "not on npm". Only a 404 says the package is not listed.
const slugOf = r => {
  const url = typeof r === 'string' ? r : r?.url;
  const m = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[#/].*)?$/i.exec(String(url ?? ''));
  return m ? m[1] : null;
};
export function npmRead({ fetchFn = globalThis.fetch, timeout = 15_000 } = {}) {
  return {
    async registry(pkg) {
      const res = await fetchFn(`https://registry.npmjs.org/${String(pkg).replace(/\//g, '%2F')}`, { signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
      if (res.status === 404) return { found: false };
      if (!res.ok) throw new Error(`the npm registry answered ${res.status}`);
      const doc = await res.json(), version = doc?.['dist-tags']?.latest, v = version ? doc.versions?.[version] : null;
      const by = x => (x?._npmUser?.trustedPublisher ? 'trusted-publisher' : 'user');
      // versions: each version with the time npm says it was published (ms), who published it and from which repository.
      const versions = Object.entries(doc?.versions ?? {}).map(([n, x]) => ({ version: n, at: Date.parse(doc?.time?.[n]), publishedBy: by(x), repository: slugOf(x.repository) }));
      return { found: true, latest: v ? { version, publishedBy: by(v), repository: slugOf(v.repository) } : null, versions };
    },
  };
}

// The npm command line for the npm setup (src/npm-run.mjs). Every call reads and writes the one temporary settings file it is given
// (--userconfig), so the sign-in is in no other place; a call that runs gets the signal, and an abort ends its process tree.
// The address of an approval: `npm login --auth-type=web` prints "Login at:" and the address on its output, also with no terminal
// (npm lib/utils/open-url.js outputMsg). A request for a one-time code with no terminal only fails (lib/utils/auth.js otplease):
// no address is given, and the step fails with that.
export const ADDRESS = /(?:Login at|Authenticate your account at):\s*(https?:\/\/\S+)/i;
export function npmCli({ run = runTree, bin = 'npm' } = {}) {
  const call = (args, { userconfig, signal, cwd, onStdout } = {}) => run(bin, [...args, ...(userconfig ? ['--userconfig', userconfig] : [])], { cwd, signal, onStdout, timeout: 10 * 60_000, bare: false });
  const names = list => (Array.isArray(list) ? list : []).map(m => String(m?.name ?? m).split(/\s*</)[0]);
  return {
    version: async () => String(await call(['--version'])).trim(),
    async login({ userconfig, signal, onUrl }) {
      let text = '', told = false;
      await call(['login', '--auth-type=web'], { userconfig, signal, onStdout: c => { text += c; const m = !told && ADDRESS.exec(text); if (m) { told = true; onUrl(m[1]); } } });
    },
    whoami: async o => String(await call(['whoami'], o)).trim(),
    async owners(pkg, o) {
      try { return { found: true, maintainers: names(JSON.parse(await call(['view', pkg, 'maintainers', '--json'], o) || '[]')) }; }
      catch (e) { if (/E404|404 Not Found/i.test(String(e?.message))) return { found: false }; throw e; }
    },
    publish: ({ dir, access, ...o }) => call(['publish', '--access', access], { ...o, cwd: dir }),
    async trustList(pkg, o) {
      const rows = JSON.parse((await call(['trust', 'list', pkg, '--json'], o)) || '[]');
      return (Array.isArray(rows) ? rows : []).map(t => ({ id: t.id, repo: t.repository ?? t.repo, workflow: t.file ?? t.workflow, environment: t.environment ?? '', expired: !!t.expired, publish: t.permission ? t.permission === 'publish' : t.allowPublish !== false }));
    },
    trustRevoke: (pkg, id, o) => call(['trust', 'revoke', pkg, '--id', id], o),
    trustAdd: (pkg, f, o) => call(['trust', 'github', pkg, '--repository', f.repo, '--file', f.workflow, ...(f.environment ? ['--environment', f.environment] : []), '--allow-publish', '--yes'], o),
  };
}
