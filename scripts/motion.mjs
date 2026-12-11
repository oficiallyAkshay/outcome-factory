#!/usr/bin/env node
// The motion of a feature: a silent loop of up to 6 seconds of the real app doing it, recorded on the demo workspace
// (scripts/demo.mjs). A developer feature shows its call or command instead: the command runs and its output is the page.
// When the recording fails, or is refused (longer than 6 seconds, an audio track, not an MP4), a still of the same page
// ships; when the still fails too, the feature ships type only. Each fallback raises an alarm on the feature's ticket in the
// engine's database, so a feature never ships type only in silence. The files go in .motion/ (kept out of git) and ship
// with the release.
//   node scripts/motion.mjs --ticket <id> (--url <page> [--do <script>]... | --command "<cmd>") [--seconds n] [--db <engine db>]
// Needs Chrome (or CHROME=<path>) and ffmpeg; without them the fallbacks run and raise their alarms.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const MAX_SECONDS = 6;
export const MOTION_DIR = '.motion';

// The facts of an MP4 the check needs, read from its boxes: the length (moov/mvhd) and the kind of each track
// (moov/trak/mdia/hdlr). Null when the bytes hold no movie box.
export function mp4Facts(buf) {
  const boxes = (from, to) => {
    const out = [];
    for (let at = from; at + 8 <= to;) {
      let size = buf.readUInt32BE(at), head = 8;
      if (size === 1) { size = Number(buf.readBigUInt64BE(at + 8)); head = 16; } else if (size === 0) size = to - at;
      if (size < head || at + size > to) break;
      out.push({ type: buf.toString('latin1', at + 4, at + 8), start: at + head, end: at + size });
      at += size;
    }
    return out;
  };
  const child = (b, type) => b && boxes(b.start, b.end).find(x => x.type === type);
  const moov = boxes(0, buf.length).find(b => b.type === 'moov');
  const mvhd = child(moov, 'mvhd');
  if (!mvhd) return null;
  const v1 = buf[mvhd.start] === 1;
  const scale = buf.readUInt32BE(mvhd.start + (v1 ? 20 : 12));
  const length = v1 ? Number(buf.readBigUInt64BE(mvhd.start + 24)) : buf.readUInt32BE(mvhd.start + 16);
  const kinds = boxes(moov.start, moov.end).filter(b => b.type === 'trak')
    .map(t => child(child(t, 'mdia'), 'hdlr')).filter(Boolean).map(h => buf.toString('latin1', h.start + 8, h.start + 12));
  return { seconds: scale ? length / scale : Infinity, audio: kinds.includes('soun'), video: kinds.includes('vide') };
}

// Why a capture is refused, in a few words, or null when it is a silent loop of MAX_SECONDS or less.
export function motionFault(buf) {
  const f = mp4Facts(buf);
  if (!f) return 'the capture is not an MP4';
  if (f.seconds > MAX_SECONDS) return `the capture runs ${Math.round(f.seconds * 100) / 100} seconds, longer than ${MAX_SECONDS}`;
  if (f.audio) return 'the capture has an audio track';
  if (!f.video) return 'the capture has no video track';
  return null;
}

const why = e => String(e?.message ?? e).split('\n')[0].slice(0, 300);

// Capture one feature: motion, else a still, else type only. record and still write the file they are given; db takes the
// alarms (the engine's database, or any object with alarm()). Returns { kind: 'motion'|'still'|'type', file }.
export async function captureFeature({ ticket, dir = MOTION_DIR, seconds = MAX_SECONDS, record, still, db }) {
  mkdirSync(dir, { recursive: true });
  const raise = (key, text) => { try { db?.alarm({ key: `${key}:${ticket}`, ticket, text }); } catch (e) { console.error(`could not raise the alarm: ${why(e)}`); } finally { console.error(text); } };
  const motion = join(dir, `${ticket}.mp4`);
  let failed;
  try {
    if (seconds > MAX_SECONDS) throw new Error(`asked for ${seconds} seconds, longer than ${MAX_SECONDS}`);
    await record({ file: motion, seconds });
    failed = motionFault(readFileSync(motion));
    if (!failed) return { kind: 'motion', file: motion };
  } catch (e) { failed = why(e); }
  rmSync(motion, { force: true });
  raise('motion', `${ticket} ships a still, not motion: ${failed}`);
  const shot = join(dir, `${ticket}.png`);
  try {
    await still({ file: shot });
    readFileSync(shot);
    return { kind: 'still', file: shot };
  } catch (e) {
    rmSync(shot, { force: true });
    raise('still', `${ticket} ships type only, no motion and no still: ${why(e)}`);
    return { kind: 'type', file: null };
  }
}

// The browser side: headless Chrome driven over its debugging port.
const CHROMES = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'google-chrome', 'chromium'];
const sleep = ms => new Promise(ok => setTimeout(ok, ms));

async function browser(url) {
  const profile = mkdtempSync(join(tmpdir(), 'of-motion-chrome-'));
  const port = 9300 + Math.floor(Math.random() * 600);
  const bin = CHROMES.find(c => c && spawnSync(c, ['--version']).status === 0);
  if (!bin) throw new Error('no Chrome found: set CHROME to its path');
  const proc = spawn(bin, ['--headless=new', `--remote-debugging-port=${port}`, '--window-size=1280,800', '--hide-scrollbars', '--mute-audio', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let tabs;
  for (let i = 0; !tabs; i++) {
    await sleep(250);
    try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch (e) { if (i > 40) { proc.kill(); throw new Error(`Chrome did not answer: ${why(e)}`); } }
  }
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('could not reach the Chrome page')); });
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (pending.has(m.id)) { const [ok, no] = pending.get(m.id); pending.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
    else listeners.forEach(l => l(m));
  };
  const send = (method, params = {}) => new Promise((ok, no) => { pending.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(2000);
  // The profile goes once Chrome has exited; a folder Chrome still holds is left to the system's temp sweep, never a failure.
  const close = async () => {
    try { ws.close(); } catch {}
    const gone = new Promise(ok => proc.once('exit', ok));
    proc.kill();
    await Promise.race([gone, sleep(5000)]);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  };
  return { send, on: l => listeners.push(l), close };
}

// Record the page for `seconds` while the steps run (each a script for the page, spread over the time), then encode the
// frames to an MP4 with no audio track.
export async function recordPage({ url, steps = [], file, seconds }) {
  const b = await browser(url);
  const frames = mkdtempSync(join(tmpdir(), 'of-motion-frames-'));
  try {
    const shots = [];
    b.on(m => {
      if (m.method !== 'Page.screencastFrame') return;
      const f = join(frames, `${String(shots.length).padStart(4, '0')}.jpg`);
      writeFileSync(f, Buffer.from(m.params.data, 'base64'));
      shots.push({ f, t: m.params.metadata.timestamp });
      b.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {});
    });
    await b.send('Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1 });
    const gap = (seconds * 1000) / (steps.length + 1);
    for (const s of steps) { await sleep(gap); await b.send('Runtime.evaluate', { expression: s }); }
    await sleep(gap);
    await b.send('Page.stopScreencast');
    if (!shots.length) throw new Error('the page sent no frames');
    // Each frame lasts until the next, the last one to the end; the total never passes the length asked for.
    const end = shots[0].t + seconds;
    const list = shots.map((s, i) => `file '${s.f}'\nduration ${Math.max(0.01, Math.min(shots[i + 1]?.t ?? end, end) - s.t).toFixed(3)}`);
    writeFileSync(join(frames, 'list.txt'), `${list.join('\n')}\nfile '${shots.at(-1).f}'\n`);
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(frames, 'list.txt'), '-an', '-t', String(seconds),
      '-vf', 'fps=25,scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new Error(`ffmpeg failed: ${why(r.error ?? r.stderr)}`);
  } finally { await b.close(); rmSync(frames, { recursive: true, force: true }); }
}

export async function stillPage({ url, steps = [], file }) {
  const b = await browser(url);
  try {
    for (const s of steps) { await b.send('Runtime.evaluate', { expression: s }); await sleep(500); }
    writeFileSync(file, Buffer.from((await b.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  } finally { await b.close(); }
}

// A developer feature: its command and what it printed, as a terminal page the browser records.
export function commandPage(command, cwd = process.cwd()) {
  const r = spawnSync(command, { shell: true, cwd, encoding: 'utf8', timeout: 60_000 });
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const html = `<body style="margin:0;background:#111;color:#ddd;font:16px/1.5 ui-monospace,Menlo,monospace;padding:32px"><pre style="white-space:pre-wrap;margin:0"><span style="color:#7c7">$ </span>${esc(command)}\n${esc(`${r.stdout ?? ''}${r.stderr ?? ''}`.trimEnd())}</pre></body>`;
  return `data:text/html;base64,${Buffer.from(html).toString('base64')}`;
}

async function main() {
  const { values: o } = parseArgs({ options: { ticket: { type: 'string' }, url: { type: 'string' }, do: { type: 'string', multiple: true, default: [] },
    command: { type: 'string' }, seconds: { type: 'string', default: String(MAX_SECONDS) }, out: { type: 'string', default: MOTION_DIR }, db: { type: 'string' } } });
  if (!o.ticket || !o.url === !o.command) throw new Error('name --ticket and one of --url or --command');
  const seconds = Number(o.seconds);
  const url = o.command ? commandPage(o.command) : o.url;
  const { open } = await import('../src/db.mjs');
  const db = o.db ? open(resolve(o.db)) : null;
  try {
    const got = await captureFeature({ ticket: o.ticket, dir: resolve(o.out), seconds, db,
      record: ({ file, seconds: s }) => recordPage({ url, steps: o.do, file, seconds: s }),
      still: ({ file }) => stillPage({ url, steps: o.do, file }) });
    console.log(JSON.stringify(got));
  } finally { db?.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
