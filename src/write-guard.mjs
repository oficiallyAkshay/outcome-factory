// The write guard: holds every request of every target of the worker's browser at the browser's own network layer and lets only the
// ones src/write-block.mjs allows leave. It works on the keeper's own DevTools connection, so no run, relay or page can turn it off.
// Every target (a tab, a pop-up, a frame, a dedicated worker, a service worker) is attached with `waitForDebuggerOnStart`, gets
// `Fetch.enable` on every URL, and only then runs. A target whose guard cannot be set up is closed, never left open.
import { createHash } from 'node:crypto';
import { decide, socketGuardScript, socketPatterns, injectHtml, cspAllow, refusalText } from './write-block.mjs';
import { sleep } from './time.mjs';

// Every request is held at the request stage.
// A document's response is held as well: the web socket script is put into it before it is made (see src/write-block.mjs).
const PAUSE_ALL = [{ urlPattern: '*' }, { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }];
// A target that closed while the guard was being set on it (a run's end or a sweep closes tabs while a pop-up starts) is gone, not unguarded.
const goneTarget = e => /Session with given id not found|No session with given id|No target with given id|Target closed|Session closed|Inspected target navigated or closed/i.test(String(e?.message ?? e));
const b64 = text => Buffer.from(text).toString('base64');

// `link`: the keeper's connection (src/cdp-link.mjs). `policyFor(runId)`: the rules of that run (a tab with no run gets `policyFor(null)`).
// `runOf(targetId)`: the run that owns a tab. `onRefuse({ runId, text, decision })` and `onSent({ runId, change })` are told as they happen;
// `onMade({ runId, app, body })` when the request that makes a run's own item was answered; `onFault(text)` when the guard itself cannot hold (the keeper ends the browser).
export async function startGuard(link, { policyFor, runOf = () => null, onRefuse = () => {}, onSent = () => {}, onMade = () => {}, onFault = () => {} } = {}) {
  const owner = new Map(); // sessionId -> { targetId, runId }
  const ready = new Map(); // targetId -> { sid, done }: the guard's session of a tab and the promise that its setup is complete
  const settle = async (sid, params) => { try { await link.send('Runtime.runIfWaitingForDebugger', {}, sid); } catch {} void params; };

  async function setup(sid, info, parentSid, waiting) {
    const parent = parentSid ? owner.get(parentSid) : null;
    const targetId = parent?.targetId ?? info?.targetId;
    owner.set(sid, { targetId, runId: parent?.runId ?? runOf(targetId) ?? runOf(info?.targetId) ?? null, type: info?.type });
    let finish; if (!parent && info?.type === 'page') ready.set(targetId, { sid, done: new Promise(ok => { finish = ok; }) });
    try {
      // Fetch.enable answers while the target waits; Network commands answer only once it runs, so they are sent without waiting, in
      // order, ahead of the order to run. The first request of the target is held by Fetch.enable already.
      // A dedicated worker has no Fetch domain in some Chrome versions: its requests are held by the page that owns it, and the guard's
      // script goes into the worker itself (below) before its first line runs. Any other target without Fetch is a fault.
      let fetchOn = true;
      try { await link.send('Fetch.enable', { patterns: PAUSE_ALL }, sid); } catch (e) { if (info?.type !== 'worker' || !/wasn't found/.test(String(e?.message ?? e))) throw e; fetchOn = false; }
      // Commands past Fetch.enable answer only once the target runs, so they are sent in order ahead of the order to run.
      const rest = [link.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid).catch(() => {})];
      // The script also goes in with the document itself, so a page whose response was not held (a pop-up or a first page that started
      // before the guard) still gets it before any of its own scripts. A target that has no Page domain (a worker) answers with an error.
      if (!/worker/.test(String(info?.type))) rest.push(link.send('Page.addScriptToEvaluateOnNewDocument', { source: socketGuardScript(policyFor(owner.get(sid)?.runId ?? null)), runImmediately: true }, sid).catch(() => {}));
      // A second wall for web sockets, in the browser's own network layer, for any Chrome where the page script is not in time.
      rest.push(link.send('Network.enable', {}, sid).catch(() => {}), link.send('Network.setBlockedURLs', { urlPatterns: socketPatterns(policyFor(owner.get(sid)?.runId ?? null)) }, sid).catch(() => {}));
      // A worker that waits for the debugger runs the script first, before its own: it holds its web sockets to the same rules.
      if (info?.type === 'worker' && waiting !== false) await link.send('Runtime.evaluate', { expression: socketGuardScript(policyFor(owner.get(sid)?.runId ?? null)), silent: true }, sid).catch(e => { if (!fetchOn) throw e; });
      const resumed = waiting !== false ? settle(sid) : null;
      await resumed;
      await Promise.all(rest);
    } catch (e) {
      if (goneTarget(e)) return;
      onFault(`the guard could not be set on ${info?.type ?? 'a target'}: ${String(e?.message ?? e)}`);
      try { await link.send('Target.closeTarget', { targetId: info?.targetId }); } catch {}
    } finally { finish?.(); }
  }

  link.on('Target.attachedToTarget', (p, parentSid) => {
    if (!p?.sessionId) return;
    if (p.targetInfo?.type === 'browser') return;
    setup(p.sessionId, p.targetInfo, parentSid, p.waitingForDebugger);
  });
  link.on('Target.detachedFromTarget', p => { owner.delete(p?.sessionId); });

  // A document or worker response: the script goes in at the top. Anything that cannot be changed goes on as it is.
  async function answerResponse(p, sid, o) {
    const policy = policyFor(o?.runId ?? null);
    const headers = p.responseHeaders ?? [];
    const header = n => headers.find(h => h.name.toLowerCase() === n)?.value ?? '';
    const type = String(p.resourceType);
    const isHtml = type === 'Document' && /html/i.test(header('content-type')) && p.responseStatusCode >= 200 && p.responseStatusCode < 300 && p.responseStatusCode !== 204;
    const isJs = false; // a worker's script is fetched before its target exists: a web socket opened by a worker is not stopped (said in the docs)
    try {
      if (!isHtml && !isJs) return await link.send('Fetch.continueResponse', { requestId: p.requestId }, sid);
      const { body, base64Encoded } = await link.send('Fetch.getResponseBody', { requestId: p.requestId }, sid);
      const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      const source = socketGuardScript(policy);
      const hash = `sha256-${createHash('sha256').update(source).digest('base64')}`;
      const out = isHtml ? injectHtml(text, source) : `${source};\n${text}`;
      const kept = headers.filter(h => !/^(?:content-length|content-encoding|transfer-encoding)$/i.test(h.name)).map(h => (/^content-security-policy$/i.test(h.name) && isHtml ? { ...h, value: cspAllow(h.value, hash) } : h));
      await link.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: p.responseStatusCode, responseHeaders: kept, body: Buffer.from(out).toString('base64') }, sid);
    } catch (e) {
      // A page that moved on before its response was rewritten cancels that response: it is gone and is never shown, so it is no fault.
      if (/Invalid InterceptionId/i.test(String(e?.message ?? e)) || goneTarget(e)) return;
      // A page that cannot carry the guard is not shown: its response is failed, never passed on without it.
      onFault(`the guard could not be put into a ${type}: ${String(e?.message ?? e)}`);
      try { await link.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sid); } catch {}
    }
  }

  // The answer of a request that makes a run's own item: its network id is kept, and the body is read once the answer is complete.
  const making = new Map(); // networkId -> { runId, app, sid }
  link.on('Network.loadingFinished', async (p, sid) => {
    const m = making.get(p?.requestId);
    if (!m) return;
    making.delete(p.requestId);
    try {
      const { body, base64Encoded } = await link.send('Network.getResponseBody', { requestId: p.requestId }, sid);
      onMade({ runId: m.runId, app: m.app, body: base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body });
    } catch {}
  });

  link.on('Fetch.requestPaused', async (p, sid) => {
    const o = owner.get(sid) ?? { runId: null };
    if (p.responseStatusCode != null || p.responseErrorReason) return answerResponse(p, sid, owner.get(sid));
    // The owner of a tab may be learned after its first request: look again.
    if (!o.runId && o.targetId) o.runId = runOf(o.targetId);
    const policy = policyFor(o.runId);
    const d = decide({ method: p.request?.method, url: p.request?.url }, policy);
    try {
      if (d.pretend) {
        // A change the settings pretend never leaves: it gets the answer the settings give.
        const body = typeof d.pretend.body === 'string' ? d.pretend.body : JSON.stringify(d.pretend.body);
        await link.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: d.pretend.status, responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'access-control-allow-origin', value: p.request?.headers?.Origin ?? '*' }, { name: 'access-control-allow-credentials', value: 'true' }], body: b64(body) }, sid);
      } else if (d.allow) {
        if (d.own === 'make' && p.networkId) making.set(p.networkId, { runId: o.runId, app: d.app, sid });
        if (d.change != null) onSent({ runId: o.runId, change: d.change, decision: d });
        if (d.own === 'make') onSent({ runId: o.runId, own: 'make', app: d.app, decision: d });
        await link.send('Fetch.continueRequest', { requestId: p.requestId }, sid);
      } else {
        const text = refusalText(d);
        onRefuse({ runId: o.runId, text, decision: d });
        await link.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 403, responseHeaders: [{ name: 'content-type', value: 'text/plain' }, { name: 'access-control-allow-origin', value: '*' }], body: b64(text) }, sid);
      }
    } catch (e) {
      // A request that cannot be answered is failed, never continued.
      try { await link.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sid); } catch {}
    }
  });

  // Every target there is now, and every one that starts later, comes to the guard before it runs.
  await link.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  // Pages the browser opened before the guard (the engine's own look) are attached by order.
  const { targetInfos = [] } = await link.send('Target.getTargets').catch(() => ({}));
  for (const t of targetInfos) {
    if (t.type !== 'page' || t.attached) continue;
    try { await link.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }); } catch {}
  }
  // Opens a tab the guard holds before its first page exists: the tab starts blank, the guard is set on it, and only then does it go to `url`.
  // A tab created with its address already in it can run its first scripts before the guard's script is in, in some Chrome versions.
  // `beforeGo(targetId)` runs when the tab is guarded and before it goes to the address (a run claims its tab there).
  async function open(url, beforeGo = () => {}) {
    const { targetId } = await link.send('Target.createTarget', { url: 'about:blank' });
    let held = null;
    for (let i = 0; i < 400 && !(held = ready.get(targetId)); i++) await sleep(25);
    if (!held) { try { await link.send('Target.closeTarget', { targetId }); } catch {} throw new Error('the guard did not take the new tab'); }
    await held.done;
    await beforeGo(targetId);
    if (url !== 'about:blank') await link.send('Page.navigate', { url }, held.sid);
    return { targetId };
  }
  return { sessions: () => owner.size, open };
}
