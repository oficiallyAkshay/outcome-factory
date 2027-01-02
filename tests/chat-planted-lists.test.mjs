import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { plantedPress, plantedAddress, browserDrive } from '../src/chat-plant.mjs';
import { CHAT_MARKERS, pressSelectors } from '../src/chat-markers.mjs';
import { PLANTED_OPEN, PLANTED_CLOSED, PLANTED_PROOF_OPEN, PLANTED_PROOF_CLOSED } from '../src/chat-planted.mjs';

const serve = async () => {
  const db = open(':memory:'); db.upsertTicket({ id: 'A-1', source: 't' });
  const srv = createApi(db, { token: 't0k' }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { authorization: 'Bearer t0k' };
  return { srv, get: async p => (await fetch(base + p, { headers: h })).json() };
};

test('the lists hold the planted objects only with the planted flag', async () => {
  const { srv, get } = await serve();
  try {
    const ids = rows => rows.map(r => r.ticket ?? r.line);
    const q = ids(await get('/api/questions?planted=1'));
    assert.ok(q.includes(PLANTED_OPEN) && q.includes(PLANTED_CLOSED));
    assert.deepEqual(ids(await get('/api/questions?state=open&planted=1')).filter(i => String(i).startsWith('planted-')), [PLANTED_OPEN]);
    const l = ids(await get('/api/outcomes/A-1/lines?planted=1'));
    assert.ok(l.includes(PLANTED_PROOF_OPEN) && l.includes(PLANTED_PROOF_CLOSED));
    assert.equal(ids(await get('/api/questions')).some(i => String(i).startsWith('planted-')), false);
    assert.equal(ids(await get('/api/outcomes/A-1/lines')).some(i => String(i).startsWith('planted-')), false);
  } finally { srv.close(); }
});

test('the press opens the page with the planted flag', async () => {
  assert.equal(plantedAddress('http://x:1', 'graph'), 'http://x:1?chatPlant=1&planted=1#/graph');
  assert.equal(plantedAddress('http://x:1', 'outcome'), 'http://x:1?chatPlant=1&planted=1#/outcome');
  assert.equal(plantedAddress('http://x:1', 'needs'), 'http://x:1?chatPlant=1&planted=1#/needs');
  const seen = [];
  const page = { setRequestInterception() {}, on() {}, goto: async u => { seen.push(u); throw new Error('stop'); }, screenshot() {} };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const db = open(':memory:');
  await plantedPress(db, browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load }));
  assert.match(seen[0], /^http:\/\/x:1\?chatPlant=1&planted=1#\/(needs|graph|outcome)$/);
});

test('the press takes every selector from the marker list', () => {
  const s = pressSelectors();
  for (const k of ['chat', 'field', 'send', 'note', 'version']) assert.equal(s[k], CHAT_MARKERS[k]);
  assert.equal(s.object('proof', PLANTED_PROOF_OPEN), `[data-proof="${PLANTED_PROOF_OPEN}"]`);
  const src = readFileSync(new URL('../src/chat-plant.mjs', import.meta.url), 'utf8');
  const literals = [...src.matchAll(/\[data-[a-z-]+[^\]]*\]/g)].map(m => m[0]);
  assert.deepEqual(literals.filter(l => !Object.values(CHAT_MARKERS).includes(l)), [], 'a marker used by the press is not on the list');
});

// A page that draws the planted objects only when its address carries the flag the app reads (`chatPlant`), as the app does: without it
// the click finds no element and the press fails with the line the live store held ("No element found for selector").
const appPage = () => {
  let shown = false;
  const page = {
    setRequestInterception() {}, on() {}, screenshot() {},
    goto: async u => { shown = new URL(u.split('#')[0]).searchParams.has('chatPlant'); },
    click: async sel => { if (!shown && /data-(question|proof)/.test(sel)) throw new Error(`No element found for selector: ${sel}`); },
    $eval: async (sel, fn) => (sel === CHAT_MARKERS.send ? true : 'v1'),
    waitForSelector: async sel => { if (sel === CHAT_MARKERS.field) return {}; await new Promise(() => {}); },
    type: async () => {},
  };
  return { load: async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } }) };
};

test('a press on a page that draws the planted objects from the app flag ends ready and raises the count', async () => {
  const { chatOpens } = await import('../src/chat-presses.mjs');
  const db = open(':memory:');
  for (let i = 0; i < 4; i++) {
    const r = await plantedPress(db, browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load: appPage().load }));
    assert.equal(r.error, undefined, `the press failed: ${r.error}`);
  }
  const ends = [...db.kvPrefixed('chats-press:')].filter(([k]) => k.endsWith(':end')).map(([, v]) => JSON.parse(v));
  assert.equal(ends.length, 4);
  assert.ok(ends.every(e => e.outcome === 'ready'), JSON.stringify(ends));
  assert.equal(chatOpens(db).why.some(l => /No element found/.test(l)), false);
});
