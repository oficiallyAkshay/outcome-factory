#!/usr/bin/env node
// The kind of a pull request: one line "Kind: feature" or "Kind: fix" in its body (the pull request template holds both;
// keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work.
// The release reads it to set the version (scripts/next-version.mjs); the gate check fails a pull request without one.
// A feature also carries its note, in lines of the same body so the release finds it by pull request:
//   Note: <one line on the new power>
//   Motion: <a .gif, .mp4, .webm or .mov of it working: a path committed in the pull request, or a link>
// or, when the motion could not be made,
//   Still: <a .png, .jpg, .jpeg or .webp of it: a path or a link>
//   Motion failed: <the reason>
// The gate check fails a feature without them, or with a note that breaks the checked rules of docs/plain-writing.md
// (scripts/plain-note.mjs). A fix needs nothing.
// Usage (the gate check): PR_BODY="<body>" node scripts/pr-kind.mjs
import { pathToFileURL } from 'node:url';
import { noteFaults } from './plain-note.mjs';

export const KINDS = ['feature', 'fix'];
export const MOTION = /\.(gif|mp4|webm|mov)$/i;
export const STILL = /\.(png|jpe?g|webp)$/i;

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
  return { note: one('Note'), motion: one('Motion'), still: one('Still'), reason: one('Motion failed') };
}

// What a pull request's note lacks, in one sentence, or null when it needs nothing more (a fix, or a complete feature).
export function noteGap(body) {
  if (kindOf(body) !== 'feature') return null;
  const n = noteOf(body);
  if (!n.note) return 'This pull request is marked feature but has no note: add one line "Note: <the new power, in one line>".';
  const faults = noteFaults(n.note);
  if (faults.length) return `The note breaks the plain-writing guide (docs/plain-writing.md). ${faults.join(' ')}`;
  if (n.motion && MOTION.test(n.motion)) return null;
  if (n.still && STILL.test(n.still) && n.reason) return null;
  return 'This pull request is marked feature but has no motion: add "Motion: <a .gif, .mp4, .webm or .mov of the change working, committed under .github/notes/ or a link>", or, when the motion failed, "Still: <a .png, .jpg or .webp>" and "Motion failed: <the reason>".';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kind = kindOf(process.env.PR_BODY);
  if (!kind) {
    console.error('This pull request names no kind. Keep one line in its description: "Kind: feature" (it gives an app user or a developer using the public API more power) or "Kind: fix" (fixes and internal work).');
    process.exit(1);
  }
  const gap = noteGap(process.env.PR_BODY);
  if (gap) { console.error(gap); process.exit(1); }
  console.log(`kind: ${kind}`);
}
