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
      const res = await fetchFn(`https://registry.npmjs.org/${String(pkg).replace('/', '%2F')}`, { signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
      if (res.status === 404) return { found: false };
      if (!res.ok) throw new Error(`the npm registry answered ${res.status}`);
      const doc = await res.json(), version = doc?.['dist-tags']?.latest, v = version ? doc.versions?.[version] : null;
      return { found: true, latest: v ? { version, publishedBy: v._npmUser?.trustedPublisher ? 'trusted-publisher' : 'user', repository: slugOf(v.repository) } : null };
    },
  };
}
