// The planted question must count as open: the open list the app reads holds it, a second ensurePlanted reuses its round, and the real
// app (the web folder of the app repository, served by the engine) draws its Open page control at Needs, the graph and the answer sheet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { chromePath } from '../scripts/chrome.mjs';
import { driveBrowser } from '../src/page-planted-drive.mjs';
import { PLANTED_TICKET, ensurePlanted, plantedPress } from '../src/page-planted.mjs';
import { pressesOf } from '../src/page-press.mjs';

const get = async (port, path) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: 'Bearer t' } })).json();
const listen = async api => { api.listen(0, '127.0.0.1'); await new Promise(r => api.once('listening', r)); return api.address().port; };

test('the planted question is in the open list after the engine settles unneeded questions', async () => {
  const db = open(':memory:');
  ensurePlanted(db);
  await settleUnneeded(db);
  const api = createApi(db, { token: 't' }), port = await listen(api);
  try {
    const rows = await get(port, '/api/questions?state=open');
    assert.ok(rows.some(r => r.ticket === PLANTED_TICKET), 'press-test is open');
    assert.equal(db.openQuestion(PLANTED_TICKET)?.round, 1);
  } finally { api.close(); }
});

test('ensurePlanted twice in a row keeps one round', async () => {
  const db = open(':memory:');
  const a = ensurePlanted(db);
  await settleUnneeded(db);
  const b = ensurePlanted(db);
  assert.equal(b.round, a.round);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM entries WHERE ticket=? AND kind='question'").get(PLANTED_TICKET).n, 1);
});

// The app repository's web folder: OF_WEB_DIR, else a shallow clone of the public repository; the test is skipped where neither exists.
function webDir() {
  if (process.env.OF_WEB_DIR && existsSync(join(process.env.OF_WEB_DIR, 'index.html'))) return process.env.OF_WEB_DIR;
  try {
    const d = mkdtempSync(join(tmpdir(), 'of-web-'));
    const mine = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim().replace(/\.git$/, ''); // the app repository sits beside this one, named with -web
    execFileSync('git', ['clone', '--depth', '1', '-q', `${mine}-web.git`, d], { stdio: 'ignore', timeout: 60_000 });
    return existsSync(join(d, 'web', 'index.html')) ? join(d, 'web') : null;
  } catch { return null; }
}
const chrome = chromePath(), web = chrome ? webDir() : null;

test('the real app draws Open page on the planted card at needs, graph and sheet, and each press ends loaded', { skip: (!chrome && 'no Chrome here') || (!web && 'no app build here'), timeout: 240_000 }, async () => {
  const db = open(':memory:');
  ensurePlanted(db);
  const api = createApi(db, { token: 't', web }), port = await listen(api);
  // The engine's page carries its token in a meta tag; this thin front adds it to the app's own index page and passes everything else through.
  const front = createServer(async (req, res) => {
    const up = await fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: { authorization: 'Bearer t', 'content-type': req.headers['content-type'] ?? 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : await new Promise(ok => { const c = []; req.on('data', x => c.push(x)); req.on('end', () => ok(Buffer.concat(c))); }) });
    let body = Buffer.from(await up.arrayBuffer());
    const type = up.headers.get('content-type') ?? '';
    if (req.url.split('?')[0] === '/' && type.startsWith('text/html')) body = Buffer.from(body.toString().replace('<head>', '<head><meta name="of-token" content="t">'));
    res.writeHead(up.status, { 'content-type': type }); res.end(body);
  });
  front.listen(0, '127.0.0.1'); await new Promise(r => front.once('listening', r));
  try {
    for (let i = 0; i < 3; i++) {
      const r = await plantedPress(db, { drive: a => driveBrowser(a, { appUrl: `http://127.0.0.1:${front.address().port}`, token: 't', chrome, timeoutMs: 30_000 }), limitMs: 40_000 });
      assert.equal(r.presses, 1, JSON.stringify(pressesOf(db).at(-1)));
    }
    const ps = pressesOf(db).filter(p => p.planted);
    assert.deepEqual(ps.map(p => p.place).sort(), ['graph', 'needs', 'sheet']);
    for (const p of ps) assert.equal(p.result, 'loaded', JSON.stringify(p));
  } finally { front.close(); api.close(); }
});
