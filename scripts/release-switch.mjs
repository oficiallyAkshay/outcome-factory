#!/usr/bin/env node
// The release can be made by Shipsheet (release mode of outcome-factory/shipsheet, pinned in release.yml) or by this repository's
// own scripts (next-version.mjs and release-notes.mjs). The repository variable RELEASE_WITH picks: "old" runs the old scripts,
// anything else (or nothing) runs Shipsheet. One setting is the way back.
//   node scripts/release-switch.mjs which            prints "shipsheet" or "old"
//   node scripts/release-switch.mjs outcomes <repo> <version> [tag ...]
//        prints done=<ids> and cancelled=<ids> (for the Shipsheet step), read from Linear with LINEAR_API_KEY: the outcomes of the
//        notes the release before held and of the pull requests merged since it. No key: both empty, and the notes stay held.
//   node scripts/release-switch.mjs carry <repo> [tag ...]
//        rewrites held.json of the newest release in the shape Shipsheet reads, when it is not, so no held note is lost at the switch
//   node scripts/release-switch.mjs assets <repo>    turns each raw-file picture link of notes.json into a release asset link, uploads the files
//   node scripts/release-switch.mjs pack <repo>      packs notes.json and its pictures into notes/ for the npm package
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outcomeStates, outcomeOf } from './release-notes.mjs';
import { newestTag, mergedPulls, released, inHead } from './next-version.mjs';

export const which = (env = process.env) => (String(env.RELEASE_WITH ?? '').trim().toLowerCase() === 'old' ? 'old' : 'shipsheet');

// A held note of the old held.json ({ outcome, merged, entry }) in the shape Shipsheet reads ({ outcome, merged, from, kind, entry }).
// Nothing is dropped: every note comes out, with the same outcome, merge time and entry.
export const carryHeld = (held, repo) => (held ?? []).map(h => ({ outcome: h.outcome ?? null, merged: h.merged ?? '', from: h.from ?? repo, kind: h.kind ?? 'feature', entry: h.entry }));

// The outcome ids a release looks at: those of the held notes and of the merged pull requests' "Outcome:" lines.
export const outcomeIds = (held, bodies) => [...new Set([...(held ?? []).map(h => h.outcome), ...bodies.map(outcomeOf)].filter(Boolean))];

// The packed copy of the feed: each picture link of an entry becomes the release-download link of its own version, with the svg
// kept at notes/pictures/<tag>/<name>, which is where the installed engine reads it with no network.
export function packFeed(feed, repo) {
  const pictures = [];
  const entries = feed.entries.map(e => {
    if (!e.picture) return e;
    const name = basename(decodeURIComponent(new URL(e.picture).pathname)).replace(/[^\w.-]/g, '-'), tag = `v${e.version}`;
    pictures.push({ url: e.picture, tag, name });
    return { ...e, picture: `https://github.com/${repo}/releases/download/${tag}/${name}` };
  });
  return { feed: { entries }, pictures };
}

// A picture link that names a raw file of this repository or of its app repository (raw.githubusercontent.com/<repo>[-web]/<ref>/<path>)
// breaks when the file moves: each one becomes the asset link of its own release. Returns { feed, uploads: [{ src, ref, path, tag, name }] };
// a link that is no raw svg file of one of these repositories stays as it is.
export function assetizeFeed(feed, repo, sources = [repo, `${repo}-web`]) {
  const uploads = [];
  const entries = feed.entries.map(e => {
    const pic = e.picture && sources.find(r => e.picture.toLowerCase().startsWith(`https://raw.githubusercontent.com/${r}/`.toLowerCase()));
    if (!pic) return e;
    const [ref, ...parts] = e.picture.slice(`https://raw.githubusercontent.com/${pic}/`.length).split('/'), path = decodeURIComponent(parts.join('/'));
    if (!ref || !path.endsWith('.svg')) return e;
    const tag = `v${e.version}`, name = `note-${e.version}-${basename(path).replace(/[^\w.-]/g, '-')}`;
    uploads.push({ src: pic, ref, path, tag, name });
    return { ...e, picture: `https://github.com/${repo}/releases/download/${tag}/${name}` };
  });
  return { feed: { ...feed, entries }, uploads };
}

// The file of a picture, read from the commit that holds it, never only from the tag of the note's own version (that tag can come
// before the commit that adds the picture). Own repository: the named ref, then the checkout (the release commit), then the API.
// Another repository: the API at the named ref. `readers` lets a test replay each case with no network.
export function readPicture(u, repo, readers) {
  const tries = [];
  if (u.src.toLowerCase() === repo.toLowerCase()) tries.push(() => readers.git(u.ref, u.path), () => readers.git('HEAD', u.path));
  tries.push(() => readers.api(u.src, u.ref, u.path));
  for (const t of tries) { try { const svg = t(); if (svg && /<svg[\s/>]/i.test(svg.slice(0, 4096))) return svg; } catch { /* the next place */ } }
  throw new Error(`the picture ${u.path} of ${u.src} at ${u.ref} was found nowhere`);
}

const gh = a => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
const asset = (repo, tag, name) => {
  const dir = mkdtempSync(join(tmpdir(), 'rel-'));
  try { gh(['release', 'download', tag, '--repo', repo, '--pattern', name, '--dir', dir]); } catch { return null; }
  return JSON.parse(readFileSync(join(dir, name), 'utf8'));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, repo, ...rest] = process.argv.slice(2);
  if (cmd === 'which') console.log(which());
  else if (cmd === 'outcomes') {
    const tags = rest.slice(1), tag = newestTag(tags);
    let held = [], bodies = [];
    if (tag) {
      held = asset(repo, `v${tag}`, 'held.json')?.held ?? [];
      const { sha, since } = released(repo, tag, gh);
      bodies = mergedPulls(repo, since, gh, sha, inHead).map(p => p.body);
    }
    const refused = [], states = await outcomeStates(outcomeIds(held, bodies), { key: process.env.LINEAR_API_KEY, refused });
    const ids = s => Object.entries(states).filter(([, v]) => v === s).map(([k]) => k).join(',');
    const out = `done=${ids('done')}\ncancelled=${ids('cancelled')}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out); else process.stdout.write(out);
    if (refused.length) console.error(`::warning::the state of outcome ${[...new Set(refused)].join(', ')} could not be read: its notes stay held`);
  } else if (cmd === 'carry') {
    const tag = newestTag(rest);
    const held = tag ? asset(repo, `v${tag}`, 'held.json')?.held : null;
    if (!held) { console.log('no held notes to carry'); process.exit(0); }
    const carried = carryHeld(held, repo);
    if (JSON.stringify(carried) === JSON.stringify(held)) { console.log(`${held.length} held notes already in the shape Shipsheet reads`); process.exit(0); }
    const dir = mkdtempSync(join(tmpdir(), 'held-'));
    writeFileSync(join(dir, 'held.json'), `${JSON.stringify({ held: carried }, null, 1)}\n`);
    gh(['release', 'upload', `v${tag}`, join(dir, 'held.json'), '--repo', repo, '--clobber']);
    console.log(`${carried.length} held notes carried to Shipsheet's shape on v${tag}`);
  } else if (cmd === 'assets') {
    const { feed, uploads } = assetizeFeed(JSON.parse(readFileSync('notes.json', 'utf8')), repo);
    if (!uploads.length) { console.log('no raw picture link in notes.json'); process.exit(0); }
    const dir = mkdtempSync(join(tmpdir(), 'pics-'));
    for (const u of uploads) {
      const f = join(dir, u.name);
      writeFileSync(f, readPicture(u, repo, {
        git: (ref, path) => execFileSync('git', ['show', `${ref}:${path}`], { encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] }),
        api: (src, ref, path) => execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${src}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`], { encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] }),
      }));
      gh(['release', 'upload', u.tag, f, '--repo', repo, '--clobber']);
    }
    writeFileSync('notes.json', `${JSON.stringify(feed, null, 1)}\n`);
    gh(['release', 'upload', `v${JSON.parse(readFileSync('shipsheet.json', 'utf8')).version}`, 'notes.json', '--repo', repo, '--clobber']);
    console.log(`${uploads.length} raw picture links became release assets`);
  } else if (cmd === 'pack') {
    const { feed, pictures } = packFeed(JSON.parse(readFileSync('notes.json', 'utf8')), repo);
    mkdirSync('notes', { recursive: true });
    for (const p of pictures) {
      const svg = execFileSync('curl', ['-fsSL', '--max-time', '30', p.url], { encoding: 'utf8' });
      if (!/<svg[\s/>]/i.test(svg.slice(0, 4096))) throw new Error(`the picture ${p.name} is no svg`);
      mkdirSync(join('notes', 'pictures', p.tag), { recursive: true });
      writeFileSync(join('notes', 'pictures', p.tag, p.name), svg);
    }
    writeFileSync(join('notes', 'notes.json'), `${JSON.stringify(feed, null, 1)}\n`);
  } else { console.error('usage: release-switch.mjs which | outcomes <repo> <version> [tag ...] | carry <repo> [tag ...] | assets <repo> | pack <repo>'); process.exit(2); }
}
