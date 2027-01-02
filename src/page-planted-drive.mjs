// The browser half of the planted press: a headless Chrome opens the app at one of its three places and clicks Open page on the planted
// card, then waits for the app's end call. Chrome is the factory's own (scripts/chrome.mjs), never the owner's Chrome app. It is driven
// over the DevTools protocol with Node's own WebSocket.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from './time.mjs';
import { launchChrome, chromePort, pageLink } from './cdp-link.mjs';
import { chromePath } from '../scripts/chrome.mjs';

// Where each place is in the app (the app's own addresses), overridable in the config as `pagePress.places`.
// `{stream}` is the planted ticket's own work stream (plantedStream): the app opens a graph or Needs address with no stream in the stream
// of the picked outcome, the last one kept or the first open outcome's, where the planted card is not drawn. With no stream the part is left out.
export const PLACE_PATHS = { needs: '/#/needs{@stream}', graph: '/#/graph{@stream}/~/{ticket}', sheet: '/#/ticket/{ticket}' };
export const placeUrl = (path, { ticket, stream = null }) => String(path).replace('{@stream}', stream ? `/@${stream}` : '').replace('{ticket}', ticket);

export async function driveBrowser({ place, ticket, ended = null }, { appUrl, token, places = PLACE_PATHS, stream = null, timeoutMs = 30_000, endMs = 20_000, chrome = chromePath() } = {}) {
  if (!chrome) throw new Error('no Chrome for Testing on this machine');
  // A Chrome that dies at its first start, or never writes its port on a loaded machine, is started once more on a fresh profile.
  let dir, child, port = 0;
  for (let attempt = 0; attempt < 2 && !port; attempt++) {
    if (child) await stopChrome(child, dir);
    dir = mkdtempSync(join(tmpdir(), 'of-press-chrome-'));
    child = launchChrome(chrome, ['--no-sandbox', '--no-first-run', `--user-data-dir=${dir}`, 'about:blank']);
    port = await chromePort(dir, { tries: 150, stop: () => child.exitCode !== null || !!child.signalCode });
  }
  try {
    if (!port) throw new Error('Chrome did not start');
    const link = await pageLink(port);
    const send = (method, params) => link.send(method, params);
    const url = `${appUrl}${placeUrl(places[place] ?? PLACE_PATHS[place], { ticket, stream })}`;
    const needsHash = '#' + placeUrl(PLACE_PATHS.needs, { ticket, stream }).split('#')[1] + '/' + ticket;
    await send('Page.navigate', { url });
    // The page's token meta is set by the engine, so the app is signed in; click the Open page control inside the planted card.
    // The control counts only once the page has finished loading: a click on a button whose script has not run yet starts no press.
    const script = `(() => { if (document.readyState !== 'complete') return false; const t = ${JSON.stringify(ticket)}; const b = [...document.querySelectorAll('[data-open-page]')].find(x => { for (let e = x; e; e = e.parentElement) if (e.textContent.includes(t) || e.getAttribute('data-ticket') === t) return true; return false; }); if (!b) return false; b.click(); return true; })()`;
    // The graph draws a question only inside its question box, and the Needs page one question at a time: when no control is drawn yet,
    // the press opens the planted ticket's box (its graph node, or its own Needs address) and looks again.
    const opener = `(() => { if (document.readyState !== 'complete') return false; const t = ${JSON.stringify(ticket)}; if (document.querySelector('[data-open-page]')) return false;
      if (${JSON.stringify(place)} === 'needs') { const h = ${JSON.stringify(needsHash)}; if (location.hash !== h) { location.hash = h; return true; } return false; }
      const n = [...document.querySelectorAll('[data-ticket="' + t + '"], [data-node="' + t + '"], [data-id="' + t + '"]')].find(x => !x.matches('[data-open-page]')); if (!n) return false; n.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`;
    let opened = 0;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
      const r = await send('Runtime.evaluate', { expression: script, returnByValue: true });
      if (r.result?.value === true) {
        // The browser stays open until the app has made both calls: closing it at the click would cut the start call off.
        for (const end = Date.now() + endMs; ended && !ended(); await sleep(200)) if (Date.now() > end) { link.close(); throw new Error('the app pressed Open page but the press has no end record'); }
        link.close(); return;
      }
      if (opened < 3 && (await send('Runtime.evaluate', { expression: opener, returnByValue: true })).result?.value === true) opened++;
    }
    throw new Error(`no Open page control on the planted card at ${place}`);
  } finally {
    await stopChrome(child, dir);
    void token;
  }
}

async function stopChrome(child, dir) {
  child.kill('SIGKILL');
  await new Promise(r => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
  // A helper process of Chrome may still write into the profile folder: a folder left behind never fails a press that ended.
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left for the system's temp clean-up */ }
}
