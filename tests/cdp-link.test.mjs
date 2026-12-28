import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openLink, debugPortFlag, launchChrome } from '../src/cdp-link.mjs';

// A socket that opens at once and never answers, until the test closes it.
class Silent {
  constructor() { this.sent = []; setTimeout(() => this.onopen?.(), 0); }
  send(d) { this.sent.push(d); }
  close() { this.onclose?.(); }
}

test('a command with no answer rejects after its timeout', async () => {
  const link = await openLink('ws://x', { WebSocketImpl: Silent, commandMs: 30 });
  await assert.rejects(link.send('Page.enable'), /Page\.enable timed out/);
  link.close();
});

test('a command rejects when the socket closes, and after it has closed', async () => {
  let ws;
  class S extends Silent { constructor() { super(); ws = this; } }
  const link = await openLink('ws://x', { WebSocketImpl: S, commandMs: 5000 });
  const pending = link.send('Page.enable');
  ws.close();
  await assert.rejects(pending, /connection closed/);
  await assert.rejects(link.send('Page.enable'), /connection closed/);
});

test('a command answer resolves by id', async () => {
  let ws;
  class S extends Silent { constructor() { super(); ws = this; } }
  const link = await openLink('ws://x', { WebSocketImpl: S });
  const p = link.send('A.b');
  ws.onmessage({ data: JSON.stringify({ id: 1, result: { ok: 1 } }) });
  assert.deepEqual(await p, { ok: 1 });
  link.close();
});

test('the debugging port flag is built in one place', () => {
  assert.equal(debugPortFlag(9333), '--remote-debugging-port=9333');
  const child = launchChrome(process.execPath, ['-e', 'process.exit(0)']);
  child.on('error', () => {});
  child.kill();
});

test('no file but the owner opens a DevTools socket or passes the debugging port flag', () => {
  const root = join(import.meta.dirname, '..');
  const bad = [];
  for (const dir of ['src', 'scripts']) {
    for (const f of readdirSync(join(root, dir)).filter(n => n.endsWith('.mjs'))) {
      if (dir === 'src' && f === 'cdp-link.mjs') continue;
      if (/new WebSocket\(|remote-debugging-port/.test(readFileSync(join(root, dir, f), 'utf8'))) bad.push(`${dir}/${f}`);
    }
  }
  assert.deepEqual(bad, []);
});
