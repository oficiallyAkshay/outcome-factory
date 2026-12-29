// The real page driver of the Sign in with Google (src/google-sign-in.mjs): one tab of the engine's own worker browser, opened over DevTools and
// closed in every case. While it is open, Fetch holds each request to the rule of src/write-block.mjs decideGoogleSignIn: Google's sign-in host
// and the app only; a refused kind of site is never reached. It reads text and presses buttons by their words; it types nothing.
import { decideGoogleSignIn } from './write-block.mjs';
import { sleep } from './time.mjs';

const BUTTON = { google: /sign in with google|continue with google|log in with google|google/i, allow: /^(continue|allow)$/i };

export async function tabDriver(cdpUrl, settings, { WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, ms = 90_000, callMs = 15_000, firstMs = 5_000 } = {}) {
  const ws0 = (await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(5000) })).json())?.webSocketDebuggerUrl;
  if (!ws0) throw new Error('the browser gave no debugging address');
  const ws = new WebSocketImpl(ws0), waits = new Map(), end = Date.now() + ms;
  let n = 0, sessionId, target;
  const hosts = (() => { try { return settings.hosts ?? [new URL(settings.address).hostname]; } catch { return []; } })();
  // A page that gives no answer within `limit` ends the sign-in with its reason, never after the whole 90 seconds of the tab.
  const send = (method, params = {}, sid = sessionId, limit = callMs) => new Promise((ok, no) => {
    const id = ++n, t = setTimeout(() => { waits.delete(id); no(new Error(`${method} gave no answer for ${Math.round(limit / 1000)} seconds`)); }, Math.max(1, Math.min(limit, end - Date.now())));
    waits.set(id, r => { clearTimeout(t); r.error ? no(new Error(r.error.message)) : ok(r.result ?? {}); });
    ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
  });
  ws.onmessage = ev => {
    let r; try { r = JSON.parse(String(ev.data)); } catch { return; }
    if (r?.id && waits.has(r.id)) { waits.get(r.id)(r); waits.delete(r.id); return; }
    if (r?.method === 'Fetch.requestPaused') {
      const d = decideGoogleSignIn({ method: r.params.request.method, url: r.params.request.url }, { appHosts: hosts });
      send(d.allow ? 'Fetch.continueRequest' : 'Fetch.failRequest', d.allow ? { requestId: r.params.requestId } : { requestId: r.params.requestId, errorReason: 'BlockedByClient' }, r.sessionId).catch(() => {});
    }
  };
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no debugging connection')); });
  target = (await send('Target.createTarget', { url: 'about:blank' }, undefined)).targetId;
  const attach = async () => {
    sessionId = (await send('Target.attachToTarget', { targetId: target, flatten: true }, undefined)).sessionId;
    await send('Page.enable'); await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  };
  await attach();
  // A page that moved to another site is a new process: when it gives no answer on the session it had, the tab is attached again once.
  const run = async expression => {
    try { return (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId, firstMs)).result?.value; }
    catch (e) {
      if (!/gave no answer/.test(e.message)) throw e;
      const old = sessionId; await send('Target.detachFromTarget', { sessionId: old }, undefined).catch(() => {});
      await attach();
      return (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
    }
  };
  const driver = {
    open: async url => { await send('Page.navigate', { url }); await sleep(1500); },
    wait: ms2 => sleep(ms2),
    snapshot: async () => JSON.parse(await run(`JSON.stringify({ url: location.href, text: document.body ? document.body.innerText : '',
      accounts: [...document.querySelectorAll('[data-identifier], [data-email]')].map(e => ({ label: e.getAttribute('data-identifier') || e.getAttribute('data-email') || e.innerText })),
      permissions: [...document.querySelectorAll('li, [role=listitem]')].map(e => e.innerText).filter(Boolean) })`) ?? '{"url":"","text":""}'),
    press: async (kind, arg) => !!(await run(`(() => {
      const re = ${kind === 'account' ? 'null' : BUTTON[kind].toString()};
      const els = [...document.querySelectorAll(${kind === 'account' ? "'[data-identifier], [data-email]'" : "'button, a, [role=button]'"})];
      const el = els.find(e => ${kind === 'account' ? `(e.getAttribute('data-identifier') || e.getAttribute('data-email') || e.innerText) === ${JSON.stringify(arg ?? '')}` : '(e.innerText || e.getAttribute("aria-label") || "").trim().match(re)'});
      if (!el) return false; el.click(); return true; })()`)),
  };
  return { driver, close: async () => { if (target) await send('Target.closeTarget', { targetId: target }, undefined).catch(() => {}); try { ws.close(); } catch { /* closed */ } } };
}
