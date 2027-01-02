// A release's package folders and page folder carry no made-up private word, home path, private host or picture metadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanTree, stripJpeg, stripPng, stripGif } from '../scripts/release-clean.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'scripts/release-clean.mjs');
const WORD = 'zorblax', HOST = 'box.tail1234.ts' + '.net', IP = '10.' + '1.2.3'; // joined here so no listed private pattern is written whole

const jpeg = (() => {
  const seg = (m, body) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = m; h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from(Buffer.from([0x4a,0x46,0x49,0x46,0,1,1,0,0,1,0,1,0,0]).toString('latin1'))), seg(0xe1, Buffer.from('Exif\0\0made-up camera')), seg(0xfe, Buffer.from('a comment')), Buffer.from([0xff, 0xda, 0, 2, 1, 2, 0xff, 0xd9])]);
})();
const png = (() => {
  const ch = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); return Buffer.concat([l, Buffer.from(t), d, Buffer.alloc(4)]); };
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), ch('IHDR', Buffer.alloc(13)), ch('tEXt', Buffer.from('Author\0someone')), ch('IDAT', Buffer.alloc(2)), ch('IEND', Buffer.alloc(0))]);
})();
const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from([0x21, 0xfe, 3, 0x61, 0x62, 0x63, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]), Buffer.from([0x3b])]);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rc-'));
  mkdirSync(join(dir, 'pkg'), { recursive: true }); mkdirSync(join(dir, 'page'), { recursive: true });
  writeFileSync(join(dir, 'pkg/a.mjs'), `const where = '/Users/qq/work'; // ${WORD}\nconst h = '${HOST}'; const ip = '${IP}'; const c = '/home/node/ok';\n`);
  writeFileSync(join(dir, 'page/index.html'), `<p>${WORD} at /home/qq/x</p>`);
  writeFileSync(join(dir, 'page/p.jpg'), jpeg); writeFileSync(join(dir, 'page/p.png'), png); writeFileSync(join(dir, 'page/p.gif'), gif);
  writeFileSync(join(dir, 'page/n.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><!-- by someone --><metadata>x</metadata><rect/></svg>');
  return dir;
}

test('a fixture with a private word, a home path, hosts and picture metadata has finds before the clean and none after', () => {
  const dir = fixture(), dirs = [join(dir, 'pkg'), join(dir, 'page')];
  const before = cleanTree(dirs, { check: true, words: [WORD] });
  assert.ok(before['private-word'] && before['private-path'] && before.hostname && before['image-metadata']);
  assert.equal(spawnSync('node', [cli, '--check', ...dirs], { env: { ...process.env, OF_LEAK_WORDS: WORD } }).status, 1, 'the old build (no clean) fails the check');
  const run = spawnSync('node', [cli, ...dirs], { env: { ...process.env, OF_LEAK_WORDS: WORD }, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.ok(!run.stdout.includes(WORD) && !run.stdout.includes('qq'), 'the report holds counts only');
  assert.deepEqual(cleanTree(dirs, { check: true, words: [WORD] }), {});
  assert.match(readFileSync(join(dir, 'pkg/a.mjs'), 'utf8'), /\/home\/node\/ok/, 'a container home stays');
  assert.equal(readdirSync(join(dir, 'page')).length, 5);
});

test('each picture keeps its picture and loses its metadata', () => {
  assert.equal(stripJpeg(jpeg).n, 2); assert.ok(stripJpeg(jpeg).buf.includes('JFIF'));
  assert.equal(stripPng(png).n, 1); assert.ok(stripPng(png).buf.includes('IDAT'));
  assert.equal(stripGif(gif).n, 1); assert.ok(stripGif(gif).buf.includes(Buffer.from([0x2c])) && stripGif(gif).buf.at(-1) === 0x3b);
});

test('the release and pages workflows clean before they pack', () => {
  const rel = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8'), pages = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8');
  assert.ok(rel.indexOf('node scripts/release-clean.mjs') < rel.indexOf('npm pack'));
  assert.ok(pages.indexOf('node scripts/release-clean.mjs') > pages.indexOf('cp -R notes ../_site/') && pages.indexOf('node scripts/release-clean.mjs') < pages.indexOf('uses: actions/upload-pages-artifact'));
});
