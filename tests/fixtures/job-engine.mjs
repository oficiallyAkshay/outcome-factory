// A job engine for the runner tests. Each step writes to <dir>/log; 'hang' waits until <dir>/release exists.
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runTree } from '../../adapters/agent/proc.mjs';

const sleep = ms => new Promise(ok => setTimeout(ok, ms));

export default async function engine({ config }) {
  const { dir } = JSON.parse(readFileSync(config, 'utf8'));
  const log = line => appendFileSync(join(dir, 'log'), `${line}\n`);
  const step = id => ({ id, kind: 'code', run: id });
  const code = {
    one: () => { log('one'); return 1; },
    hang: async () => {
      log('hang');
      writeFileSync(join(dir, 'pid'), String(process.pid));
      while (!existsSync(join(dir, 'release'))) await sleep(20);
      return 'released';
    },
    slow: async () => { log('slow-start'); await sleep(400); log('slow-end'); return 'slow'; },
    long: async () => { log('long-start'); await sleep(2500); log('long-end'); return 'long'; },
    three: () => { log('three'); return 3; },
    // An agent the real way: a CLI in its own process group. Its pid is written so a test can see it end.
    agent: async () => {
      log('agent');
      const p = runTree('sh', ['-c', `echo $$ > "${join(dir, 'agent-pid')}"; exec sleep 60`]);
      return p;
    },
  };
  const runbooks = {
    hang: { id: 'hang', steps: [step('one'), step('hang'), step('three')] },
    slow: { id: 'slow', steps: [step('one'), step('slow'), step('three')] },
    long: { id: 'long', steps: [step('long'), step('three')] },
    agent: { id: 'agent', steps: [step('agent'), step('three')] },
  };
  return { runbooks, code, waits: {}, adapters: {} };
}
