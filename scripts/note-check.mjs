#!/usr/bin/env node
// The note check: a feature pull request's note, drawn on the What's new page beside the five benchmark notes
// (docs/design/illustrations/notes.json) at 1440, 1000 and 700 px wide in headless Chrome, and held to the checks of the
// release note guide (docs/design/illustrations.md):
//   - the note has a title, a sentence, a picture and a walkthrough;
//   - the picture is a drawn .svg: no raster image, no recording (nothing in it moves), no terminal (no monospace text, no prompt);
//   - no outline, ring or lit box round a focus; one accent colour (the app's status green and red and the Outcome Factory
//     mark do not count);
//   - the drawing leaves room on the dot grid on every edge but at most one, where it may bleed off;
//   - text in a drawing is at least 10 px on the smallest card;
//   - no text runs past the edge of the shape it sits in, or of the picture on a side that does not bleed;
//   - one amber mark: amber shapes and words that touch (within MARK_GAP) are one mark, and a second mark further off fails;
//   - at most MAX_WORDS words drawn as text: every other word is a grey bar;
//   - every card in a row is the same height;
//   - each walkthrough step's control exists in the app (docs/design/app-controls.html);
//   - each step that asks the user to do something moves on by itself: its until is an action the app reports
//     (docs/design/app-actions.json).
// The page follows the guide's Page part: cards two across above 900 px and one across below, the picture area 16 by 9.6.
// No owner looks at it: the gate check fails the pull request on any fault, and a note that passes merges.
// Usage (the gate check): PR_BODY="<body>" HEAD_DIR=<the pull request's files> [CHROME=<path>] node scripts/note-check.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { kindOf, noteOf, stepsOf, noStepsPlace, asks, designFile, PICTURE } from './pr-kind.mjs';
import { chromePath } from './chrome.mjs';

export const WIDTHS = [1440, 1000, 700];
export const MIN_TEXT_PX = 10;
export const ROOM = 16; // clear dot grid, in picture units (one dot cell of the 640 wide benchmark), on each edge that does not bleed
export const MAX_WORDS = 16; // words drawn as text in one picture: the most any benchmark or kept picture draws (the Chat tab and Statuses, 16)
export const MARK_GAP = 60; // amber pieces closer than this, in picture units, are one mark: the widest gap inside a kept picture is 54
const ROOT = new URL('..', import.meta.url);
const read = p => readFileSync(new URL(p, ROOT), 'utf8');

// The five benchmark notes, each with its picture's markup.
export function benchmarks() {
  return JSON.parse(read('docs/design/illustrations/notes.json'))
    .map(n => ({ ...n, svg: read(`docs/design/illustrations/${n.picture}`), benchmark: true }));
}

// The actions the app's walkthrough reports, the words of a step that asks for one, and the key combinations that do.
export function appActions() {
  return JSON.parse(designFile('app-actions.json'));
}
export { asks };

// A picture's faults that its bytes show: not an svg at all (a raster or a recording under an .svg name), or an svg that
// holds a raster, a recording or a script.
export function sourceFaults(svg) {
  const text = String(svg ?? '');
  if (!/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text)) return ['the picture is no drawn svg (its file does not start with <svg)'];
  const faults = [];
  if (/<(image|feImage|foreignObject|video|img|canvas)\b/i.test(text) || /data:image\/(?!svg)/i.test(text) || /url\(\s*['"]?[^)'"]+\.(png|jpe?g|gif|webp|avif|bmp)\b/i.test(text))
    faults.push('the picture holds a raster image or a screenshot: draw it as svg shapes');
  if (/<(animate|animateTransform|animateMotion|set)\b/i.test(text) || /@keyframes|animation\s*:/i.test(text)) faults.push('the picture moves: a note shows a still drawing, never a recording');
  return faults;
}

// The svg with its scripts and handlers taken out and its ids made unique to its card, so six pictures share one page.
export function inlined(svg, key) {
  return String(svg).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/gi, '')
    .replace(/\bid="([^"]+)"/g, `id="${key}-$1"`).replace(/url\(#([^)]+)\)/g, `url(#${key}-$1)`).replace(/href="#([^"]+)"/g, `href="#${key}-$1"`);
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The What's new page with these notes, in order, two cards a row on a wide window.
export function page(notes) {
  const card = (n, i) => `<li class="wn-card" data-i="${i}"><div class="wn-stage">${n.svg ? inlined(n.svg, `n${i}`) : ''}</div>
<div class="wn-txt"><h3>${esc(n.title)}</h3><p>${esc(n.sentence)}</p><div class="wn-foot"><span>0.0.0</span><button type="button">Show me</button></div></div></li>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>What's new</title><style>
*{box-sizing:border-box} html,body{margin:0;background:#0f1011;color:#e6e6e6;font:14px/1.5 -apple-system,"Segoe UI",Inter,sans-serif}
.wn-head{display:flex;gap:16px;align-items:baseline;padding:24px 24px 8px} .wn-head h1{margin:0;font-size:22px}
.wn-body{padding:12px 24px 40px;max-width:1400px} .wn-body h2{margin:0 0 12px;font-size:15px}
.wn-grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;align-items:stretch}
@media (max-width:900px){.wn-grid{grid-template-columns:1fr}}
.wn-card{display:flex;flex-direction:column;background:#141516;border:1px solid #23252a;border-radius:10px;overflow:hidden}
.wn-stage{aspect-ratio:16/9.6;overflow:hidden;background:#0d1117 radial-gradient(#2a2c31 1px,transparent 1px) 0 0/16px 16px;border-bottom:1px solid #23252a}
.wn-stage>svg{display:block;width:100%;height:100%}
.wn-txt{display:flex;flex-direction:column;gap:6px;padding:16px;flex:1} .wn-txt h3{margin:0;font-size:17px} .wn-txt p{margin:0;color:#a4a9b2}
.wn-foot{margin-top:auto;display:flex;justify-content:space-between;color:#8a8f98}
</style></head><body><header class="wn-head"><a href="#">Back</a><h1>What's new</h1></header>
<main class="wn-body"><section><h2>Dec 12 <span>0.0.0</span></h2><ul class="wn-grid">${notes.map(card).join('\n')}</ul></section></main>
<div id="app-controls" hidden>${designFile('app-controls.html')}</div></body></html>`;
}

// Runs in the page: the facts of each card at the current width. Colours are read as the browser computes them, so a
// colour given as an attribute, a style or a stylesheet, by name, hex, rgb or hsl, reads the same.
function measure() {
  const rgba = s => { const m = /rgba?\(([^)]+)\)/.exec(s || ''); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return { r, g, b, a }; };
  const hsl = ({ r, g, b }) => {
    const x = [r, g, b].map(v => v / 255), max = Math.max(...x), min = Math.min(...x), l = (max + min) / 2, d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let h = 0; if (d) h = max === x[0] ? ((x[1] - x[2]) / d) % 6 : max === x[1] ? (x[2] - x[0]) / d + 2 : (x[0] - x[1]) / d + 4;
    return { h: (h * 60 + 360) % 360, s, l };
  };
  // The app's status green and red and the Outcome Factory mark: colours the guide lets a drawing use beside its one accent.
  const KEPT = [[120, 183, 120], [224, 131, 95], [139, 139, 245]];
  const kept = c => KEPT.some(k => Math.abs(k[0] - c.r) + Math.abs(k[1] - c.g) + Math.abs(k[2] - c.b) <= 12);
  const chroma = c => { const { s, l } = hsl(c); return s >= 0.25 && l > 0.12 && l < 0.92; };
  const lit = c => c && c.a > 0.2 && ((chroma(c) && !kept(c)) || hsl(c).l >= 0.6);
  const SHAPES = 'rect,circle,ellipse,line,polyline,polygon,path,text,use,image';
  const closed = el => /^(rect|circle|ellipse|polygon)$/.test(el.localName) || (el.localName === 'path' && /z\s*$/i.test(el.getAttribute('d') || ''));
  const hidden = el => el.closest('defs,pattern,clipPath,mask,marker,symbol') || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
  const out = [];
  for (const card of document.querySelectorAll('.wn-card')) {
    const c = card.getBoundingClientRect(), svg = card.querySelector('.wn-stage > svg');
    const f = { i: Number(card.dataset.i), top: Math.round(c.top), height: c.height, faults: [] };
    out.push(f);
    if (!svg) continue;
    const box = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
    const W = vb && vb.width ? vb.width : box.width, H = vb && vb.height ? vb.height : box.height;
    const k = Math.min(box.width / W, box.height / H), x0 = box.left + (box.width - W * k) / 2, y0 = box.top + (box.height - H * k) / 2;
    const unit = r => ({ x0: (r.left - x0) / k, y0: (r.top - y0) / k, x1: (r.right - x0) / k, y1: (r.bottom - y0) / k });
    const drawn = [...svg.querySelectorAll(SHAPES)].filter(el => !hidden(el)).map(el => ({ el, u: unit(el.getBoundingClientRect()) }))
      .filter(({ u }) => u.x1 - u.x0 > 0 || u.y1 - u.y0 > 0);
    // Text size on this card.
    let small = Infinity;
    for (const t of svg.querySelectorAll('text,tspan,textPath')) {
      if (hidden(t) || ![...t.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
      const m = t.getScreenCTM(); if (!m) continue;
      small = Math.min(small, parseFloat(getComputedStyle(t).fontSize) * Math.hypot(m.a, m.b));
      const fam = getComputedStyle(t).fontFamily;
      if (/mono|menlo|consolas|courier|monaco/i.test(fam) || /^\s*[$❯#>]\s/.test(t.textContent)) f.terminal = true;
    }
    f.textPx = small === Infinity ? null : Math.round(small * 100) / 100;
    if (svg.querySelector('image,feImage,foreignObject,video,img,canvas')) f.raster = true;
    // Colours, rings and lit boxes.
    const accents = [];
    const paints = [...svg.querySelectorAll(`${SHAPES},tspan,stop`)].filter(el => el.localName === 'stop' || !hidden(el));
    for (const el of paints) {
      const s = getComputedStyle(el);
      for (const v of el.localName === 'stop' ? [s.stopColor] : [s.fill, s.stroke]) {
        const col = rgba(v); if (!col || col.a === 0 || !chroma(col) || kept(col)) continue;
        const { h } = hsl(col);
        if (!accents.some(a => Math.min(Math.abs(a - h), 360 - Math.abs(a - h)) <= 24)) accents.push(h);
      }
      if (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) f.ring = true;
    }
    f.accents = accents.length;
    for (const { el, u } of drawn) {
      if (!closed(el) || u.x1 - u.x0 < 12 || u.y1 - u.y0 < 12) continue;
      const s = getComputedStyle(el), op = parseFloat(s.opacity) * parseFloat(s.fillOpacity);
      const fill = rgba(s.fill), stroke = rgba(s.stroke);
      const encloses = drawn.some(o => o.el !== el && !el.contains(o.el) && !o.el.contains(el) && o.u.x0 >= u.x0 && o.u.y0 >= u.y0 && o.u.x1 <= u.x1 && o.u.y1 <= u.y1);
      if (!encloses) continue;
      const open = !fill || fill.a * op <= 0.25;
      if (open && parseFloat(s.strokeWidth) > 0 && lit(stroke ? { ...stroke, a: stroke.a * parseFloat(s.strokeOpacity) } : null)) f.ring = true;
      if (fill && chroma(fill) && !kept(fill) && fill.a * op < 0.6 && fill.a * op > 0) f.ring = true;
    }
    // Amber marks: every shape or word painted amber, with its box. Cardfaults joins boxes that touch into one mark.
    const amber = c => c && c.a > 0.2 && chroma(c) && !kept(c) && hsl(c).h >= 12 && hsl(c).h <= 60;
    f.amber = drawn.filter(({ el }) => {
      const s = getComputedStyle(el), op = parseFloat(s.opacity);
      const fill = rgba(s.fill), stroke = rgba(s.stroke);
      return el.localName !== 'use' && (amber(fill && { ...fill, a: fill.a * op * parseFloat(s.fillOpacity) }) ||
        (parseFloat(s.strokeWidth) > 0 && amber(stroke && { ...stroke, a: stroke.a * op * parseFloat(s.strokeOpacity) })));
    }).map(({ el, u }) => ({ what: el.localName === 'text' ? `"${el.textContent.trim().replace(/\s+/g, ' ')}"` : el.localName, ...u }));
    // Words: the words drawn as text; every other word is a grey bar.
    f.words = [...svg.querySelectorAll('text')].filter(t => !hidden(t)).reduce((n, t) => n + t.textContent.trim().split(/\s+/).filter(Boolean).length, 0);
    // Text past the edge of the shape it sits in, or of the picture on a side that does not bleed.
    const solid = ({ el, u }) => (closed(el) || (el.localName === 'path' && rgba(getComputedStyle(el).fill)?.a > 0)) && u.x1 - u.x0 >= 12 && u.y1 - u.y0 >= 12
      && !(u.x1 - u.x0 >= W * 0.9 && u.y1 - u.y0 >= H * 0.9);
    const shapes = drawn.filter(solid);
    const bleeds = { left: false, top: false, right: false, bottom: false };
    for (const { u } of shapes) { if (u.x0 <= 0.5) bleeds.left = true; if (u.y0 <= 0.5) bleeds.top = true; if (u.x1 >= W - 0.5) bleeds.right = true; if (u.y1 >= H - 0.5) bleeds.bottom = true; }
    f.cut = [];
    for (const { el, u } of drawn) {
      if (el.localName !== 'text') continue;
      const name = el.textContent.trim().replace(/\s+/g, ' ');
      const cy = (u.y0 + u.y1) / 2;
      // The shape on top that holds the start of the text: the last one drawn.
      const home = shapes.filter(o => o.u.x0 <= u.x0 + 1 && o.u.x1 >= u.x0 + 1 && o.u.y0 <= cy && o.u.y1 >= cy
        && (el.compareDocumentPosition(o.el) & Node.DOCUMENT_POSITION_PRECEDING)).pop();
      if (home && (u.x1 > home.u.x1 + 0.5 || u.x0 < home.u.x0 - 0.5 || u.y1 > home.u.y1 + 0.5 || u.y0 < home.u.y0 - 0.5)) f.cut.push(`"${name}" runs past the edge of the ${home.el.localName} it sits in`);
      else if ((u.x1 > W + 0.5 && !bleeds.right) || (u.x0 < -0.5 && !bleeds.left) || (u.y1 > H + 0.5 && !bleeds.bottom) || (u.y0 < -0.5 && !bleeds.top)) f.cut.push(`"${name}" runs past the edge of the picture`);
    }
    // Room on the dot grid: the drawing's bounds, less a background that fills the picture.
    const parts = drawn.filter(({ u }) => !(u.x1 - u.x0 >= W * 0.9 && u.y1 - u.y0 >= H * 0.9)).map(d => d.u);
    if (parts.length) {
      const b = { x0: Math.min(...parts.map(p => p.x0)), y0: Math.min(...parts.map(p => p.y0)), x1: Math.max(...parts.map(p => p.x1)), y1: Math.max(...parts.map(p => p.y1)) };
      f.room = { left: b.x0, top: b.y0, right: W - b.x1, bottom: H - b.y1 };
    }
  }
  const ctl = document.getElementById('app-controls');
  // Steps are targets, or { target, until }. A click moves on when the target marks a listed control; any other until when
  // it marks a listed part that shows.
  const steps = JSON.parse(document.body.dataset.steps || '[]').map(s => (typeof s === 'string' ? { target: s } : s));
  const actions = JSON.parse(document.body.dataset.actions || '[]');
  const all = sel => { try { return [...ctl.querySelectorAll(sel)]; } catch { return []; } };
  const meets = (sel, others) => all(sel).some(el => others.some(o => o && all(o).includes(el)));
  const reported = s => (s.until === 'click' ? meets(s.target, actions.map(a => a.control)) : meets(s.until, actions.map(a => a.shows)));
  return {
    cards: out,
    missing: [...new Set(steps.filter(s => !all(s.target).length).map(s => s.target))],
    unreported: steps.filter(s => s.until && !reported(s)).map(s => JSON.stringify([s.target, s.until])),
  };
}

// The amber pieces of a picture joined into marks: pieces within MARK_GAP of one another are one mark. Each mark is the list of what it holds.
export function amberMarks(pieces) {
  const marks = [];
  for (const p of pieces) {
    const near = marks.filter(m => m.some(q => Math.max(p.x0 - q.x1, q.x0 - p.x1, p.y0 - q.y1, q.y0 - p.y1) <= MARK_GAP));
    const joined = [p, ...near.flat()];
    for (const m of near) marks.splice(marks.indexOf(m), 1);
    marks.push(joined);
  }
  return marks.map(m => m.map(p => p.what));
}

// The faults of one card's facts at one width, as sentences.
export function cardFaults(f, width) {
  const at = `at ${width} px`, faults = [];
  if (f.raster) faults.push('the picture holds a raster image or a screenshot: draw it as svg shapes');
  if (f.terminal) faults.push('the picture shows a terminal or a command line (monospace text or a prompt)');
  if (f.ring) faults.push('the picture has an outline, ring or lit box round its focus: draw the focus in the accent colour instead');
  if (f.accents > 1) faults.push(`the picture uses ${f.accents} accent colours: keep one (amber), with the app's greys and status colours`);
  if (f.textPx != null && f.textPx < MIN_TEXT_PX) faults.push(`text in the picture is ${f.textPx} px ${at}: it needs at least ${MIN_TEXT_PX} px on the smallest card`);
  for (const c of f.cut ?? []) faults.push(`${c}: keep the text inside it, or shorten it`);
  const marks = amberMarks(f.amber ?? []);
  if (marks.length > 1) faults.push(`the picture has ${marks.length} amber marks (${marks.map(m => m.join(' and ')).join('; ')}): amber marks the one thing the note is about`);
  if (f.words > MAX_WORDS) faults.push(`the picture draws ${f.words} words as text: keep ${MAX_WORDS} at most, the real section headings and the few words the note is about, every other word a grey bar`);
  if (f.room) {
    const edges = Object.entries(f.room), bled = edges.filter(([, v]) => v <= 0.5).map(([e]) => e);
    if (bled.length > 1) faults.push(`the drawing bleeds off ${bled.length} edges (${bled.join(', ')}): it may bleed off one edge only`);
    const tight = edges.filter(([, v]) => v > 0.5 && v < ROOM).map(([e, v]) => `${e} ${Math.round(v)}`);
    if (tight.length) faults.push(`the drawing has no room on the dot grid (${tight.join(', ')}): leave at least ${ROOM} on each edge that does not bleed`);
  } else if (f.textPx == null) faults.push('the picture draws nothing');
  return faults;
}

export { chromePath };

// Headless Chrome driven over its debugging socket (Node's own WebSocket): load the page, then read measure() at each width.
export async function render(html, steps, { chrome = chromePath(), widths = WIDTHS, actions = appActions().actions, startTimeout = 30000 } = {}) {
  if (!chrome) throw new Error('no Chrome found: set CHROME to its path');
  const dir = mkdtempSync(join(tmpdir(), 'note-check-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, html.replace('<body>', `<body data-steps="${esc(JSON.stringify(steps))}" data-actions="${esc(JSON.stringify(actions))}">`));
  // Ubuntu 24.04 runners refuse Chrome's own sandbox; the page is a local file with the picture's scripts taken out.
  const flags = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=0',
    `--user-data-dir=${join(dir, 'profile')}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank'];
  // A browser that gives no debugging address in time is stopped and started once more; a second failure is the error.
  let proc;
  const start = () => new Promise((ok, fail) => {
    let err = '';
    const p = proc = spawn(chrome, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
    const t = setTimeout(() => fail(new Error(`Chrome did not start: ${err.slice(-300)}`)), startTimeout);
    p.stderr.on('data', d => { err += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) { clearTimeout(t); ok(m[1]); } });
    p.on('exit', c => { clearTimeout(t); fail(new Error(`Chrome exited ${c}: ${err.slice(-300)}`)); });
  });
  // The exit comes before the error pipe closes, and a Chrome child can hold the pipe longer: close our end, so no handle outlives render.
  const stop = async p => {
    if (p.exitCode === null) await new Promise(r => { p.once('exit', r); p.kill(); setTimeout(r, 5000).unref(); });
    if (!p.stderr.destroyed) await new Promise(r => { p.stderr.once('close', r); p.stderr.destroy(); setTimeout(r, 2000).unref(); });
  };
  try {
    let browser;
    try { browser = await start(); } catch { await stop(proc); browser = await start(); }
    const port = new URL(browser).port;
    let tab = null;
    for (let i = 0; i < 50 && !tab; i++) {
      tab = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
      if (!tab) await new Promise(r => setTimeout(r, 100));
    }
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('could not reach Chrome')); });
    let id = 0; const wait = new Map(), events = new Map();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && wait.has(m.id)) { const [ok, fail] = wait.get(m.id); wait.delete(m.id); m.error ? fail(new Error(m.error.message)) : ok(m.result); }
      else if (m.method && events.has(m.method)) events.get(m.method)();
    };
    const send = (method, params = {}) => new Promise((ok, fail) => { const i = ++id; wait.set(i, [ok, fail]); ws.send(JSON.stringify({ id: i, method, params })); });
    const once = name => new Promise(r => events.set(name, r));
    await send('Page.enable');
    const result = {};
    for (const width of widths) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const loaded = once('Page.loadEventFired');
      await send('Page.navigate', { url: pathToFileURL(file).href });
      await loaded;
      const r = await send('Runtime.evaluate', { expression: `(${measure})()`, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`the page check failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      result[width] = r.result.value;
    }
    ws.close();
    return result;
  } finally {
    // Chrome writes its profile until it has exited, so the folder goes after the exit.
    if (proc) await stop(proc);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a temporary folder the system clears */ }
  }
}

// Every fault of these notes on the page, as "<title>: <fault>" lines; an empty list passes. Each note is
// { title, sentence, svg, steps }; the benchmark notes are drawn beside them and held to the same checks.
export async function check(notes, opts = {}) {
  const all = [...notes, ...(opts.benchmarks ?? benchmarks())];
  const faults = new Set(), acts = appActions();
  const say = (n, text) => faults.add(`${n.title || 'The note'}: ${text}`);
  for (const n of all) {
    if (!n.title) say(n, 'the note has no title');
    if (!n.sentence) say(n, 'the note has no sentence');
    if (!n.svg) say(n, 'the note has no picture');
    if (!n.steps?.length && !n.noSteps) say(n, 'the note has no walkthrough steps');
    for (const f of n.svg ? sourceFaults(n.svg) : []) say(n, f);
    for (const s of n.steps ?? []) if (!s.until && asks(s.text, acts))
      say(n, `the step "${s.text}" asks the user to do something but has no until: add "until": "click" (the app moves on when its control is clicked) or "until": "<a part that shows>", from the actions in docs/design/app-actions.json`);
  }
  const steps = all.flatMap(n => (n.steps ?? []).map(({ target, until }) => ({ target, until })));
  const seen = await render(page(all), steps, { actions: acts.actions, ...opts });
  for (const [width, { cards, missing, unreported }] of Object.entries(seen)) {
    for (const f of cards) for (const text of cardFaults(f, width)) say(all[f.i], text);
    const rows = Map.groupBy(cards, c => c.top);
    for (const row of rows.values()) if (Math.max(...row.map(c => c.height)) - Math.min(...row.map(c => c.height)) > 1)
      faults.add(`At ${width} px the cards in a row differ in height (${row.map(c => Math.round(c.height)).join(' and ')} px): every card in a row is the same height`);
    for (const n of all) for (const s of n.steps ?? []) {
      if (missing.includes(s.target)) say(n, `the step "${s.text}" marks "${s.target}", which is no control of the app (docs/design/app-controls.html)`);
      else if (s.until && unreported.includes(JSON.stringify([s.target, s.until]))) say(n, s.until === 'click'
        ? `the step "${s.text}" waits for a click on "${s.target}", which is no control the app reports a click on: mark a control that docs/design/app-actions.json lists, or add the action there`
        : `the step "${s.text}" waits for "${s.until}", which is no action the app reports: use "click" on a control that docs/design/app-actions.json lists, or a part that it lists as shown`);
    }
  }
  return [...faults];
}

// A pull request's note as the check reads it: the picture read from the pull request's files (a path inside headDir)
// or from its link. Null when the pull request carries no note to draw (a fix, or a feature only a developer feels).
export async function noteFromBody(body, headDir) {
  if (kindOf(body) !== 'feature') return null;
  const n = noteOf(body);
  if (n.none && !n.note && !n.title) return null;
  let svg = null;
  if (n.picture && PICTURE.test(n.picture)) {
    if (/^https:\/\//.test(n.picture)) {
      const r = await fetch(n.picture);
      if (r.ok) svg = (await r.text()).slice(0, 2_000_000);
    } else {
      const root = realpathSync(headDir), p = resolve(root, n.picture);
      if (p.startsWith(root + sep) && existsSync(p)) svg = readFileSync(realpathSync(p)).toString('utf8');
    }
  }
  return { title: n.title, sentence: n.note, svg, ...(noStepsPlace(n.steps) && { noSteps: true }), steps: n.steps ? stepsOf(n.steps) ?? [] : [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const note = await noteFromBody(process.env.PR_BODY, process.env.HEAD_DIR ?? '.');
  if (!note) { console.log('no note to check: a fix, or a feature only a developer feels'); process.exit(0); }
  const faults = await check([note]);
  if (faults.length) {
    console.error(`The note fails the release note guide's checks (docs/design/illustrations.md), drawn at ${WIDTHS.join(', ')} px:\n${faults.map(f => `- ${f}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`the note passes the guide's checks at ${WIDTHS.join(', ')} px`);
}
