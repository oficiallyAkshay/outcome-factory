// One DevTools connection kept open for as long as the worker's browser runs (Node's own WebSocket, no dependency).
// `cdpCommand` of src/signed-in-browser.mjs sends one command and closes; this one stays, keeps the answers by id, and follows new
// targets with Target.setDiscoverTargets, whose events carry each target's `openerId`. (A browser-level Target.setAutoAttach held open
// by the keeper stalls window.open in the opener's page on the Chrome tried, so the keeper follows by discovery and leaves auto-attach to the runs.)
export function openLink(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 10_000 } = {}) {
  return new Promise((ok, fail) => {
    const ws = new WebSocketImpl(wsUrl);
    const waiting = new Map(), listeners = new Map();
    let next = 0, up = false, onEnd;
    const closed = new Promise(r => { onEnd = r; });
    const timer = setTimeout(() => { fail(new Error('the browser did not answer')); try { ws.close(); } catch {} }, timeoutMs);
    const link = {
      closed,
      on(event, fn) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(fn); },
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const id = ++next;
          waiting.set(id, { res, rej });
          try { ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); } catch (e) { waiting.delete(id); rej(e); }
        });
      },
      follow: () => link.send('Target.setDiscoverTargets', { discover: true }),
      close() { try { ws.close(); } catch {} },
    };
    ws.onopen = () => { up = true; clearTimeout(timer); ok(link); };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id != null && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message || 'refused')) : w.res(m.result ?? {}); return; }
      for (const fn of listeners.get(m.method) ?? []) { try { fn(m.params ?? {}, m.sessionId); } catch {} }
    };
    const end = () => { clearTimeout(timer); for (const w of waiting.values()) w.rej(new Error('connection closed')); waiting.clear(); if (!up) fail(new Error('connection failed')); onEnd(); };
    ws.onclose = end; ws.onerror = () => {};
  });
}
