// The engine's GitHub kernel (src/github-kernel.mjs) for its job processes, over a unix socket beside the database. One request per
// connection, one line of JSON each way. No token and no environment crosses it. The socket is for this user only.
import { createConnection, createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RateLimited } from './github-kernel.mjs';
import { writeKind } from './github-write.mjs';
import { sleep } from './time.mjs';

export const SOCKET_ENV = 'OF_GITHUB_SOCKET';
const MAX_PATH = 100, MAX_REQUEST = 32 * 1024 * 1024;
const PASSED = ['repo', 'cwd', 'own', 'merge', 'workflows', 'timeout', 'action', 'input', 'fresh', 'raw', 'shared'];
const FIELDS = ['message', 'name', 'out', 'err', 'status', 'kind', 'rateLimited', 'retryAt', 'github', 'timedOut', 'code', 'signIn', 'lentTried', 'conflict', 'faultCause'];
const uid = () => process.getuid?.() ?? 0;
const shortDir = () => `/tmp/of-gh-${uid()}`;

// <folder of the database>/github.sock. A path too long for a unix socket goes to a folder of this user's own under /tmp.
export function socketPathFor(dbFile) {
  const path = join(dirname(resolve(dbFile)), 'github.sock');
  if (Buffer.byteLength(path) <= MAX_PATH) return path;
  return join(shortDir(), `${createHash('sha256').update(path).digest('hex').slice(0, 24)}.sock`);
}
// The short folder sits in /tmp, where another user could make it first: it must be this user's.
function checkFolder(path, make = false) {
  if (dirname(path) !== shortDir()) return;
  if (make) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let s;
  try { s = lstatSync(dirname(path)); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!s.isDirectory() || s.uid !== uid()) throw new Error(`${dirname(path)} is not this user's folder`);
  if (make) chmodSync(dirname(path), 0o700);
}
const answers = path => new Promise((ok, no) => {
  const c = createConnection(path);
  c.once('connect', () => { c.destroy(); ok(true); });
  c.once('error', e => (e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? ok(false) : no(e)));
});
const errorOut = e => Object.fromEntries(FIELDS.filter(k => e?.[k] !== undefined).map(k => [k, e[k]]));

// Listens at socketPath. A socket left by a dead engine is removed; a live one is never taken over. Returns { path, close(waitMs) }:
// close takes no more requests and gives the ones in hand that long to be answered.
export async function serveKernel(kernel, socketPath) {
  checkFolder(socketPath, true);
  let found = null;
  try { found = lstatSync(socketPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (found) {
    if (!found.isSocket()) throw new Error(`${socketPath} is not a socket`);
    if (await answers(socketPath)) throw new Error(`another engine serves ${socketPath}`);
    try { unlinkSync(socketPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const open = new Set(), busy = new Set();
  let closing = false, idle = null;
  const server = createServer(c => {
    open.add(c);
    let text = '', taken = false;
    c.setEncoding('utf8');
    c.on('error', () => {}); // a client that went away: its command goes on and is not made again
    c.on('close', () => open.delete(c));
    c.on('data', async d => {
      if (taken) return;
      text += d;
      if (text.length > MAX_REQUEST) return c.destroy();
      const end = text.indexOf('\n');
      if (end < 0) return;
      taken = true;
      if (closing) return c.end(`${JSON.stringify({ notStarted: true })}\n`);
      busy.add(c);
      let reply, noted = false;
      try {
        const { op, args, path, opts } = JSON.parse(text.slice(0, end));
        const o = Object.fromEntries(PASSED.filter(k => opts?.[k] !== undefined).map(k => [k, opts[k]]));
        o.onNote = () => { noted = true; };
        if (op === 'gh') reply = { out: await kernel.gh(args, o) };
        else if (op === 'get' && typeof path === 'string') reply = { out: await kernel.get(path, o) };
        else throw new Error('unknown request');
      } catch (e) { reply = { error: errorOut(e) }; }
      // Busy until the whole reply is sent (or the client is gone): a large one is not all sent when end() returns.
      const done = () => { busy.delete(c); if (!busy.size) idle?.(); };
      if (c.destroyed) return done();
      c.once('finish', done);
      c.once('close', done);
      c.end(`${JSON.stringify({ ...reply, ...(noted && { noted }) })}\n`);
    });
  });
  await new Promise((ok, no) => {
    server.once('error', no);
    const mask = process.umask(0o177); // the socket is made inside listen(): no one else can open it, not for a moment
    try { server.listen(socketPath, () => { server.removeListener('error', no); ok(); }); } finally { process.umask(mask); }
  });
  chmodSync(socketPath, 0o600);
  server.on('error', e => console.error(`github socket: ${e.message}`));
  server.unref();
  return {
    path: socketPath,
    async close(waitMs = 10_000) {
      closing = true;
      const closed = new Promise(ok => server.close(() => ok()));
      if (busy.size) await new Promise(ok => { const t = setTimeout(ok, waitMs); idle = () => { clearTimeout(t); ok(); }; });
      for (const c of open) { if (busy.has(c)) c.destroy(); else c.destroySoon(); } // still busy: past its time
      await closed;
    },
  };
}

// The same gh and get as the kernel's, for a job process. An engine that is restarting is waited for up to `wait` ms. A write is
// sent once: after it went out it is never sent again, whatever happens to the answer.
export function createKernelClient(socketPath, { wait = 60_000, now = Date.now, callMs = 120_000 } = {}) {
  const away = why => Object.assign(new Error(`the engine does not answer for GitHub: ${why}`), { github: true, kind: 'transient', retryAt: now() + 30_000 });
  // One try: { reply } or { lost, sent }.
  const ask = (line, timeout) => new Promise(done => {
    let text = '', sent = false, over = false;
    const finish = r => { if (over) return; over = true; clearTimeout(timer); c.destroy(); done(r); };
    const c = createConnection(socketPath);
    const timer = setTimeout(() => finish({ slow: true, sent }), timeout);
    c.setEncoding('utf8');
    c.once('connect', () => { sent = true; c.write(line); });
    c.on('data', d => { text += d; });
    c.on('end', () => { let reply = null; try { reply = JSON.parse(text); } catch {} finish(reply ? { reply } : { lost: 'no whole answer', sent }); });
    c.on('error', e => finish({ lost: e.code ?? e.message, sent }));
    c.on('close', () => finish({ lost: 'closed', sent }));
  });
  async function send(request, again, timeout) {
    try { checkFolder(socketPath); } catch (e) { throw away(e.message); }
    const line = `${JSON.stringify(request)}\n`, until = now() + wait;
    for (let pause = 100; ; pause = Math.min(pause * 2, 1000)) {
      const got = await ask(line, timeout);
      if (got.slow) throw Object.assign(away(`no answer in ${timeout} ms`), { timedOut: true });
      if (got.reply && !got.reply.notStarted) return got.reply;
      if (got.lost && got.sent && !again) throw away('it closed before it answered, so the write may have been made');
      if (now() >= until) throw away(got.lost ?? 'it is stopping');
      await sleep(pause);
    }
  }
  const request = async (body, opts, again) => {
    const { onNote, ...o } = opts;
    const reply = await send({ ...body, opts: o }, again, (o.timeout ?? callMs) + 60_000);
    if (reply.noted) try { onNote?.('merge-no-access'); } catch {}
    if (!reply.error) return reply.out;
    const { rateLimited, retryAt, message, ...fields } = reply.error;
    const e = rateLimited ? new RateLimited(retryAt) : new Error(message);
    throw Object.assign(e, fields, { message }, retryAt !== undefined && { retryAt });
  };
  return {
    // `gh api` with no method or field, `gh pr view` and the like are reads and may be sent again; anything else is sent once.
    gh: (args, opts = {}) => request({ op: 'gh', args }, opts, !opts.merge && writeKind('gh', args) === null),
    get: (path, opts = {}) => request({ op: 'get', path }, opts, true),
    close() {},
  };
}
