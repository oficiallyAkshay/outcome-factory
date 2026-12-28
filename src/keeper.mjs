// The keeper: one small process for one worker browser. It holds the DevTools connection, the relay and the table of which run owns
// which tab, and it takes the engine's few orders (a run starts or ends, set these cookies, are the tabs owned) on a control port
// that needs the record's token. The engine finds it through the record file. Runs live in job processes that outlast an update restart
// of the engine, so the keeper does too: it carries no job tag. When it ends, the worker's browser is ended with it.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { openLink } from './cdp-link.mjs';
import { Registry, ENGINE } from './tab-owners.mjs';
import { startRelay, DESKTOP } from './tab-relay.mjs';

const psOf = pid => { try { return String(execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })); } catch { return ''; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// opts: { ws, http, record, chromePid, dir, token }. Resolves { control, relay, stop, registry } once both servers listen.
export async function startKeeper({ ws, http, record = null, chromePid = null, dir = null, token = randomBytes(16).toString('hex'), exit = () => {}, WebSocketImpl, fetchImpl = fetch } = {}) {
  const link = await openLink(ws, { WebSocketImpl });
  const registry = new Registry(), keys = new Map(); // key -> runId
  const sized = async targetId => {
    try { const { windowId } = await link.send('Browser.getWindowForTarget', { targetId }); await link.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', ...DESKTOP } }); } catch {}
  };
  link.on('Target.targetCreated', ({ targetInfo: i }) => { if (i?.type === 'page' && registry.learn(i)) sized(i.targetId); });
  link.on('Target.targetDestroyed', ({ targetId }) => registry.forget(targetId));
  await link.follow();
  const pages = async () => (await (await fetchImpl(`${http}/json/list`)).json()).filter(t => t.type === 'page');
  for (const t of await pages()) registry.claim(t.id, ENGINE); // a tab the browser opened itself belongs to the engine's own look
  const relay = await startRelay({
    registry, keys, browser: { ws, http }, WebSocketImpl, fetchImpl,
    listTargets: async () => (await (await fetchImpl(`${http}/json/list`)).json()),
    createTab: async (runId, url) => {
      const { targetId } = await link.send('Target.createTarget', { url, ...DESKTOP });
      registry.claim(targetId, runId);
      return (await pages()).find(t => t.id === targetId) ?? { id: targetId, type: 'page', url, title: '' };
    },
    closeTab: targetId => link.send('Target.closeTarget', { targetId }),
    onClaim: sized,
  });
  const cdpOf = key => `http://127.0.0.1:${relay.port}/${key}`;
  const owned = async () => registry.owned((await pages()).map(t => ({ targetId: t.id })), relay.reach());
  const orders = {
    async register({ runId }) {
      let key = [...keys].find(([, r]) => r === runId)?.[0];
      if (!key) { key = randomBytes(24).toString('hex'); keys.set(key, runId); }
      registry.start(runId);
      return { key, cdp: cdpOf(key) };
    },
    async end({ runId }) { registry.end(runId); for (const [k, r] of keys) if (r === runId) keys.delete(k); return { ok: true }; },
    // The engine alone sets cookies: the cookies come in this order and go to the browser; no relay carries the command.
    async cookies({ cookies }) { await link.send('Storage.setCookies', { cookies }); return { count: cookies.length }; },
    async owned() { return { owned: await owned() }; },
    async tabs({ runId }) { return { tabs: registry.mineOf(runId) }; },
  };
  const control = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'no key' });
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      const name = req.url.slice(1);
      if (name === 'stop') { send(200, { ok: true }); return setImmediate(() => stop()); }
      if (!Object.hasOwn(orders, name)) return send(404, { error: 'no such order' });
      try { send(200, await orders[name](body ? JSON.parse(body) : {})); } catch (e) { send(500, { error: String(e?.message ?? e) }); }
    });
  });
  await new Promise(ok => control.listen(0, '127.0.0.1', ok));
  const controlPort = control.address().port;
  let stopped = false;
  async function stop() {
    if (stopped) return; stopped = true;
    clearInterval(watch);
    // The browser goes with the keeper, but only a process whose command line shows the worker's own folder.
    if (chromePid && dir && alive(chromePid) && psOf(chromePid).includes(`--user-data-dir=${dir}`)) { try { process.kill(chromePid, 'SIGTERM'); } catch {} }
    link.close(); await relay.close(); control.closeAllConnections?.(); control.close(); exit();
  }
  const watch = setInterval(() => { if (chromePid && !alive(chromePid)) stop(); }, 1000); watch.unref?.();
  link.closed.then(() => stop());
  const info = { pid: process.pid, control: controlPort, relay: relay.port, token };
  if (record) {
    let r = {}; try { r = JSON.parse(readFileSync(record, 'utf8')); } catch {}
    writeFileSync(record, JSON.stringify({ ...r, keeper: info })); try { chmodSync(record, 0o600); } catch {}
  }
  return { ...info, registry, stop, owned };
}

// The engine's side: one order to the keeper named in the record. Resolves the answer; rejects when there is no keeper.
export async function keeperOrder(keeper, name, body = {}, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!keeper?.control) throw new Error('no keeper');
  const res = await fetchImpl(`http://127.0.0.1:${keeper.control}/${name}`, { method: 'POST', headers: { authorization: `Bearer ${keeper.token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const out = await res.json();
  if (!res.ok) throw new Error(out?.error ?? `${name} answered ${res.status}`);
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href && process.argv[2]) {
  const opts = JSON.parse(process.argv[2]);
  startKeeper({ ...opts, exit: () => process.exit(0) }).then(k => {
    process.on('SIGTERM', () => k.stop()); process.on('SIGINT', () => k.stop());
  }, () => process.exit(1));
}
