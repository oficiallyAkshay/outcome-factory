// Tools that update themselves (config `updaters`: one row per tool and machine, with the command that prints its installed
// version). A blocked agent whose question asks how a version of such a tool reaches its machine is not asked: its step waits for
// the next updater pass. The serve timer reads each waited version (checkReleases); when the read version reaches the wanted one,
// the run gets a 'release-wait' entry and goes on. A tool taken off the list ends its waits the same way, with no read version.
import { run as outboundRun, allowed } from '../adapters/outbound.mjs';
import { time } from './until.mjs';
import { isShortFault } from './error-kind.mjs';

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

// The installed version a row's command prints, or null when it prints none. A failed command rejects with its cause: the HTTP
// status its output names (`status`) and its last words, so the pass can tell a refusal from a short fault.
export async function readVersion(command, { timeout = 30_000, target = command.split(/\s+/)[0] } = {}) {
  try {
    const out = await outboundRun({ call: 'release-read', target, named: true }, '/bin/sh', ['-c', command], { timeout });
    return VERSION.exec(String(out))?.[1] ?? null;
  } catch (e) {
    const said = `${e?.err ?? ''}\n${e?.out ?? ''}`.trim(), status = Number(/\bHTTP[ /]*(?:\d\.\d )?([1-5]\d\d)\b/i.exec(said)?.[1]) || undefined;
    throw Object.assign(new Error(`${command.split(/\s+/)[0]} failed${status ? ` with HTTP ${status}` : ''}: ${(said || e.message).split('\n').pop().slice(0, 200)}`), { status, timedOut: e.timedOut || undefined, code: e.code });
  }
}

// A call the server refused (a 4xx that is no lost login and no rate limit): another try sends the same request.
const refused = e => { const s = Number(e?.status); return s >= 400 && s < 500 && s !== 401 && s !== 429; };

// One updater pass: each run that waits on a release reads its tool's version once. A match (or a row taken off the list) logs the
// 'release-wait' entry and marks the step due, so the controller resumes the run. read(command) is injected by tests.
export async function checkReleases(db, updaters = [], { read = readVersion } = {}) {
  const done = [];
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id), want = held?.output?.release;
    if (!want || want.read !== undefined || want.refused) continue;
    const row = (updaters ?? []).find(u => u.tool === want.tool && u.machine === want.machine);
    let got = null;
    if (row) {
      const key = `release-read:${r.id}`;
      try {
        try { got = await read(row.version); } catch (e) { if (!refused(e)) throw e; allowed({ db, call: 'release-read', target: row.version.split(/\s+/)[0] }, 'the one second try of a refused read'); got = await read(row.version); } // a refused call is tried once more, and the log says so
        db.clearAlarm(key);
      } catch (e) {
        if (!refused(e)) { if (!isShortFault(e)) db.alarm({ key, ticket: r.ticket, text: `the read of ${want.tool} on ${want.machine} failed: ${e?.message ?? e}` }); continue; } // a short fault: the next pass reads again
        // Refused twice: the wait stops with its cause and no pass reads it again.
        const text = `the read of ${want.tool} on ${want.machine} was refused twice and is not tried again: ${String(e?.message ?? e).slice(0, 300)}`;
        db.alarm({ key, ticket: r.ticket, text });
        db.setStep(r.id, held.id, 'waiting', { ...held.output, release: { ...want, refused: text } });
        continue;
      }
    }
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
