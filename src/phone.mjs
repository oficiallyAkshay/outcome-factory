// The phone address: the engine's page and API on an https address that only the owner's own private network reaches,
// through Tailscale Serve. `on` opens one Serve entry on a port of its own, writes it to the settings and allows the
// login of the person who runs it; `off` removes only that entry; `status` reads both sides. Funnel (a public address) is
// never used: a Funnel on the engine's address is reported first and raises an alarm. The Tailscale command is run through
// `run`, so a test swaps in a fake one.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { runTree } from '../adapters/exec.mjs';
import { fault, healed } from './engine-alarm.mjs';

// Serve takes https on these ports only. The first free one that Funnel does not have open is ours.
export const PORTS = [8443, 10000, 443];
const MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
export const ALARM = 'phone-public';

export const command = (env = process.env) => env.OF_TAILSCALE || (existsSync(MAC_APP) ? MAC_APP : 'tailscale');
export const tailscale = (env = process.env) => async args => {
  try { return { code: 0, out: await runTree(command(env), args, { timeout: 20_000, whole: true }) }; }
  catch (e) { return { code: e.code === 'ENOENT' ? 'ENOENT' : (typeof e.code === 'number' && e.code ? e.code : 1), out: e.out ?? '', err: e.err ?? e.message }; }
};

const json = s => { try { return JSON.parse(s); } catch { return null; } };
const MISSING = 'Tailscale is not installed on this machine: install it from tailscale.com/download, then sign in';
const SIGNED_OUT = 'Tailscale is signed out: sign in with the Tailscale app or `tailscale up`, then run this again';

// Where Tailscale stands now: { fault } when a step is missing, else the login, the machine's address, and every Serve entry.
export async function read(run) {
  const st = await run(['status', '--json']);
  if (st.code === 'ENOENT') return { fault: MISSING };
  const s = json(st.out);
  if (!s) return { fault: st.code ? `Tailscale did not answer (${String(st.err ?? '').trim().slice(0, 200) || `exit ${st.code}`}): start it, then run this again` : SIGNED_OUT };
  if (s.BackendState !== 'Running') return { fault: SIGNED_OUT };
  const host = String(s.Self?.DNSName ?? '').replace(/\.$/, '');
  const login = s.User?.[s.Self?.UserID]?.LoginName ?? null;
  if (!host || !login) return { fault: SIGNED_OUT };
  const sv = json((await run(['serve', 'status', '--json'])).out) ?? {};
  const funnel = new Set(Object.entries(sv.AllowFunnel ?? {}).filter(([, on]) => on).map(([k]) => Number(k.split(':').at(-1))));
  const entries = new Map(); // https port -> { targets }
  for (const port of Object.keys(sv.TCP ?? {})) entries.set(Number(port), { targets: [] });
  for (const [key, w] of Object.entries(sv.Web ?? {})) {
    const port = Number(key.split(':').at(-1)), e = entries.get(port) ?? { targets: [] };
    for (const h of Object.values(w.Handlers ?? {})) e.targets.push(h.Proxy ?? h.Path ?? h.Text ?? '');
    entries.set(port, e);
  }
  for (const port of funnel) if (!entries.has(port)) entries.set(port, { targets: [] });
  return { host, login, entries, funnel };
}

// The engine's own address as a Serve target: any local spelling of it on its port.
export function isEngine(target, port) {
  try { const u = new URL(target); return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && Number(u.port || 80) === Number(port); } catch { return false; }
}
export const target = port => `http://127.0.0.1:${port}`;
const origin = (host, https) => `https://${host}${https === 443 ? '' : `:${https}`}`;

// The ports of Funnel entries that reach the engine: the address is public.
export const publicPorts = (t, enginePort) => [...t.funnel].filter(p => (t.entries.get(p)?.targets ?? []).some(x => isEngine(x, enginePort)));

function readConfig(file) { return JSON.parse(readFileSync(resolve(file), 'utf8')); }
function writeConfig(file, raw) { const tmp = `${resolve(file)}.tmp`; writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n'); renameSync(tmp, resolve(file)); }

/** What the phone address is now: { open, address, port, logins, public, say[] } or { fault }. */
export async function status({ run, file, enginePort }) {
  const t = await read(run);
  if (t.fault) return { open: false, fault: t.fault, public: false, say: [t.fault] };
  const proxy = readConfig(file).proxy ?? {}, mine = proxy.phone ?? null;
  const open = !!mine && (t.entries.get(mine.port)?.targets ?? []).some(x => isEngine(x, enginePort));
  const exposed = publicPorts(t, enginePort);
  const say = [];
  if (exposed.length) say.push(`PUBLIC: Funnel is on for the engine's port on https port ${exposed.join(', ')}: anyone on the internet can reach the address; the engine refuses their requests, but turn Funnel off (tailscale funnel --https=${exposed[0]} off)`);
  say.push(open ? `open: ${origin(t.host, mine.port)}` : mine ? `closed: the entry on https port ${mine.port} is gone or points elsewhere (run phone on again, or phone off to clear the settings)` : 'closed');
  say.push(`allowed: ${(proxy.logins ?? []).join(', ') || 'nobody'}`);
  if (!exposed.length) say.push('public: no (Funnel is not on for the engine)');
  return { open, address: open ? origin(t.host, mine.port) : null, port: mine?.port ?? null, logins: proxy.logins ?? [], public: exposed.length > 0, publicPorts: exposed, say };
}

/** Opens the address. { port } asks for one https port; with none, the first free one of PORTS. */
export async function on({ run, file, enginePort, port }) {
  const t = await read(run);
  if (t.fault) throw new Error(t.fault);
  const raw = readConfig(file), proxy = raw.proxy ?? {}, mine = proxy.phone ?? null;
  const taken = p => t.entries.has(p) && !(mine?.port === p && (t.entries.get(p).targets ?? []).every(x => isEngine(x, enginePort)));
  if (port != null && !PORTS.includes(port)) throw new Error(`Tailscale Serve takes https on ${PORTS.join(', ')} only, not ${port}`);
  if (port != null && t.funnel.has(port)) throw new Error(`Funnel has https port ${port} open: pick another port, or turn Funnel off there yourself`);
  if (port != null && taken(port)) throw new Error(`https port ${port} already holds another Serve entry that this command did not make: pick another port`);
  const use = port ?? (mine && !taken(mine.port) && !t.funnel.has(mine.port) ? mine.port : PORTS.find(p => !t.funnel.has(p) && !taken(p)));
  if (use == null) throw new Error(`no https port is free: ${PORTS.join(', ')} are taken or have Funnel open`);
  if (mine && mine.port !== use) await off({ run, file, enginePort }); // a new port replaces the old entry it made
  const r = await run(['serve', '--bg', `--https=${use}`, target(enginePort)]);
  if (r.code) throw new Error(`tailscale serve failed: ${String(r.err ?? r.out).trim().slice(-300)}`);
  const now = readConfig(file), p = now.proxy ?? {};
  const had = (p.logins ?? []).some(l => l.toLowerCase() === t.login.toLowerCase());
  const logins = had ? p.logins : [...(p.logins ?? []), t.login];
  const added = had ? p.phone?.added === true && p.phone?.login === t.login : true;
  now.proxy = { ...p, logins, origin: origin(t.host, use), phone: { port: use, login: t.login, added } };
  writeConfig(file, now);
  return { address: origin(t.host, use), port: use, login: t.login, restart: true };
}

/** Closes the address: removes the Serve entry that `on` made, its origin and the login it added; touches nothing else. */
export async function off({ run, file, enginePort }) {
  const raw = readConfig(file), p = raw.proxy ?? {}, mine = p.phone;
  if (!mine) return { closed: false, say: 'The phone address is not on: nothing to turn off.' };
  const t = await read(run);
  let say = 'The phone address is off.';
  if (!t.fault) {
    const e = t.entries.get(mine.port);
    if (e?.targets?.length && e.targets.every(x => isEngine(x, enginePort))) {
      const r = await run(['serve', `--https=${mine.port}`, 'off']);
      if (r.code) throw new Error(`tailscale serve off failed: ${String(r.err ?? r.out).trim().slice(-300)}`);
    } else if (e) say = `The phone address is off. https port ${mine.port} now holds an entry this command did not make, so it was left alone.`;
  } else say = `The settings are cleared, but ${t.fault.split(':')[0].toLowerCase()}, so the Serve entry was not checked: run phone off again when Tailscale is back, and check \`tailscale serve status\`.`;
  const { phone, origin: _o, ...rest } = p;
  const logins = (rest.logins ?? []).filter(l => !(mine.added && l.toLowerCase() === String(mine.login).toLowerCase()));
  raw.proxy = { ...rest, logins };
  if (!logins.length) delete raw.proxy.logins;
  if (!Object.keys(raw.proxy).length) delete raw.proxy;
  writeConfig(file, raw);
  return { closed: true, say, restart: true };
}

/** One look for the alarm: Funnel on the engine's port raises it, and the next look without it clears it. Tailscale absent: no alarm. */
export async function watch(db, { run, enginePort }) {
  const t = await read(run);
  if (t.fault) return;
  const exposed = publicPorts(t, enginePort);
  if (exposed.length) fault(db, ALARM, `Tailscale Funnel is on for the engine on https port ${exposed.join(', ')}: its address is public. The engine refuses public requests, but turn Funnel off with tailscale funnel --https=${exposed[0]} off`);
  else healed(db, ALARM);
}
