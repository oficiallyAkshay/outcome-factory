import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveShooter, tabShot, SIGN_IN_SHOWN } from '../src/live-shot.mjs';
import { judgeLive } from '../src/live-compare.mjs';

// A recorded signed-in Chrome: every command it gets is kept, and it answers like the real one.
function recorded({ title = 'Dashboard', url = 'https://app.example.test/home' } = {}) {
  const log = [];
  class FakeSocket {
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    send(raw) {
      const m = JSON.parse(raw); log.push(m.method);
      const out = { 'Target.createTarget': { targetId: 'T1' }, 'Target.attachToTarget': { sessionId: 'S1' },
        'Runtime.evaluate': { result: { value: /readyState/.test(m.params.expression) ? 'complete' : /title/.test(m.params.expression) ? title : url } },
        'Page.captureScreenshot': { data: Buffer.from('png-bytes').toString('base64') } }[m.method] ?? {};
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: out }) }), 0);
    }
    close() {}
  }
  const fetchImpl = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' }) });
  return { log, tab: (cdp, a, s) => tabShot(cdp, a, s, { WebSocketImpl: FakeSocket, fetchImpl, settleMs: 0 }) };
}
const c = { name: 'n', page: 'https://app.example.test/home', signIn: true };
const p = { size: '400x300' };
const ok = { ok: true, cdpUrl: 'http://127.0.0.1:9' };

test('a sign-in page is pictured in a new tab that is closed after, and gets a verdict', async () => {
  const r = recorded(), plain = async () => assert.fail('plain path used');
  const shoot = liveShooter({ plain, browser: () => ({}), check: async () => ok, tab: r.tab });
  const got = await shoot(c, p);
  assert.equal(got.bytes.toString(), 'png-bytes');
  assert.ok(r.log.indexOf('Target.createTarget') < r.log.indexOf('Page.navigate'));
  assert.ok(r.log.includes('Emulation.setDeviceMetricsOverride'));
  assert.equal(r.log.at(-1), 'Target.closeTarget');
  const res = judgeLive({ changes: [c], bytesOf: () => null, liveOf: () => got, file: () => null });
  assert.notEqual(res.n.state, 'matches'); // approved pictures are absent here: the verdict is compared, not skipped by the shooter
});

test('with no signed-in browser the result is not-compared with the check reason word for word', async () => {
  const reason = 'no signed-in browser is set up on this machine (the owner sets adapters.agent.browser, with the app that made its profile)';
  const shoot = liveShooter({ plain: async () => assert.fail('plain'), browser: () => undefined, check: async () => ({ ok: false, reason }), tab: () => assert.fail('tab') });
  const got = await shoot(c, p);
  const res = judgeLive({ changes: [c], bytesOf: () => null, liveOf: () => got, file: () => null });
  assert.equal(res.n.state, 'not-compared');
  assert.equal(res.n.why, reason);
});

test('a picture that lands on a sign-in page stores not-compared, never matches', async () => {
  const r = recorded({ title: 'Sign in - Accounts', url: 'https://accounts.example.test/login' });
  const shoot = liveShooter({ plain: async () => assert.fail('plain'), browser: () => ({}), check: async () => ok, tab: r.tab });
  const got = await shoot(c, p);
  assert.equal(got.bytes, undefined);
  const res = judgeLive({ changes: [c], bytesOf: () => null, liveOf: () => got, file: () => null });
  assert.equal(res.n.state, 'not-compared');
  assert.equal(res.n.why, SIGN_IN_SHOWN);
  assert.equal(r.log.at(-1), 'Target.closeTarget');
});

test('a plain load that lands on a sign-in page goes to the signed-in browser', async () => {
  const r = recorded();
  const shoot = liveShooter({ plain: async () => assert.fail('plain'), landing: async () => 'Sign in to continue', browser: () => ({}), check: async () => ok, tab: r.tab });
  assert.equal((await shoot({ name: 'n', page: c.page }, p)).bytes.toString(), 'png-bytes');
});

test('a page with no sign-in still uses the plain headless picture', async () => {
  const calls = [];
  const shoot = liveShooter({ plain: async (a, s) => { calls.push([a, s]); return { bytes: Buffer.from('x') }; }, landing: async () => 'Home', browser: () => ({}), check: async () => assert.fail('check'), tab: () => assert.fail('tab') });
  await shoot({ name: 'n', page: 'https://site.example.test/' }, p);
  assert.deepEqual(calls, [['https://site.example.test/', '400x300']]);
});
