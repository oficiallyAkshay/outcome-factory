#!/usr/bin/env node
// The notes of a release, and the one notes feed the app and the website read. At release, the note of each feature pull
// request merged since the newest release tag (scripts/pr-kind.mjs: Title, Note, Picture and Steps), in this
// repository and the app's, is stamped with the new version. The notes go at the top of the GitHub release, under their
// version, above the generated list; the feed (schemas/notes.json, newest first) is a release asset, notes.json, so
// releases/latest/download/notes.json always serves it. Each release carries the feed of the release before it over, with
// its own notes on top; a patch release (no feature) adds nothing. A picture committed in a pull request is uploaded as an
// asset of the release and the feed links that asset: the picture files live in releases, never in the feed's git.
// Each entry is { version, date, title, sentence, picture, steps }, with no audience: a change only a developer feels has no
// note ("No note:") and gets only its changelog entry, a file in docs/changes/. The picture is the drawn .svg (or, on a note whose motion failed, its
// still); a motion is no picture, as a picture never moves. The steps are the in-app walkthrough. An entry of the feed before
// is carried, then rewritten by scripts/note-rewrites.json: a rewrite keyed
// by an entry's version and old line (or, once applied, its sentence or title) gives it a title and sentence (and may give it a picture and steps), or drops it (a repeat, a note about the notes or the
// changelog, a change only a developer feels). A new app note recorded with no title takes one from a rewrite keyed by its app
// pull request number; one with neither is left out of the feed with a warning (warning) on the release run, so the
// release still publishes. A rewrite's picture is a committed .svg (the benchmark drawings in docs/design/illustrations/): the
// release that applies it uploads it as an asset and links it, and later releases carry that link. Every entry has a title (schemas/notes.json): an untitled
// entry carried from the feed before stops the release.
// The app repository is private: on each merged feature its workflow records the note here as an annotated tag, the ref
// refs/app-notes/<merged at>-<number> (merged at as 20261211T031254Z), whose message holds the same lines (a motion as a link).
// Usage (the release workflow): LINEAR_API_KEY=<read-only key> node scripts/release-notes.mjs --repo <owner/name> --version <x.y.z> [tag ...]
//   writes release-notes.md, notes.json, held.json and notes-assets/ (the files to upload) in the working folder.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { kindOf, noteOf, PICTURE, STILL, OUTCOME } from './pr-kind.mjs';
import { inHead, mergedPulls, newestTag, released } from './next-version.mjs';
import { validate } from '../src/schema.mjs';

export const FEED = 'notes.json';
export const HELD = 'held.json';
export const REWRITES = JSON.parse(readFileSync(new URL('./note-rewrites.json', import.meta.url), 'utf8')).rewrites;
const LINK = /^https:\/\//;

// The feed entry of one merged pull request ({ number, merged_at, body }), or null when it is no feature or has no note.
// from: 'engine' or 'app' (an app note's picture is a link: its files are not here). asset: { path, name } when a file
// committed here must be uploaded for the entry's link.
export function noteEntry(pr, { version, date, from, download }) {
  if (kindOf(pr.body) !== 'feature') return null;
  const n = noteOf(pr.body);
  if (!n.note) return null;
  const pick = n.picture && PICTURE.test(n.picture) ? n.picture : n.still && STILL.test(n.still) && n.reason ? n.still : null;
  let picture = null, asset = null;
  if (pick && LINK.test(pick)) picture = pick;
  else if (pick && from === 'engine') {
    const name = `note-${pr.number}-${basename(pick).replace(/[^\w.-]/g, '-')}`;
    asset = { path: pick.replace(/^\.?\//, ''), name };
    picture = `${download}/${name}`;
  }
  const entry = { version, date, ...(n.title && { title: n.title }), sentence: n.note, ...(picture && { picture }) };
  return { entry, asset, number: pr.number, merged: pr.merged_at, outcome: outcomeOf(pr.body) };
}
// The outcome a feature's ticket belongs to, from its "Outcome: <id>" line (the engine writes it on a feature whose ticket sits
// under an outcome other than the standing fix outcome), or null: a note with no outcome is announced at merge.
export function outcomeOf(body) {
  const v = [...String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').matchAll(/^[ \t]*Outcome:[ \t]*(\S+)[ \t]*\r?$/gim)].map(m => m[1]);
  return v.length === 1 && OUTCOME.test(v[0]) ? v[0] : null;
}

// The release text and the new feed. pulls and appPulls: the pull requests merged since the newest tag. feed: the feed of
// the release before (null for none). exists(path): whether a committed file is in this checkout.
// A title or line the feed already holds keeps only its oldest entry, the release that shipped it (v0.8.0 and v0.10.0
// repeated one).
const same = (a, b) => a.sentence === b.sentence || (a.title && b.title && a.title.toLowerCase() === b.title.toLowerCase());
const once = entries => entries.filter((e, i) => !entries.slice(i + 1).some(o => same(o, e)));
// An entry after its rewrite (null when the rewrite drops it). rewrites: [{ version | app, line, title?, sentence?, picture?,
// steps?, drop? }]: a carried entry is keyed by its version, a new app note (its version not yet known) by its app pull
// request number. A carried entry a release already rewrote holds the rewrite's sentence or title, not its old line, so it
// matches on any of the three, and a carried app note matches its app rewrite the same way: a later edit to a rewrite (a
// picture, steps, a drop) still reaches it. A drop keeps the title it gave for that match. A picture here is a committed
// path; buildRelease uploads it and links the asset, on every release that carries the entry.
const lower = s => s?.toLowerCase();
export function rewritten(e, rewrites = REWRITES, app = null) {
  const r = rewrites.find(w => (app === null ? (w.app === undefined ? w.version === e.version : w.version === undefined) : w.app === app)
    && (w.line === e.sentence || (w.sentence && w.sentence === e.sentence) || (w.title && lower(w.title) === lower(e.title))));
  if (!r) return e;
  if (r.drop) return null;
  return { ...e, ...(r.title && { title: r.title }), ...(r.sentence && { sentence: r.sentence }), ...(r.picture && { picture: r.picture }),
    ...(r.steps && { steps: r.steps }) };
}
// A note whose outcome is still open is held: it ships with its code but is announced only in the first release after its
// outcome is done (a cancelled outcome drops it). held: the notes the release before held ({ outcome, merged, entry }, from its
// held.json asset); states: outcome id -> 'done', 'cancelled' or 'open', missing when it could not be read (held, with a warning).
export function buildRelease({ repo, version, date, pulls = [], appPulls = [], feed = null, exists = () => true, rewrites = REWRITES, held = [], states = {} }) {
  const download = `https://github.com/${repo}/releases/download/v${version}`, drawn = [], skipped = [];
  // A picture a rewrite set (a committed path) becomes an asset of this release, on a patch release too; a missing file, none.
  const linked = e => {
    if (!e?.picture || LINK.test(e.picture)) return e;
    const path = e.picture.replace(/^\.?\//, ''), out = { ...e };
    if (!exists(path)) { delete out.picture; return out; }
    const name = `note-${e.version}-${basename(path).replace(/[^\w.-]/g, '-')}`;
    drawn.push({ path, name });
    return { ...out, picture: `${download}/${name}` };
  };
  const before = { entries: once((feed?.entries ?? []).map(e => rewritten(e, rewrites)).filter(Boolean)).map(linked) };
  const patch = !/^\d+\.\d+\.0$/.test(version); // a patch release has no feature: it announces only held notes whose outcome is now done
  const made = patch ? [] : [...pulls.map(p => noteEntry(p, { version, date, from: 'engine', download })),
    ...appPulls.map(p => {
      const m = noteEntry(p, { version, date, from: 'app', download }), entry = m && linked(rewritten(m.entry, rewrites, p.number));
      if (entry && !entry.title) { skipped.push(p.number); return null; }
      return entry && { ...m, entry };
    })].filter(Boolean);
  const missing = [];
  for (const m of made) if (m.asset && !exists(m.asset.path)) { m.asset = null; delete m.entry.picture; missing.push(m.number); }
  // A new note with no picture link is refused by the command, so a blank What's new card never reaches the feed.
  const unpictured = made.filter(m => !m.entry.picture).map(m => m.number ?? m.entry.title);
  // A held note keeps its picture link (its asset went up with the release that held it) and takes the version that announces it.
  const keep = [], dropped = [], unread = new Set(), now = [];
  for (const m of [...held.map(h => ({ ...h, entry: { ...h.entry, version, date } })), ...made]) {
    const state = m.outcome ? states[m.outcome] : 'done';
    if (state === 'done') now.push(m);
    else if (state === 'cancelled') dropped.push({ outcome: m.outcome, title: m.entry.title });
    else { if (!state) unread.add(m.outcome); const { version: _v, date: _d, ...entry } = m.entry; keep.push({ outcome: m.outcome, merged: m.merged, entry }); }
  }
  now.sort((a, b) => String(b.merged).localeCompare(String(a.merged)));
  const entries = now.map(m => m.entry);
  const shown = e => `- ${e.title ? `**${e.title}.** ` : ''}${e.sentence}${e.picture ? ` [Picture](${e.picture})` : ''}`;
  const text = entries.length ? `## What's new in v${version}\n\n${entries.map(shown).join('\n')}\n` : '';
  return { text, feed: { entries: once([...entries, ...before.entries]) }, assets: [...made.map(m => m.asset).filter(Boolean), ...drawn], skipped,
    held: keep, dropped, unread: [...unread], missing, unpictured };
}
// The warnings of the held notes: a cancelled outcome's dropped note (named by its outcome and title), and an outcome whose state
// could not be read (its notes stay held). Ids and titles only: the release log is public.
export const heldWarning = ({ dropped = [], unread = [] }) => [
  ...dropped.map(d => `::warning::outcome ${d.outcome} was cancelled: its note "${d.title ?? ''}" is dropped`),
  ...unread.map(id => `::warning::the state of outcome ${id} could not be read: its notes stay held`)].join('\n');

// The state of each outcome ('done', 'cancelled' or 'open'), read from Linear with a read-only key; an outcome it cannot read is
// left out. No key: not read, left out and held, no failure. A failed request or an unknown id: left out and held; the command exits non-zero after its files are written. The key and the response stay out of the log.
// An outcome it could not read (a refused key, a failed request) is also pushed to `refused`, so the command can fail the step.
export async function outcomeStates(ids, { key, fetch = globalThis.fetch, refused = [] } = {}) {
  const states = {};
  if (!key) return states; // no key set: a skipped read, the notes stay held (writeRelease says so once)
  for (const id of new Set(ids)) {
    try {
      const r = await fetch('https://api.linear.app/graphql', { method: 'POST', headers: { 'content-type': 'application/json', authorization: key },
        body: JSON.stringify({ query: 'query($id: String!) { issue(id: $id) { state { type } } }', variables: { id } }), signal: AbortSignal.timeout(20000) });
      const type = r.ok ? (await r.json())?.data?.issue?.state?.type : null;
      if (type) states[id] = type === 'completed' ? 'done' : ['canceled', 'duplicate'].includes(type) ? 'cancelled' : 'open';
      else if (!r.ok) refused.push(id);
    } catch { refused.push(id); /* left out: held */ }
  }
  return states;
}
// The warning for a note whose committed picture the checkout lacks (its pull request numbers): the note is published without it.
export const missingWarning = missing => missing.map(n => `::warning::pull request ${n} names a committed picture that this checkout lacks: its note is published with no picture`).join('\n');
// The warning for the app notes left out (their app pull request numbers), a GitHub Actions annotation; '' for none.
export const unpicturedText = ids => `a note with no picture is refused: ${ids.join(', ')}. Commit a drawn .svg under .github/notes/, or give the change no note.`;
export const warning = skipped => skipped.map(n => `::warning::app pull request ${n} has a note with no title and no rewrite in scripts/note-rewrites.json: left out of the feed`).join('\n');

// The app's feature notes recorded after a time (ISO), as pull requests. refs: [{ ref, sha }]; message(sha): the tag's message.
const isoOf = t => t.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z');
export function appNotes(refs, since, message) {
  const after = new Date(since).toISOString().replace(/\.\d+/, '');
  const pulls = [];
  for (const { ref, sha } of refs) {
    const m = /^refs\/app-notes\/(\d{8}T\d{6}Z)-(\d+)$/.exec(String(ref).trim());
    if (m && isoOf(m[1]) > after) pulls.push({ number: Number(m[2]), merged_at: isoOf(m[1]), body: `Kind: feature\n${message(sha)}` });
  }
  return pulls;
}


// The package holds the feed and the svg of every entry in it (notes/notes.json, notes/pictures/<tag>/<name>), so a fresh install
// answers What's new with no network. pictureAt(link, repo): { tag, name } of a picture link of this repository's releases, or null.
export const PACKED = 'notes', PACKED_PICTURES = join('notes', 'pictures');
export function pictureAt(link, repo) {
  const m = typeof link === 'string' ? link.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/) : null;
  if (!m || m[1].toLowerCase() !== String(repo).toLowerCase() || !/^[\w.-]{1,64}$/.test(m[2]) || !/^[\w.-]{1,200}\.svg$/.test(m[3])) return null;
  return { tag: m[2], name: m[3] };
}
// The svg text of each entry's picture: a file of this release from its checkout (assets), any other from its release link
// (readLink(tag, name) returns the text). An entry with no picture, a link that is no svg of this repository's releases, or a file
// that cannot be read or is no svg throws an error that names the note, so the release stops before anything is published.
export function packedPictures(entries, { repo, version, assets = [], readLocal = p => readFileSync(p, 'utf8'), readLink }) {
  const out = [], seen = new Set();
  for (const e of entries) {
    const label = `the note "${e.title ?? e.sentence}" (v${e.version})`;
    if (!e.picture) throw new Error(`${label} has no picture`);
    const at = pictureAt(e.picture, repo);
    if (!at) throw new Error(`${label} links a picture that is no .svg file of this repository's releases`);
    const key = `${at.tag}/${at.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let svg;
    try {
      const asset = at.tag === `v${version}` ? assets.find(a => a.name === at.name) : null;
      svg = asset ? readLocal(asset.path) : readLink(at.tag, at.name);
    } catch (err) { throw new Error(`${label}: its picture ${key} could not be read: ${String(err?.message ?? err).split('\n')[0]}`); }
    if (!/<svg[\s/>]/i.test(String(svg).slice(0, 4096))) throw new Error(`${label}: its picture ${key} is no svg`);
    out.push({ ...at, svg: String(svg) });
  }
  return out;
}

// One file of a release of the repository, read with gh (a refused or missing file throws).
export const readReleaseFile = repo => (tag, name) => {
  const dir = mkdtempSync(join(tmpdir(), 'pic-'));
  execFileSync('gh', ['release', 'download', tag, '--repo', repo, '--pattern', name, '--dir', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  return readFileSync(join(dir, name), 'utf8');
};

// The release step: writes the notes files in the current folder, and returns 1 (after the files are written) when an outcome's state could not be read.
export async function writeRelease({ repo, version, pulls, appPulls, feed, held }, { key, fetch = globalThis.fetch, readLink = readReleaseFile(repo) } = {}) {
  const date = new Date().toISOString().slice(0, 10);
  const outcomes = [...held.map(h => h.outcome), ...[...pulls, ...appPulls].map(p => kindOf(p.body) === 'feature' ? outcomeOf(p.body) : null)].filter(Boolean);
  const refused = [], states = await outcomeStates(outcomes, { key, fetch, refused });
  if (!key && outcomes.length) console.error('no Linear key is set: outcome states are not read, held notes stay held');
  const r = buildRelease({ repo, version, date, pulls, appPulls, feed, exists: existsSync, held, states });
  if (r.skipped?.length) console.error(warning(r.skipped));
  if (r.missing.length) console.error(missingWarning(r.missing));
  if (r.unpictured.length) { console.error(unpicturedText(r.unpictured)); process.exit(1); }
  if (r.dropped.length || r.unread.length) console.error(heldWarning(r));
  const errors = validate('notes', r.feed);
  if (errors.length) { console.error(`the notes feed does not fit schemas/notes.json:\n${errors.map(e => `  ${e.path}: ${e.message}`).join('\n')}`); process.exit(1); }
  let packed;
  try { packed = packedPictures(r.feed.entries, { repo, version, assets: r.assets, readLink }); }
  catch (e) { console.error(`::error::${e.message}`); process.exit(1); } // before any file is written: the release stops here
  writeFileSync('release-notes.md', r.text);
  mkdirSync(PACKED, { recursive: true });
  for (const p of packed) { mkdirSync(join(PACKED_PICTURES, p.tag), { recursive: true }); writeFileSync(join(PACKED_PICTURES, p.tag, p.name), p.svg); }
  writeFileSync(join(PACKED, FEED), `${JSON.stringify(r.feed, null, 1)}\n`);
  writeFileSync(FEED, `${JSON.stringify(r.feed, null, 1)}\n`);
  writeFileSync(HELD, `${JSON.stringify({ held: r.held }, null, 1)}\n`);
  mkdirSync('notes-assets', { recursive: true });
  for (const a of r.assets) copyFileSync(a.path, join('notes-assets', a.name));
  console.error(`notes for v${version}: ${r.feed.entries.length - (feed?.entries?.length ?? 0)} new, ${r.feed.entries.length} in the feed, ${r.held.length} held for their outcome`);
  if (refused.length) { console.error(`::error::the state of outcome ${[...new Set(refused)].join(', ')} could not be read from Linear (key missing or refused): its notes stay held`); return 1; }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opt = name => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const repo = opt('--repo'), version = opt('--version');
  if (!repo || !version) { console.error('usage: release-notes.mjs --repo <owner/name> --version <x.y.z> [tag ...]'); process.exit(2); }
  const gh = a => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
  const tag = newestTag(args);
  let feed = null, pulls = [], appPulls = [], held = [];
  if (tag) {
    // The feed of the release before: a release with no feed asset (made before feeds) starts it; a failed read stops the release.
    const assets = JSON.parse(gh(['release', 'view', `v${tag}`, '--repo', repo, '--json', 'assets'])).assets.map(a => a.name);
    const asset = name => {
      if (!assets.includes(name)) return null;
      const dir = mkdtempSync(join(tmpdir(), 'feed-'));
      gh(['release', 'download', `v${tag}`, '--repo', repo, '--pattern', name, '--dir', dir]);
      return JSON.parse(readFileSync(join(dir, name), 'utf8'));
    };
    feed = asset(FEED);
    held = asset(HELD)?.held ?? []; // the notes the release before held for their outcome
    const { sha, since } = released(repo, tag, gh);
    pulls = mergedPulls(repo, since, gh, sha, inHead);
    const refs = gh(['api', '--paginate', `repos/${repo}/git/matching-refs/app-notes/`, '--jq', '.[] | select(.object.type == "tag") | [.ref, .object.sha] | @tsv'])
      .split('\n').filter(Boolean).map(l => { const [ref, sha] = l.split('\t'); return { ref, sha }; });
    appPulls = appNotes(refs, since, sha => gh(['api', `repos/${repo}/git/tags/${sha}`, '--jq', '.message']));
  }
  process.exitCode = await writeRelease({ repo, version, pulls, appPulls, feed, held }, { key: process.env.LINEAR_API_KEY });
}
