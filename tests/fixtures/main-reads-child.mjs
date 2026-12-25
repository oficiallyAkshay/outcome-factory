// One job process of tests/main-reads.test.mjs: node main-reads-child.mjs <db> <log> <what> <n>. Its `gh` is a fake that writes each call to the log.
import { appendFileSync } from 'node:fs';
import { open } from '../../src/db.mjs';
import { mainReads } from '../../src/main-reads.mjs';
import { github, rateGuard } from '../../adapters/github.mjs';

const [dbFile, log, what, n = '1'] = process.argv.slice(2);
const SHAS = Array.from({ length: 30 }, (_, i) => `c${String(i).padStart(2, '0')}`);
const limits = { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } };
const run = async (cmd, args) => {
  if (args.includes('rate_limit')) return JSON.stringify(limits);
  appendFileSync(log, `${args.join(' ')}\n`);
  const path = args[0] === 'api' ? args[1] : '';
  if (args[0] === 'pr' && args.includes('baseRefName,headRefOid')) return JSON.stringify({ baseRefName: 'main', headRefOid: 'head1' });
  if (args[0] === 'pr' && args.includes('files')) return JSON.stringify({ files: [{ path: 'shared.txt' }, { path: `own-${n}.txt` }] });
  if (args[0] === 'pr') return JSON.stringify({ state: 'OPEN', headRefOid: `head-${n}`, baseRefName: 'main', headRefName: 'b', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [] });
  if (/\/compare\//.test(path)) return JSON.stringify({ files: [{ filename: 'shared.txt' }], commits: SHAS.map(sha => ({ sha, commit: { message: `change ${sha} (#${sha.slice(1)})` } })) });
  const m = /\/commits\/(c\d\d)$/.exec(path);
  if (m) return JSON.stringify({ files: [{ filename: m[1] === 'c05' ? 'shared.txt' : `${m[1]}.txt` }], commit: { message: `change ${m[1]} (#${m[1].slice(1)})` } });
  if (/^repos\/o\/r$/.test(path)) return JSON.stringify({ default_branch: 'main', private: false });
  return 'null';
};
const db = open(dbFile);
const g = github({ repo: 'o/r', run, guard: rateGuard(), requiredCheck: 'gate', memo: mainReads(db) });
if (what === 'clash') console.log(JSON.stringify(await g.mainClash(Number(n))));
else if (what === 'record') console.log(JSON.stringify(await g.visibility()));
else if (what === 'pr') console.log(JSON.stringify(await g.pr(Number(n))));
db.close();
