// A real GitHub kernel (src/github-kernel.mjs) on a fake GitHub written as a fetch function: each `gh api` the kernel makes becomes
// one request to it, with the sign-in as its bearer token, and the answer comes back as gh prints it (headers with -i, an exit 1 on
// a 304 or a refusal). No test, only a helper.
import { createKernel } from '../src/github-kernel.mjs';

export const ghOver = fetch => async (cmd, args, opts = {}) => {
  const rest = args.slice(1), headers = {};
  let method = 'GET', path = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '-H') { const [name, ...value] = rest[++i].split(': '); headers[name.toLowerCase()] = value.join(': '); }
    else if (rest[i] === '-X') method = rest[++i];
    else if (rest[i] !== '-i') path ??= rest[i];
  }
  headers.authorization = `Bearer ${opts.env?.GH_TOKEN ?? 'login'}`;
  let late;
  const res = await Promise.race([fetch(`https://api.github.com/${path}`, { method, headers }),
    new Promise((_, no) => { late = setTimeout(() => no(Object.assign(new Error(`${cmd} timed out`), { timedOut: true })), opts.timeout ?? 60_000); })]).finally(() => clearTimeout(late));
  const body = res.status === 304 || res.status === 204 ? '' : await res.text();
  const out = rest.includes('-i') ? [`HTTP/2.0 ${res.status} X`, ...[...res.headers].map(([k, v]) => `${k}: ${v}`), '', body].join('\n') : body;
  if (res.status >= 300) throw Object.assign(new Error(`gh exited 1: gh: HTTP ${res.status}\n${body}`), { out, err: `gh: HTTP ${res.status}` });
  return out;
};

// lend: async () => ({ token, spent?, low? }) or null, as a pool lends.
export function kernelOn(fetch, { lend, now } = {}) {
  const run = ghOver(fetch);
  const lender = lend && (async () => {
    const lent = await lend();
    return lent && { ...lent, run: (cmd, args, opts) => run(cmd, args, { ...opts, env: { GH_TOKEN: lent.token } }) };
  });
  return createKernel({ run, ...(lender && { lend: lender }), ...(now && { now }), log: () => {} });
}
