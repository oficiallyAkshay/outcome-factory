#!/usr/bin/env node
// The kind of a pull request: one line "Kind: feature" or "Kind: fix" in its body (the pull request template holds both;
// keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work.
// The release reads it to set the version (scripts/next-version.mjs); the gate check fails a pull request without one.
// A feature also carries its note, in lines of the same body so the release finds it by pull request:
//   Title: <2 to 6 words on what the user can now do>
//   Note: <one sentence on what the user can now do>
//   Motion: <a .gif, .mp4, .webm or .mov of it working: a path committed in the pull request, or a link>
// or, when the motion could not be made,
//   Still: <a .png, .jpg, .jpeg or .webp of it: a path or a link>
//   Motion failed: <the reason>
// or, in place of either, the drawn picture and the walkthrough the notes feed carries (docs/design/illustrations.md):
//   Picture: <a drawn .svg, no motion: a path committed under .github/notes/ or a link>
//   Steps: <the walkthrough as one JSON list of {"target", "text", "until"?}: the control a step marks, what the step
//          says, and the action that moves it on>
// The gate check fails a feature without them, or with a title or note that breaks the checked rules of
// docs/plain-writing.md (scripts/plain-note.mjs), such as a title the notes feed already holds. A feature only a developer
// feels gives no note: one line "No note: <why>" in place of all of them (it stays in docs/changelog.md). A fix needs nothing.
// Usage (the gate check): PR_BODY="<body>" [NOTES_FEED=<the latest notes.json>] node scripts/pr-kind.mjs
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { noteFaults, titleFaults } from './plain-note.mjs';

export const KINDS = ['feature', 'fix'];
export const MOTION = /\.(gif|mp4|webm|mov)$/i;
export const STILL = /\.(png|jpe?g|webp)$/i;
export const PICTURE = /\.svg$/i;

// The walkthrough steps of a "Steps:" value, each { target, text, until? }, or null when it is no such non-empty JSON list.
const said = v => typeof v === 'string' && v.trim() !== '';
export function stepsOf(value) {
  let list;
  try { list = JSON.parse(value); } catch { return null; }
  const ok = s => s && typeof s === 'object' && !Array.isArray(s) && said(s.target) && said(s.text) && (s.until === undefined || said(s.until))
    && Object.keys(s).every(k => ['target', 'text', 'until'].includes(k));
  return Array.isArray(list) && list.length && list.every(ok) ? list.map(({ target, text, until }) => ({ target, text, ...(until && { until }) })) : null;
}

// 'feature', 'fix', or null when the body names none or both.
export function kindOf(body) {
  const named = new Set([...String(body ?? '').matchAll(/^[ \t]*Kind:[ \t]*(feature|fix)[ \t]*\r?$/gim)].map(m => m[1].toLowerCase()));
  return named.size === 1 ? [...named][0] : null;
}

// Every value of a "<label>: <value>" line outside an HTML comment (the template's guide), trimmed; an empty value is no value.
const values = (body, label) => [...String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').matchAll(new RegExp(`^[ \\t]*${label}:[ \\t]*(.*?)[ \\t]*\\r?$`, 'gim'))].map(m => m[1]).filter(Boolean);

// The note of a pull request: each part, or null for a part that is missing or given twice.
export function noteOf(body) {
  const one = label => { const v = values(body, label); return v.length === 1 ? v[0] : null; };
  return { title: one('Title'), note: one('Note'), motion: one('Motion'), still: one('Still'), reason: one('Motion failed'), picture: one('Picture'), steps: one('Steps'), none: one('No note') };
}

// What a pull request's note lacks, in one sentence, or null when it needs nothing more (a fix, a feature only a developer
// feels, or a complete feature). taken: the titles already in the notes feed.
export function noteGap(body, { taken = [] } = {}) {
  if (kindOf(body) !== 'feature') return null;
  const n = noteOf(body);
  if (n.none && !n.note && !n.title) return null;
  if (!n.note) return 'This pull request is marked feature but has no note: add one line "Title: <2 to 6 words>" and one line "Note: <one sentence on what the user can now do>", or "No note: <why>" for a change only a developer feels.';
  const faults = [...titleFaults(n.title, taken), ...noteFaults(n.note)];
  if (faults.length) return `The note breaks the plain-writing guide (docs/plain-writing.md). ${faults.join(' ')}`;
  if (n.picture || n.steps) {
    if (!n.picture || !PICTURE.test(n.picture)) return 'This feature\'s picture is no drawn .svg: add "Picture: <a .svg, committed under .github/notes/ or a link>" beside its "Steps:" (docs/design/illustrations.md).';
    if (!n.steps || !stepsOf(n.steps)) return 'This feature\'s walkthrough is no list of steps: add one line "Steps: [{"target": "<the control>", "text": "<what the step says>", "until": "<the action that moves it on, optional>"}]" beside its "Picture:".';
    return null;
  }
  if (n.motion && MOTION.test(n.motion)) return null;
  if (n.still && STILL.test(n.still) && n.reason) return null;
  return 'This pull request is marked feature but has no motion: add "Motion: <a .gif, .mp4, .webm or .mov of the change working, committed under .github/notes/ or a link>", or, when the motion failed, "Still: <a .png, .jpg or .webp>" and "Motion failed: <the reason>", or a drawn "Picture: <a .svg>" with its walkthrough "Steps: [...]".';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kind = kindOf(process.env.PR_BODY);
  if (!kind) {
    console.error('This pull request names no kind. Keep one line in its description: "Kind: feature" (it gives an app user or a developer using the public API more power) or "Kind: fix" (fixes and internal work).');
    process.exit(1);
  }
  const feed = process.env.NOTES_FEED && existsSync(process.env.NOTES_FEED) ? JSON.parse(readFileSync(process.env.NOTES_FEED, 'utf8')) : null;
  const gap = noteGap(process.env.PR_BODY, { taken: (feed?.entries ?? []).map(e => e.title).filter(Boolean) });
  if (gap) { console.error(gap); process.exit(1); }
  console.log(`kind: ${kind}`);
}
