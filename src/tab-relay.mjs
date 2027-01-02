// The relay: a small DevTools server on 127.0.0.1 for the runs of one worker browser. Each run has a key of its own in the path
// (`/<key>/json/version`, `/<key>/devtools/browser`). Through it a run sees and controls its own tabs (the tabs it opens and the
// pop-ups they open), opens more, and sees no other tab. It refuses the commands that act on the whole browser (src/tab-owners.mjs).
// It is a guard against mistakes, not a wall: a program on this machine that finds the browser's raw port can use it.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { refusal } from './tab-owners.mjs';

// --- A WebSocket server in the few lines the relay needs (Node ships a client only) ----------------------------------------
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(op, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const n = body.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
  return Buffer.concat([head, body]);
}
export function acceptSocket(req, socket, { onMessage, onClose }) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
  let buf = Buffer.alloc(0), parts = [], closed = false;
  const end = () => { if (closed) return; closed = true; try { socket.destroy(); } catch {} onClose?.(); };
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15, fin = !!(buf[0] & 128), masked = !!(buf[1] & 128);
      let n = buf[1] & 127, at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      const need = at + (masked ? 4 : 0) + n;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const data = Buffer.from(buf.subarray(at + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(need);
      if (op === 8) { try { socket.write(frame(8, data)); } catch {} return end(); }
      if (op === 9) { socket.write(frame(10, data)); continue; }
      if (op === 10) continue;
      parts.push(data);
      if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; onMessage(text); }
    }
  });
  socket.on('close', end); socket.on('error', end);
  return { send: text => { if (!closed) socket.write(frame(1, text)); }, close: end };
}

// --- The filter of one run's connection -----------------------------------------------------------------------------------
const WINDOW = { width: 1440, height: 900 };
export const DESKTOP = WINDOW;

// `up` is the browser side of one client: { send(text), close() }; the filter calls `toClient(text)` and `toBrowser(text)`.
// `fixed` is set on a page-level connection (the one tab it names).
export function runFilter({ registry, runId, toClient, toBrowser, fixed = null, claimed = () => {} }) {
  const sessions = new Map(); // sessionId -> targetId
  const contexts = new Set();
  const pending = new Map();  // id -> what to do with the answer
  const held = new Map();     // targetId -> an attach event that came before the answer to this run's order that made the tab
  let creating = 0;
  const reply = (id, sessionId, error, result) => toClient(JSON.stringify({ id, ...(sessionId && { sessionId }), ...(error ? { error: { code: -32000, message: error } } : { result: result ?? {} }) }));
  const mine = t => !!t && registry.mine(t, runId);
  const NOTAB = 'no such tab';

  function fromClient(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    const { id, method, params = {}, sessionId } = m;
    // Playwright sends this at connect. It is answered as done and sent nowhere, so the browser's downloads never change.
    if (method === 'Browser.setDownloadBehavior') return reply(id, sessionId);
    const why = refusal(method);
    if (why) return reply(id, sessionId, `refused: ${why}`);
    if (fixed) return toBrowser(text);
    if (sessionId && !sessions.has(sessionId)) return reply(id, sessionId, `${NOTAB}: no such session`);
    if (params.targetId && !mine(params.targetId)) return reply(id, sessionId, NOTAB);
    if (!sessionId) {
      if (method === 'Target.getTargetInfo' && !params.targetId) return reply(id, sessionId, null, { targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } }); // the browser itself, which holds no page
      if (method === 'Target.disposeBrowserContext' && !contexts.has(params.browserContextId)) return reply(id, sessionId, 'refused: not a context of this run');
      if (method === 'Target.getBrowserContexts') return reply(id, sessionId, null, { browserContextIds: [...contexts] });
      if (method === 'Target.createTarget') { // a normal desktop page, in a context this run made or the default one
        if (params.browserContextId && !contexts.has(params.browserContextId)) return reply(id, sessionId, 'refused: not a context of this run');
        pending.set(id, 'create'); creating++;
        return toBrowser(JSON.stringify({ ...m, params }));
      }
      if (method === 'Target.createBrowserContext') { pending.set(id, 'context'); return toBrowser(text); }
      if (method === 'Target.setAutoAttach' || method === 'Target.setDiscoverTargets') {
        pending.set(id, 'plain');
        return toBrowser(JSON.stringify({ ...m, params: { ...params, waitForDebuggerOnStart: false } }));
      }
      if (method === 'Target.getTargets') { pending.set(id, 'targets'); return toBrowser(text); }
      if (method === 'Target.attachToTarget') { pending.set(id, { attach: params.targetId }); return toBrowser(text); }
    } else if (method === 'Target.setAutoAttach') {
      return toBrowser(JSON.stringify({ ...m, params: { ...params, waitForDebuggerOnStart: false } }));
    }
    toBrowser(text);
  }

  // One message from the browser; null forwards nothing.
  function fromBrowser(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (fixed) return toClient(text);
    if (m.id != null && !m.method) {
      if (m.id < 0) return; // the answer to an order of the relay's own (a detach), never the run's
      const kind = pending.get(m.id); pending.delete(m.id);
      if (kind === 'create') {
        creating--;
        const r0 = m.result ?? {};
        if (r0.targetId) { registry.claim(r0.targetId, runId); claimed(r0.targetId); }
        const mineHeld = r0.targetId ? held.get(r0.targetId) : null;
        // the attach event of the new tab first, as the browser sends it, then the answer; any other held event is a tab of another run
        for (const [t, h] of [...held]) { held.delete(t); if (h === mineHeld) { sessions.set(h.sessionId, t); toClient(h.text); } else if (!creating) toBrowser(JSON.stringify({ id: -1 - Math.floor(Math.random() * 1e9), method: 'Target.detachFromTarget', params: { sessionId: h.sessionId } })); }
        return toClient(text);
      }
      if (m.error || !kind) return toClient(text);
      const r = m.result ?? {};
      if (kind === 'context' && r.browserContextId) contexts.add(r.browserContextId);
      else if (kind.attach && r.sessionId) sessions.set(r.sessionId, kind.attach);
      else if (kind === 'targets') return toClient(JSON.stringify({ ...m, result: { ...r, targetInfos: (r.targetInfos ?? []).filter(i => { registry.learn(i); return mine(i.targetId); }) } }));
      return toClient(text);
    }
    const p = m.params ?? {};
    if (m.sessionId) return sessions.has(m.sessionId) ? toClient(text) : undefined;
    switch (m.method) {
      case 'Target.targetCreated': case 'Target.targetInfoChanged':
        registry.learn(p.targetInfo);
        return mine(p.targetInfo?.targetId) ? toClient(text) : undefined;
      case 'Target.targetDestroyed': case 'Target.targetCrashed':
        return mine(p.targetId) ? toClient(text) : undefined;
      case 'Target.attachedToTarget': {
        const t = p.targetInfo?.targetId;
        registry.learn(p.targetInfo, m.sessionId ? sessions.get(m.sessionId) : null);
        if (mine(t)) { sessions.set(p.sessionId, t); return toClient(text); }
        // The browser says a new tab is attached before it answers the order that made it: while this run's order is in flight, wait for the answer.
        if (creating > 0 && t && !registry.ownerOf(t)) { held.set(t, { sessionId: p.sessionId, text }); return; }
        toBrowser(JSON.stringify({ id: -1 - Math.floor(Math.random() * 1e9), method: 'Target.detachFromTarget', params: { sessionId: p.sessionId } }));
        return;
      }
      case 'Target.detachedFromTarget': {
        const had = sessions.delete(p.sessionId);
        return had ? toClient(text) : undefined;
      }
      default: return; // browser-wide events are not for a run
    }
  }
  return {
    fromClient, fromBrowser,
    reach: () => ({ runId, targets: [...sessions.values()].filter(Boolean) }),
    sessions,
  };
}

// --- The server ---------------------------------------------------------------------------------------------------------
// `keys`: Map key -> runId. `browser`: { ws: browser websocket url, http: 'http://127.0.0.1:<port>' } for the real browser.
export function startRelay({ registry, keys, browser, listTargets, createTab, closeTab, WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, port = 0, onClaim = () => {} }) {
  const clients = new Set();
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const [, key, ...rest] = u.pathname.split('/');
    const runId = keys.get(key);
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (!runId || !registry.running(runId)) return send(404, { error: 'no such run' });
    const path = `/${rest.join('/')}`.replace(/\/$/, '');
    const host = req.headers.host ?? `127.0.0.1:${server.address().port}`;
    const entry = t => ({ ...t, webSocketDebuggerUrl: `ws://${host}/${key}/devtools/page/${t.id}`, devtoolsFrontendUrl: undefined });
    try {
      if (path === '/json/version') {
        const v = await (await fetchImpl(`${browser.http}/json/version`)).json();
        return send(200, { Browser: v.Browser, 'Protocol-Version': v['Protocol-Version'], 'User-Agent': v['User-Agent'], webSocketDebuggerUrl: `ws://${host}/${key}/devtools/browser` });
      }
      if (path === '/json' || path === '/json/list') {
        const all = await listTargets();
        return send(200, all.filter(t => { registry.learn({ targetId: t.id, openerId: t.openerId }); return registry.mine(t.id, runId); }).map(entry));
      }
      if (path === '/json/new') {
        const t = await createTab(runId, u.search.slice(1) ? decodeURIComponent(u.search.slice(1)) : 'about:blank');
        onClaim(t.id);
        return send(200, entry(t));
      }
      const id = /^\/json\/(?:close|activate)\/(.+)$/.exec(path)?.[1];
      if (id) {
        // Only a plain tab id goes on to the browser: the id is put into the address of a request to it.
        if (!/^[A-Za-z0-9_-]+$/.test(id) || !registry.mine(id, runId)) return send(404, 'no such tab');
        if (path.startsWith('/json/close/')) { await closeTab(id); return send(200, 'Target is closing'); }
        await fetchImpl(`${browser.http}/json/activate/${id}`); return send(200, 'Target activated');
      }
      send(404, { error: 'not found' });
    } catch (e) { send(502, { error: String(e?.message ?? e) }); }
  });
  server.on('upgrade', (req, socket) => {
    const [, key, ...rest] = new URL(req.url, 'http://127.0.0.1').pathname.split('/');
    const runId = keys.get(key), path = `/${rest.join('/')}`;
    const pageId = /^\/devtools\/page\/(.+)$/.exec(path)?.[1];
    if (!runId || !registry.running(runId) || (path !== '/devtools/browser' && !pageId) || (pageId && !registry.mine(pageId, runId))) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const upstream = new WebSocketImpl(pageId ? `${browser.ws.replace(/\/devtools\/browser\/.*$/, '')}/devtools/page/${pageId}` : browser.ws);
    const queue = []; let open = false, down;
    const f = runFilter({ registry, runId, fixed: pageId ?? null, toClient: t => down?.send(t), toBrowser: t => (open ? upstream.send(t) : queue.push(t)), claimed: onClaim });
    down = acceptSocket(req, socket, { onMessage: f.fromClient, onClose: () => { clients.delete(f); try { upstream.close(); } catch {} } });
    if (!down) return;
    clients.add(f);
    upstream.onopen = () => { open = true; for (const t of queue.splice(0)) upstream.send(t); };
    upstream.onmessage = ev => f.fromBrowser(String(ev.data));
    upstream.onclose = upstream.onerror = () => down.close();
  });
  return new Promise((ok, fail) => {
    server.once('error', fail); // a wanted port that another program holds
    server.listen(port, '127.0.0.1', () => ok({
      port: server.address().port,
      reach: () => [...clients].map(f => f.reach()),
      close: () => new Promise(done => { for (const f of clients) f.sessions.clear(); server.closeAllConnections?.(); server.close(done); }),
    }));
  });
}
