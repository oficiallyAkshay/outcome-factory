#!/usr/bin/env node
// The Mac app's release is named `app`, and the pictures of What's new are its files (releases/download/app/<file>). If its
// tag is deleted, every such link answers 404 although the release is still there. On each engine release this puts the
// tag back: the release exists and the tag does not -> refs/tags/app on the commit being released (never an older commit:
// the first one was removed from history for private data). A release that became a draft (GitHub can do that when its tag
// is deleted) is published again as a pre-release after the tag is made. The tag there is left alone; no `app` release, no write.
// Then one ::warning:: names each card with no picture, and each picture link of the new feed and held notes is read: one ::warning:: names each file that does not load.
// Nothing here stops the release: a failure is a warning. gh is passed in, as in scripts/release-switch.mjs.
// Usage (the release workflow): node scripts/app-tag.mjs --repo <owner/name> --commit <sha> [--tag <name>] [notes.json held.json]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

export const APP = 'app';

// gh(args) returns its output and throws when gh fails. Returns { action: 'none' | 'kept' | 'tagged', published? }.
export function ensureAppTag({ repo, commit, gh, tag: TAG = APP }) {
  let release;
  try { release = JSON.parse(gh(['release', 'view', TAG, '--repo', repo, '--json', 'isDraft,tagName'])); }
  catch (e) { if (/not found/i.test(String(e?.stderr ?? '') + String(e?.message ?? ''))) return { action: 'none' }; throw e; }
  const refs = gh(['api', `repos/${repo}/git/matching-refs/tags/${TAG}`, '--jq', `.[] | select(.ref == "refs/tags/${TAG}") | .ref`]).trim();
  if (refs) return { action: 'kept' };
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('no full commit to tag');
  gh(['api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${TAG}`, '-f', `sha=${commit}`]);
  if (!release.isDraft) return { action: 'tagged', published: false };
  gh(['release', 'edit', TAG, '--repo', repo, '--draft=false', '--prerelease']);
  return { action: 'tagged', published: true };
}

// The picture links of a feed ({ entries }) and of held notes ({ held: [{ entry }] }).
export function pictureLinks(feed, held) {
  return [...(feed?.entries ?? []), ...(held?.held ?? []).map(h => h.entry)].map(e => e?.picture).filter(l => typeof l === 'string' && /^https:\/\//.test(l));
}

// One ::warning:: for each card of the feed and held notes that has no picture link at all.
export function cardsWithoutPicture(feed, held) {
  const cards = [...(feed?.entries ?? []), ...(held?.held ?? []).map(h => h?.entry)].filter(e => e && typeof e === 'object');
  return cards.filter(e => !(typeof e.picture === 'string' && /^https:\/\//.test(e.picture)))
    .map(e => `::warning::the What's new card ${e.title ? `"${e.title}"` : e.version ?? 'without a title'} has no picture`);
}

// status(url) -> the HTTP status (a thrown error counts as not loading). Returns one ::warning:: line for each link that does not load.
export async function brokenPictures(links, status) {
  const out = [];
  for (const link of [...new Set(links)]) {
    let ok = false;
    try { const s = await status(link); ok = s >= 200 && s < 300; } catch { ok = false; }
    if (!ok) out.push(`::warning::the picture ${basename(new URL(link).pathname)} of What's new does not load`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opt = name => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const repo = opt('--repo'), commit = opt('--commit'), TAG = opt('--tag') ?? APP; // --tag: a drill on a throwaway release
  if (!repo || !commit) { console.error('usage: app-tag.mjs --repo <owner/name> --commit <sha> [--tag <name>] [notes.json held.json]'); process.exit(2); }
  const gh = a => execFileSync('gh', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const r = ensureAppTag({ repo, commit, gh, tag: TAG });
    if (r.action === 'tagged') console.error(`the tag ${TAG} was missing: put back on the release commit${r.published ? ', and its release is published again as a pre-release' : ''}`);
  } catch (e) { console.error(`::warning::the tag ${TAG} could not be checked or put back: ${String(e.message).split('\n')[0]}`); }
  try {
    const read = f => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    const [feedFile = 'notes.json', heldFile = 'held.json'] = args;
    for (const l of cardsWithoutPicture(read(feedFile), read(heldFile))) console.error(l);
    const links = pictureLinks(read(feedFile), read(heldFile));
    const lines = await brokenPictures(links, async u => (await fetch(u, { method: 'HEAD', redirect: 'follow' })).status);
    for (const l of lines) console.error(l);
  } catch (e) { console.error(`::warning::the picture links could not be read: ${String(e.message).split('\n')[0]}`); }
}
