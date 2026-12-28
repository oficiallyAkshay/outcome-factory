// The machine that can run an npm setup (src/npm-run.mjs): it is on, a person can open a browser on it, and its npm is new enough.
// A leaf of the import graph: the card (src/npm-setup.mjs) and the runner both read it.
export const MIN_NPM = '11.10.0'; // the first npm that knows `npm trust` with the permission to publish

const num = v => String(v ?? '').split('.').map(n => parseInt(n, 10) || 0);
export const npmAtLeast = (have, need = MIN_NPM) => { const a = num(have), b = num(need); for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return true; };

// machines: [{ name, on, browser, npm, remote }]. A remote build machine never runs the setup. { machine } the first that can, or
// { none } the reason why none can, naming each machine and what it lacks.
export function pickMachine(machines = []) {
  const why = [];
  for (const m of machines) {
    if (m.remote) { why.push(`${m.name} is a remote build machine`); continue; }
    if (!m.on) { why.push(`${m.name} is off`); continue; }
    if (!m.browser) { why.push(`${m.name} has no browser a person can open`); continue; }
    if (!npmAtLeast(m.npm)) { why.push(`${m.name} has npm ${m.npm ?? 'unknown'}, and npm ${MIN_NPM} or newer is needed`); continue; }
    return { machine: m.name };
  }
  return { none: why.length ? `No machine can run the npm setup: ${why.join('; ')}.` : 'No machine can run the npm setup: none is listed.' };
}


// This machine as the picker reads it. A person can open a browser here when it is a Mac or has a display. An npm that cannot be read has no version.
export async function localMachine(cli, { name = process.env.OF_MACHINE || 'this machine', platform = process.platform, display = process.env.DISPLAY } = {}) {
  return { name, on: true, browser: platform === 'darwin' || !!display, npm: await cli.version().catch(() => null), remote: false };
}
