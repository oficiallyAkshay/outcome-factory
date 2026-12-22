// A stand-in for Railway's GraphQL API (adapters/agent/railway.mjs), on a local port: no test calls the real Railway.
// Each started instance is a service with a deployment status. It has Railway's live shape (read 2026-12-22): serviceDuplicate
// answers with the template's own id, the copy shows in the project's list only after `lag` more list calls, it has no address until
// a domain is made, and the project lists the template too. Knobs: `slow` (new instances stay DEPLOYING), `keep` (a delete
// removes nothing), `echo` (every answer is an error that quotes the Authorization header back), `lag` (list calls before a copy shows).
import { createServer } from 'node:http';
import { open } from '../../src/db.mjs';
import { openBurst, burstOf, burstTick, FAR } from '../../src/burst.mjs';

export async function standIn() {
  const s = { services: new Map(), calls: [], auth: new Set(), slow: false, keep: false, echo: false, lag: 0, n: 0, pending: [] };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const { query, variables: v } = JSON.parse(raw);
      const op = /(?:mutation|query) (\w+)/.exec(query)[1];
      s.calls.push({ op, v });
      s.auth.add(req.headers.authorization);
      const send = (body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (s.echo) return send({ errors: [{ message: `bad header ${req.headers.authorization}` }] }, 401);
      if (op === 'cellStart') {
        s.pending.push({ id: `svc-${++s.n}`, n: s.n, after: s.lag });
        return send({ data: { serviceDuplicate: { id: v.service } } });
      }
      if (op === 'cellDomain') {
        const x = s.services.get(v.id);
        if (!x) return send({ errors: [{ message: 'Service not found' }] });
        x.url = `cell-${x.n}.example.invalid`;
        return send({ data: { serviceDomainCreate: { domain: x.url } } });
      }
      if (op === 'cellHealth') {
        const x = s.services.get(v.id);
        return send({ data: { deployments: { edges: x?.url ? [{ node: { status: x.status, staticUrl: x.url } }] : [] } } });
      }
      if (op === 'cellStop') { if (v.id === 'svc-template') s.templateGone = true; if (!s.keep) s.services.delete(v.id); return send({ data: { serviceDelete: true } }); }
      if (op === 'cellList') {
        for (const p of s.pending) if (p.after-- <= 0) s.services.set(p.id, { status: s.slow ? 'DEPLOYING' : 'SUCCESS', url: null, n: p.n });
        s.pending = s.pending.filter(p => !s.services.has(p.id));
        return send({ data: { project: { services: { edges: ['svc-template', ...s.services.keys()].map(id => ({ node: { id } })) } } } });
      }
      send({ errors: [{ message: `unknown operation ${op}` }] }, 400);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  s.url = `http://127.0.0.1:${server.address().port}/graphql/v2`;
  s.close = () => new Promise(r => server.close(r));
  s.ops = op => s.calls.filter(c => c.op === op).length;
  return s;
}

export const TOKEN = 'made-up-railway-token-0001';
export const RAILWAY = { project: 'proj-1', environment: 'env-1', service: 'svc-template', token: { vault: 'Builds', item: 'Railway', field: 'token' } };

// A database with a clock the test moves, and a burst opened the way the engine opens one: one remote run that ended done.
// `file`: a database on disk, for a test that hands it to another process.
export function world(extra = {}, file = ':memory:') {
  let clock = Date.parse('2026-12-22T12:00:00Z');
  const db = open(file, { now: () => clock });
  const burst = burstOf({ after: 1, railway: RAILWAY, ...extra }, clock);
  burstTick(db, burst);
  clock += 1000;
  db.upsertTicket({ id: 'W0', source: 'test', job: 'review', repo: 'priv' });
  db.startRun({ id: 'W0#1', ticket: 'W0', job: 'review', lane: 'x', owner: 'me' });
  db.kv(`${FAR}W0#1`, 1);
  db.moveRun('W0#1', ['running'], 'done');
  clock += 1000;
  burstTick(db, burst);
  if (!openBurst(db)) throw new Error('the burst did not open');
  return { db, burst, tick: ms => { clock += ms; }, now: () => clock };
}
