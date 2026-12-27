// The picture of a live page for the live check (src/live-follow.mjs). A page that needs the owner's sign-in is pictured in a new tab of
// the signed-in Chrome (src/signed-in-browser.mjs) over its debugging address, at the pair's address and window size, and the tab is
// closed after. The tab only reads the page: it opens an address, waits, and takes a picture. Any other page keeps the plain headless
// picture. A picture that shows a sign-in page is never compared: it is `not-compared` with the reason SIGN_IN_SHOWN.
export const SIGN_IN_SHOWN = 'sign-in page shown';

const SIGN_IN = /\b(?:sign[- ]?in|log[- ]?in)\b|accounts\.google\.com|\/(?:signin|login|sign-in|log-in)(?:[/?#]|$)/i;
export const isSignIn = (...seen) => seen.some(s => SIGN_IN.test(String(s ?? '')));

// One picture in a new tab of the browser at `cdpUrl`: { bytes, title, url }. The tab is closed in every case.
export async function tabShot(cdpUrl, address, size, { WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, ms = 60_000, settleMs = 1500 } = {}) {
  const m = /^(\d+)x(\d+)$/.exec(String(size ?? ''));
  if (!m) throw new Error('the window size is not given as width x height');
  const ws0 = (await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(5000) })).json())?.webSocketDebuggerUrl;
  if (!ws0) throw new Error('the browser gave no debugging address');
  const ws = new WebSocketImpl(ws0), end = Date.now() + ms;
  const waits = new Map();
  let n = 0, target = null;
  ws.onmessage = ev => { let r; try { r = JSON.parse(String(ev.data)); } catch { return; } if (r?.id && waits.has(r.id)) { waits.get(r.id)(r); waits.delete(r.id); } };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const id = ++n, t = setTimeout(() => { waits.delete(id); no(new Error(`${method} timed out`)); }, Math.max(1, end - Date.now()));
    waits.set(id, r => { clearTimeout(t); r.error ? no(new Error(r.error.message || `${method} refused`)) : ok(r.result ?? {}); });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  try {
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no debugging connection')); });
    target = (await send('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await send('Target.attachToTarget', { targetId: target, flatten: true });
    const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.value;
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: Number(m[1]), height: Number(m[2]), deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Page.navigate', { url: address }, sessionId);
    for (;;) {
      if (await run('document.readyState').catch(() => null) === 'complete' && (await run('location.href').catch(() => 'about:blank')) !== 'about:blank') break;
      if (Date.now() > end) throw new Error('the page did not finish loading');
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => setTimeout(r, settleMs));
    const [title, url] = [await run('document.title'), await run('location.href')];
    const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    return { bytes: Buffer.from(shot.data, 'base64'), title: title ?? '', url: url ?? '' };
  } finally {
    if (target) await send('Target.closeTarget', { targetId: target }).catch(() => {});
    try { ws.close(); } catch { /* closed */ }
  }
}

// The `shoot` of followLive: (change, pair) -> { bytes, ref } or { error }.
// plain(address, size): the headless picture. landing(address): the title of the page the plain load lands on, or null.
// browser(): the signed-in browser setting. check: checkBrowser. tab: tabShot.
export function liveShooter({ plain, landing = async () => null, browser, check, tab = tabShot }) {
  return async (c, p) => {
    const address = /^https?:\/\//.test(String(c?.page ?? '')) ? c.page : null;
    if (!address) return plain(null, p?.size);
    let needs = c?.signIn === true || p?.signIn === true;
    if (!needs) needs = isSignIn(await Promise.resolve(landing(address)).catch(() => null));
    if (!needs) return plain(address, p.size);
    const b = await check(browser());
    if (!b.ok) return { error: b.reason, reason: b.reason };
    let got;
    try { got = await tab(b.cdpUrl, address, p.size); }
    catch (e) { return { error: `the signed-in browser could not picture the page: ${String(e?.message ?? e).slice(0, 160)}` }; }
    if (isSignIn(got.title, got.url)) return { error: SIGN_IN_SHOWN, reason: SIGN_IN_SHOWN };
    return { bytes: got.bytes, ref: null };
  };
}
