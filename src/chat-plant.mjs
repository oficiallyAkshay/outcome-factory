// The planted press, once an hour (bin/of.mjs, the `chatPlant` job). A headless browser opens the app on a closed planted question,
// moves to an open planted one with no reload, presses "Chat about this question", types text and checks that Send turns on. It never
// sends. By turns it runs on the Needs page and in the graph; one run in four holds the earlier messages back 5 seconds.
// The planted questions are not tickets: no list reads them, and the chat routes answer for them without a model (src/api.mjs).
// This file holds the turns and the records; the browser work is `drive`, which is handed in so a test never starts one.
import { chromePath } from '../scripts/chrome.mjs';
import { pressStart, pressEnd, PLANTED_OPEN, PLANTED_CLOSED } from './chat-presses.mjs';

export const HOLD_MS = 5000;

// The app the browser opens: chatPlant.url when set, else the engine's own page server (the same address the planted page press uses).
// Without the default the hourly job was never queued, since no engine config named a url.
export const plantUrl = cfg => cfg.chatPlant?.url || `http://127.0.0.1:${cfg.port}`;
// The job runs every hour with no config key; only `chatPlant: false` turns it off.
export const plantHours = cfg => (cfg?.chatPlant === false ? 0 : 1);
const COUNT = 'chat-plant:runs';

// Run number n -> where it runs and whether it holds the messages back: places alternate, and the held run alternates between them.
export const turnOf = n => ({ place: (n + Math.floor(n / 4)) % 2 ? 'graph' : 'needs', held: n % 4 === 3 });

// drive({ place, held, holdMs, closed, open, start, end }): the browser. It calls start() at the press and end('ready'|'closed'|'failed')
// when the field takes text and Send is on, the closed note shows, or it fails. A press the driver leaves with no end, or a driver that
// throws, is ended as failed. Returns the press record.
export async function plantedPress(db, drive, now = () => db.now()) {
  const n = Number(db.kv(COUNT) ?? 0);
  db.kv(COUNT, String(n + 1));
  const { place, held } = turnOf(n);
  let id = null, ended = false;
  const start = () => { id = pressStart(db, { ticket: PLANTED_OPEN, place, held }, now()).id; };
  const end = (outcome, reason) => { if (id && !ended) { ended = true; pressEnd(db, id, { outcome, reason }, now()); } };
  try { await drive({ place, held, holdMs: HOLD_MS, closed: PLANTED_CLOSED, open: PLANTED_OPEN, start, end }); }
  catch (e) { if (!id) start(); const error = String(e?.message ?? e).split('\n')[0]; end('failed', error); return { id, place, held, error }; }
  if (!id) start();
  end('failed');
  return { id, place, held };
}

// The browser, through puppeteer-core when it is installed beside the engine; the engine has no dependency of its own. Without it the
// press is recorded as failed, so the count stays 0 and `--why` says so. The selectors are the app's: set under `chatPlant.selectors`.
const PUPPETEER = 'puppeteer-core';
export function browserDrive({ url, chrome = chromePath(), selectors = {}, load = () => import(PUPPETEER) } = {}) {
  const s = { chat: '[data-chat-open]', field: '[data-chat-field]', send: '[data-chat-send]', note: '[data-chat-closed]', question: id => `[data-question="${id}"]`, ...selectors };
  return async ctx => {
    if (!url) throw new Error('chatPlant.url is not set');
    if (!chrome) throw new Error('no Chrome found: install Chrome or Chromium, or set chatPlant.chrome or CHROME');
    const { default: puppeteer } = await load().catch(e => { throw new Error(`puppeteer-core is not installed beside the engine (${String(e?.message ?? e).split('\n')[0]})`); });
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      if (ctx.held) {
        await page.setRequestInterception(true);
        page.on('request', r => { if (/\/api\/questions\/[^/]+\/chat/.test(r.url()) && r.method() === 'GET') setTimeout(() => r.continue().catch(() => {}), ctx.holdMs); else r.continue().catch(() => {}); });
      }
      await page.goto(`${url}#/${ctx.place === 'graph' ? 'graph' : 'needs'}`, { waitUntil: 'networkidle0' });
      await page.click(s.question(ctx.closed)); // a closed question first, then the open one with no reload
      await page.click(s.question(ctx.open));
      ctx.start();
      await page.click(s.chat);
      const hit = await Promise.race([page.waitForSelector(s.field, { timeout: 10_000 }).then(() => 'field'), page.waitForSelector(s.note, { timeout: 10_000 }).then(() => 'note')]).catch(() => 'none');
      if (hit === 'note') return ctx.end('closed');
      if (hit !== 'field') return ctx.end('failed');
      await page.type(s.field, 'planted press');
      const on = await page.$eval(s.send, el => !el.disabled).catch(() => false);
      ctx.end(on ? 'ready' : 'failed'); // Send is never pressed
    } finally { await browser.close(); }
  };
}
