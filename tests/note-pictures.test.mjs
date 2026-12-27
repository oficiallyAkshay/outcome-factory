import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPictureStore } from '../src/note-pictures.mjs';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
const link = (tag, name) => `https://github.com/acme/tool/releases/download/${tag}/${name}`;
const feed = { entries: [
  { version: '1.2.0', sentence: 'a', picture: link('v1.2.0', 'a.svg') },
  { version: '1.1.0', sentence: 'b', picture: link('v1.1.0', 'b.svg') },
  { version: '1.0.0', sentence: 'c' },
  { version: '0.9.0', sentence: 'd', picture: 'https://example.com/other/releases/download/v0.9.0/d.svg' },
] };
const made = (read, now) => { const dir = mkdtempSync(join(tmpdir(), 'np-')); return { dir, make: (r = read) => createPictureStore({ dir, repo: 'acme/tool', read: r, now }) }; };

test('after a restart with no network, every picture of the feed is served from disk', async () => {
  const { dir, make } = made();
  const online = make(async () => Buffer.from(SVG));
  await online.keep(feed);
  const offline = make(async () => { throw new Error('no network'); }); // a new store over the same folder: an engine restart
  for (const [tag, name] of [['v1.2.0', 'a.svg'], ['v1.1.0', 'b.svg']]) assert.equal((await offline.get(tag, name)).toString(), SVG);
  assert.equal(readFileSync(join(dir, 'v1.2.0', 'a.svg'), 'utf8'), SVG);
});

test('a feed read downloads each picture it does not hold and none it holds', async () => {
  const reads = [];
  const { make } = made();
  const s = make(async (t, n) => { reads.push(`${t}/${n}`); return Buffer.from(SVG); });
  assert.deepEqual((await s.keep(feed)).fetched.sort(), ['v1.1.0/b.svg', 'v1.2.0/a.svg']);
  assert.deepEqual(reads.sort(), ['v1.1.0/b.svg', 'v1.2.0/a.svg'], 'a note with no picture and a link off the repository download nothing');
  reads.length = 0;
  assert.deepEqual(await s.keep(feed), { fetched: [], failed: [] });
  assert.deepEqual(reads, []);
});

test('a failed download leaves the feed readable and is tried again at the next read', async () => {
  let fail = true;
  const { make } = made();
  const s = make(async (t, n) => { if (fail && n === 'a.svg') throw new Error('refused'); return Buffer.from(SVG); });
  const first = await s.keep(feed);
  assert.deepEqual(first, { fetched: ['v1.1.0/b.svg'], failed: ['v1.2.0/a.svg'] });
  assert.equal(s.has('v1.2.0', 'a.svg'), false);
  fail = false;
  assert.deepEqual(await s.keep(feed), { fetched: ['v1.2.0/a.svg'], failed: [] });
});

test('each picture answer is recorded with its time and whether it came from disk', async () => {
  let t = 1000;
  const { dir, make } = made(null, () => (t += 7));
  const s = make(async () => Buffer.from(SVG));
  await s.get('v1.2.0', 'a.svg');
  await s.get('v1.2.0', 'a.svg');
  const bad = make(async () => { throw Object.assign(new Error('gone'), { status: 404 }); });
  await assert.rejects(bad.get('v9.9.9', 'z.svg'));
  const rows = readFileSync(join(dir, 'answers.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.tag, r.name, r.fromDisk, r.status, r.ms]), [['v1.2.0', 'a.svg', false, 200, 7], ['v1.2.0', 'a.svg', true, 200, 7], ['v9.9.9', 'z.svg', false, 404, 7]]);
});
