// The real page driver of the Sign in with Google (src/google-sign-in.mjs): one tab of the engine's own worker browser, opened over DevTools and
// closed in every case. While it is open, Fetch holds each request to the rule of src/write-block.mjs decideGoogleSignIn: Google's sign-in host
// and the app only; a refused kind of site is never reached. It reads text and presses buttons by their words. It types only for the 1Password
// sign-in (src/password-sign-in.mjs), and only while the page is on a sign-in host the settings name.
import { decideGoogleSignIn } from './write-block.mjs';
import { allowedHost } from './password-sign-in.mjs';
import { sleep } from './time.mjs';

const BUTTON = { google: /sign in with google|continue with google|log in with google|google/i, allow: /^(continue|allow)$/i };

// Page code: the visible fields of a sign-in form, by what a person would call them.
const FIELDS = `const seen = e => !e.disabled && !e.readOnly && e.getAttribute('aria-hidden') !== 'true' && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const inputs = [...document.querySelectorAll('input')].filter(e => ['text', 'email', 'tel', 'number', 'password'].includes(e.type) && seen(e));
  const called = e => [e.getAttribute('autocomplete'), e.name, e.id, e.getAttribute('aria-label'), e.placeholder].join(' ');
  const captcha = inputs.some(e => /captcha/i.test(called(e)));
  const code = inputs.find(e => /one-time-code|otp|totp|mfa|2fa|two.?factor|verification|one.?time|\\bcode\\b/i.test(called(e)));
  const password = inputs.find(e => e !== code && e.type === 'password');
  const user = inputs.find(e => e !== code && e.type !== 'password' && (e.type === 'email' || /user|e-?mail|login|identifier|account/i.test(called(e))));`;
// Page code that types one value. The host is checked in the same step as the typing, so a page that moved gets nothing.
const fillScript = (kind, value, hosts) => `(() => { const allowed = ${allowedHost}; const hosts = ${JSON.stringify(hosts)};
  if (!allowed(location.href, hosts)) return false;
  ${FIELDS}
  const el = { user, password, code }[${JSON.stringify(kind)}];
  if (!el) return false;
  const to = el.form && el.form.getAttribute('action');
  if (to && !allowed(new URL(to, location.href).href, hosts)) return false;
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
  for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
  return true; })()`;
const submitScript = (kind, hosts) => `(() => { const allowed = ${allowedHost};
  if (!allowed(location.href, ${JSON.stringify(hosts)})) return false;
  ${FIELDS}
  const form = { user, password, code }[${JSON.stringify(kind)}]?.form;
  const words = b => (b.innerText || b.value || b.getAttribute('aria-label') || '').trim();
  const pick = root => [...root.querySelectorAll('button, input[type=submit], [role=button]')].filter(b => b.getClientRects().length && !/google|apple|github|microsoft|sso|sign ?up|create|register|forgot|reset|show/i.test(words(b)));
  const go = list => list.find(b => /^(next|continue|sign ?in|log ?in|verify|submit|confirm)$/i.test(words(b)));
  const button = (form && (go(pick(form)) || pick(form).find(b => b.type === 'submit'))) || go(pick(document));
  if (button) button.click(); else if (form) form.requestSubmit(); else return false;
  return true; })()`;

export async function tabDriver(cdpUrl, settings, { WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, ms = 90_000, callMs = 15_000, firstMs = 5_000 } = {}) {
  const ws0 = (await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(5000) })).json())?.webSocketDebuggerUrl;
  if (!ws0) throw new Error('the browser gave no debugging address');
  const ws = new WebSocketImpl(ws0), waits = new Map(), timers = new Set(), end = Date.now() + ms;
  let n = 0, sessionId, target;
  const hosts = (() => { try { return settings.hosts ?? [new URL(settings.address).hostname]; } catch { return []; } })();
  // A page that gives no answer within `limit` ends the sign-in with its reason, never after the whole 90 seconds of the tab.
  const send = (method, params = {}, sid = sessionId, limit = callMs) => new Promise((ok, no) => {
    const id = ++n, t = setTimeout(() => { waits.delete(id); timers.delete(t); no(new Error(`${method} gave no answer for ${Math.round(limit / 1000)} seconds`)); }, Math.max(1, Math.min(limit, end - Date.now())));
    timers.add(t);
    waits.set(id, r => { clearTimeout(t); timers.delete(t); r.error ? no(new Error(r.error.message)) : ok(r.result ?? {}); });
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
  // Typing and pressing are sent once and never again, and their failure says nothing of what was sent.
  const once = async expression => {
    try { return (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value === true; }
    catch { throw new Error('the page gave no answer while the engine signed in'); }
  };
  const driver = {
    fill: (kind, value, to) => once(fillScript(kind, value, to)),
    submit: (kind, to) => once(submitScript(kind, to)),
    cookieNames: async url => ((await send('Network.getCookies', { urls: [url] })).cookies ?? []).map(c => c.name),
    open: async url => { await send('Page.navigate', { url }); await sleep(1500); },
    wait: ms2 => sleep(ms2),
    snapshot: async () => JSON.parse(await run(`(() => { ${FIELDS}
      return JSON.stringify({ url: location.href, text: document.body ? document.body.innerText : '',
      fields: { user: !!user, password: !!password, code: !!code, captcha },
      accounts: [...document.querySelectorAll('[data-identifier], [data-email]')].map(e => ({ label: e.getAttribute('data-identifier') || e.getAttribute('data-email') || e.innerText })),
      permissions: [...document.querySelectorAll('li, [role=listitem]')].map(e => e.innerText).filter(Boolean) }); })()`) ?? '{"url":"","text":""}'),
    press: async (kind, arg) => !!(await run(`(() => {
      const re = ${kind === 'account' ? 'null' : BUTTON[kind].toString()};
      const els = [...document.querySelectorAll(${kind === 'account' ? "'[data-identifier], [data-email]'" : "'button, a, [role=button]'"})];
      const el = els.find(e => ${kind === 'account' ? `(e.getAttribute('data-identifier') || e.getAttribute('data-email') || e.innerText) === ${JSON.stringify(arg ?? '')}` : '(e.innerText || e.getAttribute("aria-label") || "").trim().match(re)'});
      if (!el) return false; el.click(); return true; })()`)),
  };
  return { driver, close: async () => { if (target) await send('Target.closeTarget', { targetId: target }, undefined).catch(() => {}); try { ws.close(); } catch { /* closed */ } for (const t of timers) clearTimeout(t); timers.clear(); waits.clear(); } };
}
