// Tools that update themselves (config `updaters`: one row per tool and machine, with the command that prints its installed
// version). A blocked agent whose question asks how a version of such a tool reaches its machine is not asked: its step waits for
// the next updater pass. The serve timer reads each waited version (checkReleases); when the read version reaches the wanted one,
// the run gets a 'release-wait' entry and goes on. A tool taken off the list ends its waits the same way, with no read version.
import { execFile } from 'node:child_process';
import { time } from './until.mjs';

export const RELEASE_READ_MINUTES = 5;
const VERSION = /\bv?(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/;
// The question asks how a version gets onto a machine, not whether to make it (a question of money or security is always asked).
const REACH = /\b(?:reach|arriv|install|updat|upgrad|land|deploy|roll|get|bring|put|ship)\w*/i;
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The updater row and version a blocked question waits for, or null when it asks something else.
export function releaseAsk(q, updaters = []) {
  if (!updaters?.length || ['money', 'security', 'client data'].includes(q?.class)) return null;
  const text = [q?.text, q?.body].filter(s => typeof s === 'string').join('\n');
  if (!REACH.test(text)) return null;
  for (const u of updaters) {
    const named = new RegExp(`(?<![\\w-])${esc(u.tool)}(?![\\w-])(?:\\s*(?:version\\s*|@|v)?\\s*(\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?))?`, 'i').exec(text);
    if (!named) continue;
    const rows = updaters.filter(x => x.tool === u.tool);
    const row = rows.find(x => new RegExp(`(?<![\\w-])${esc(x.machine)}(?![\\w-])`, 'i').test(text)) ?? (rows.length === 1 ? u : null);
    const version = named[1] ?? VERSION.exec(text)?.[1];
    if (row && version) return { tool: row.tool, machine: row.machine, version };
  }
  return null;
}

// -1, 0 or 1: a against b, by the numbers of major.minor.patch (a pre-release counts below its release).
export function compareVersions(a, b) {
  const p = v => { const [n, pre] = String(v).replace(/^v/, '').split('-'); return [...n.split('.').map(Number), pre ? 0 : 1]; };
  const x = p(a), y = p(b);
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

// The installed version a row's command prints, or null when it fails or prints none.
export function readVersion(command, { timeout = 30_000 } = {}) {
  return new Promise(ok => execFile('/bin/sh', ['-c', command], { timeout }, (e, out) => ok(e ? null : VERSION.exec(String(out))?.[1] ?? null)));
}

// One updater pass: each run that waits on a release reads its tool's version once. A match (or a row taken off the list) logs the
// 'release-wait' entry and marks the step due, so the controller resumes the run. read(command) is injected by tests.
export async function checkReleases(db, updaters = [], { read = readVersion } = {}) {
  const done = [];
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id), want = held?.output?.release;
    if (!want || want.read !== undefined) continue;
    const row = (updaters ?? []).find(u => u.tool === want.tool && u.machine === want.machine);
    const got = row ? await read(row.version) : null;
    if (row && !(got && compareVersions(got, want.version) >= 0)) continue;
    if (db.run(r.id)?.state !== 'waiting') continue; // claimed while the command ran
    const version = row ? got : null;
    db.addEntry({ ticket: r.ticket, kind: 'release-wait', key: `release-wait:${r.id}:${held.id}`, body: { run: r.id, tool: want.tool, machine: want.machine, wanted: want.version, read: version, ...(row ? {} : { text: `${want.tool} on ${want.machine} is no longer in the updaters list: the run goes on without it` }) } });
    db.setStep(r.id, held.id, 'waiting', { ...held.output, release: { ...want, read: version }, retryAt: db.now(), until: time(db.now()) });
    done.push({ run: r.id, ticket: r.ticket, read: version });
  }
  return done;
}

// The instruction the resumed agent reads.
export const releaseCame = ({ tool, machine, version, read }) => (read
  ? `${tool} ${read} is now installed on ${machine} by its updater (you asked how ${version} reaches it). Go on with the work.`
  : `${tool} on ${machine} is no longer a tool that updates itself in the config, so no updater pass brings ${version}. Go on, or ask again.`);
