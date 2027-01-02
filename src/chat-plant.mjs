// The planted press, every 15 minutes (bin/of.mjs, the `chatPlant` job). A headless browser opens the app on a planted object, presses
// "Chat about this ..." (question or proof), types text and checks that Send turns on. It never sends. By turns it runs on a planted open
// question and on a planted open proof. Of each four presses of one kind: one holds the earlier messages back 5 seconds, and a different one
// comes from the closed planted object to the open one with no reload. A question press runs on the Needs page and in the graph by turns.
// The planted objects are not tickets or proofs: no list reads them, and the chat routes answer for them without a model (src/chat-planted.mjs).
// A press that fails keeps a picture of the page. This file holds the turns and the records; the browser work is `drive`, which is handed in
// so a test never starts one.
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { pressStart, pressEnd } from './chat-presses.mjs';
import { plantedOf } from './chat-planted.mjs';
import { servedPage, pageReleases, pressedPage } from './page-source.mjs';
import { pressSelectors, PLANTED_FLAG, APP_PLANT_FLAG, VERSION_ATTR } from './chat-markers.mjs';

export const HOLD_MS = 5000;
// How long the press waits for the app to draw a planted object: the app draws it only after its ticket read, which takes 40 seconds on a busy engine.
export const DRAW_MS = 90_000;

// The app the browser opens: chatPlant.url when set, else the engine's own page server (the same address the planted page press uses).
// Without the default the hourly job was never queued, since no engine config named a url.
export const plantUrl = cfg => cfg.chatPlant?.url || `http://127.0.0.1:${cfg.port}`;
// The job runs every hour with no config key; only `chatPlant: false` turns it off.
export const plantHours = cfg => (cfg?.chatPlant === false ? 0 : 0.25);
const COUNT = 'chat-plant:runs';

// Run number n of one kind -> where it runs and which way it goes: places alternate, one run in four holds the messages back, and a
// different one in four comes from the closed object to the open one.
export const turnOf = n => ({ place: (n + Math.floor(n / 4)) % 2 ? 'graph' : 'needs', held: n % 4 === 3, fromClosed: n % 4 === 1 });
const KINDS = ['question', 'proof'];

// drive({ kind, place, held, fromClosed, holdMs, closed, open, start, end }): the browser. It calls start(version) at the press and
// end('ready'|'closed'|'failed', reason, picture) when the field takes text and Send is on, the closed note shows, or it fails. A press the
// driver leaves with no end, or a driver that throws, is ended as failed. Returns the press record.
export async function plantedPress(db, drive, now = () => db.now(), pick = null) {
  const n = Number(db.kv(COUNT) ?? 0);
  db.kv(COUNT, String(n + 1));
  const kind = KINDS[n % 2], { place, held, fromClosed } = turnOf(Math.floor(n / 2));
  const where = kind === 'proof' ? 'outcome' : place;
  const { open, closed } = plantedOf(kind);
  // The page this press opens (src/page-source.mjs pressedPage): a pick that fails leaves the served page as it is.
  const chosen = pick ? await Promise.resolve(pick()).catch(() => null) : null;
  const page = chosen ? { ...chosen.page, behind: chosen.behind } : null;
  let id = null, ended = false;
  const start = version => { if (id) return; id = pressStart(db, { kind, id: open, place: where, held, ...(page ? { page } : {}), ...(version ? { version } : {}) }, now()).id; };
  const end = (outcome, reason, picture) => { if (id && !ended) { ended = true; pressEnd(db, id, { outcome, reason, picture }, now()); } };
  try { await drive({ kind, place: where, held, fromClosed, holdMs: HOLD_MS, closed, open, start, end, ...(chosen?.dir ? { pageDir: chosen.dir } : {}) }); }
  catch (e) { if (!id) start(); const error = String(e?.message ?? e).split('\n')[0]; end('failed', error); return { id, kind, place: where, held, fromClosed, error }; }
  if (!id) start();
  end('failed');
  return { id, kind, place: where, held, fromClosed };
}

// The page pick of the job: the served page, or the newest release that holds main of the app repository (`chatPlant.pageRepo`, owner/name;
// unset, nothing is set aside and the served page is pressed). Whether a commit holds main is asked of GitHub: the commit is ahead of main or is main.
export const holdsMainOf = (repo, run = execFile) => commit => new Promise(ok => run('gh', ['api', `repos/${repo}/compare/main...${commit}`, '--jq', '.status'], { timeout: 30_000 }, (e, out) => ok(!e && ['ahead', 'identical'].includes(String(out).trim()))));
export const pagePick = (cfg, { holdsMain = holdsMainOf(cfg?.chatPlant?.pageRepo) } = {}) => async () => (cfg?.chatPlant?.pageRepo ? pressedPage({ served: await servedPage(cfg.web), releases: await pageReleases(cfg.web), holdsMain }) : null);

// A release is opened from a small server of its folder; what is not a file of it (the engine's routes) is sent on to the engine's address.
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
export function serveRelease(dir, engine) {
  return new Promise(ok => {
    const server = createServer(async (req, res) => {
      const path = decodeURIComponent((req.url || '/').split('?')[0]), file = join(dir, path === '/' ? 'index.html' : path);
      if (!file.startsWith(dir) || !existsSync(file) || path.startsWith('/api/')) {
        try { const r = await fetch(engine + req.url, { method: req.method, headers: { accept: req.headers.accept ?? '*/*' } }); res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'text/plain' }); return res.end(Buffer.from(await r.arrayBuffer())); } catch { res.writeHead(502); return res.end(); }
      }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }); res.end(readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }));
  });
}

// The address the press opens: the place, with the planted flag that makes the app's lists hold the planted objects (no other page sets it).
export const plantedAddress = (url, place) => `${url}${String(url).includes('?') ? '&' : '?'}${APP_PLANT_FLAG}=1&${PLANTED_FLAG}=1#/${place === 'graph' ? 'graph' : place === 'outcome' ? 'outcome' : 'needs'}`;

// The browser, through puppeteer-core when it is installed beside the engine; the engine has no dependency of its own. Without it the
// press is recorded as failed, so the count stays 0 and `--why` says so. The selectors are the app's: set under `chatPlant.selectors`.
const PUPPETEER = 'puppeteer-core';
export function browserDrive({ url, chrome = chromePath(), selectors = {}, load = () => import(PUPPETEER), pictures = null, serve = serveRelease } = {}) {
  const s = { ...pressSelectors(), ...selectors };
  return async ctx => {
    if (!url) throw new Error('chatPlant.url is not set');
    if (!chrome) throw new Error('no Chrome found: install Chrome or Chromium, or set chatPlant.chrome or CHROME');
    const { default: puppeteer } = await load().catch(e => { throw new Error(`puppeteer-core is not installed beside the engine (${String(e?.message ?? e).split('\n')[0]})`); });
    // The release the press was given: its folder is served for the run, the engine still answers the routes.
    const release = ctx.pageDir ? await serve(ctx.pageDir, url) : null;
    const base = release?.url ?? url;
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
    let page = null;
    // A failed press keeps a picture of the page, named by the time and the object; no folder, or a page that cannot be drawn: no picture.
    const keep = async () => {
      if (!pictures || !page) return undefined;
      try { mkdirSync(pictures, { recursive: true }); const file = join(pictures, `${Date.now()}-${ctx.kind}.png`); await page.screenshot({ path: file }); return file; } catch { return undefined; }
    };
    try {
      page = await browser.newPage();
      if (ctx.held) {
        await page.setRequestInterception(true);
        page.on('request', r => { if (/\/api\/(questions\/[^/]+\/chat|chats\/[^/]+\/[^/]+)/.test(r.url()) && r.method() === 'GET') setTimeout(() => r.continue().catch(() => {}), ctx.holdMs); else r.continue().catch(() => {}); });
      }
      // The app keeps a live stream open, so the network never goes quiet: the page is loaded when its document is, and the wait for the object follows.
      await page.goto(plantedAddress(base, ctx.place), { waitUntil: 'domcontentloaded', timeout: DRAW_MS });
      // The Needs page draws one question at a time, so a question is opened by its address. The click comes after the app has drawn it:
      // a click at once found nothing ("No element found for selector") and every press failed.
      const show = async id => {
        const sel = s.object(ctx.kind, id);
        if (ctx.place === 'needs' && ctx.kind === 'question') await page.evaluate(h => { location.hash = h; }, `#/needs/${id}`);
        await page.waitForSelector(sel, { timeout: DRAW_MS }).catch(() => { throw new Error(`the app drew no ${sel} within ${DRAW_MS / 1000} seconds`); });
        await page.click(sel);
      };
      if (ctx.fromClosed) await show(ctx.closed); // a closed object first, then the open one with no reload
      await show(ctx.open);
      const version = await page.$eval(s.version, el => el.getAttribute(VERSION_ATTR)).catch(() => undefined);
      ctx.start(version);
      await page.click(s.chat);
      const hit = await Promise.race([page.waitForSelector(s.field, { timeout: 10_000 }).then(() => 'field'), page.waitForSelector(s.note, { timeout: 10_000 }).then(() => 'note')]).catch(() => 'none');
      if (hit === 'note') return ctx.end('closed');
      if (hit !== 'field') return ctx.end('failed', 'no field within 10 seconds', await keep());
      await page.type(s.field, 'planted press');
      const on = await page.$eval(s.send, el => !el.disabled).catch(() => false);
      if (on) ctx.end('ready'); // Send is never pressed
      else ctx.end('failed', 'Send stayed off after the text was typed', await keep());
    } catch (e) {
      const picture = await keep();
      const error = String(e?.message ?? e).split('\n')[0];
      ctx.start(); ctx.end('failed', error, picture);
    } finally { await browser.close(); release?.close?.(); }
  };
}
