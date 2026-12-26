#!/usr/bin/env node
// The kind of a pull request: one line "Kind: feature" or "Kind: fix" in its body (the pull request template holds both;
// keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work.
// The release reads it to set the version (scripts/next-version.mjs); the gate check fails a pull request without one.
// A feature also carries its note, in lines of the same body so the release finds it by pull request:
//   Title: <2 to 6 words on what the user can now do>
//   Note: <one sentence on what the user can now do>
//   Picture: <a drawn .svg of it, no motion: a path committed under .github/notes/ or a link>
//   Steps: <the walkthrough as one JSON list of {"target", "text", "until"?}: the control a step marks, what the step
//          says, and the action that moves it on; or "none, <where the control is>" for a control outside the app window>
// (docs/design/illustrations.md). No motion or still is asked for. The note check (scripts/note-check.mjs) then draws the
// note on the What's new page and holds it to the guide's checks.
// The gate check fails a feature without them, or with a title or note that breaks the checked rules of
// docs/plain-writing.md (scripts/plain-note.mjs), such as a title the notes feed already holds. A feature only a developer
// feels gives no note: one line "No note: <why>" in place of all of them (its only record is its changelog entry, a file in docs/changes/). A fix needs nothing.
// Usage (the gate check): PR_BODY="<body>" [NOTES_FEED=<the latest notes.json>] node scripts/pr-kind.mjs
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noteFaults, titleFaults } from './plain-note.mjs';

export const KINDS = ['feature', 'fix'];
export const STILL = /\.(png|jpe?g|webp)$/i;
export const PICTURE = /\.svg$/i;
// The id of the outcome a feature's note waits for ("Outcome: <id>"), a tracker key such as T-12 (scripts/release-notes.mjs).
export const OUTCOME = /^[A-Z][A-Z0-9]*-\d+$/;

// The walkthrough steps of a "Steps:" value, each { target, text, until? }, or null when it is no such non-empty JSON list.
const said = v => typeof v === 'string' && v.trim() !== '';
export function stepsOf(value) {
  let list;
  try { list = JSON.parse(value); } catch { return null; }
  const ok = s => s && typeof s === 'object' && !Array.isArray(s) && said(s.target) && said(s.text) && (s.until === undefined || said(s.until))
    && Object.keys(s).every(k => ['target', 'text', 'until'].includes(k));
  return Array.isArray(list) && list.length && list.every(ok) ? list.map(({ target, text, until }) => ({ target, text, ...(until && { until }) })) : null;
}

// A control outside the app window (the menu bar) has no step to mark. Its note says "Steps: none, <where the control is>".
// The place of such a value, or null for any other value (a plain "none" with no place is no place).
export function noStepsPlace(value) {
  const m = /^none[ \t]*,[ \t]*(.+?)[ \t]*$/i.exec(String(value ?? ''));
  return m ? m[1] : null;
}
// Whether the note's sentence says where the control is: it holds a word of the place (not a filler word).
const FILLER = new Set(['the', 'in', 'on', 'of', 'a', 'an', 'at', 'from', 'to', 'and', 'its', 'it', 'is', 'app']);
export function saysPlace(sentence, place) {
  const text = String(sentence ?? '').toLowerCase();
  return String(place ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !FILLER.has(w)).some(w => text.includes(w));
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
export function noteGap(body, { taken = [], checkSteps = false } = {}) {
  if (kindOf(body) !== 'feature') return null;
  const n = noteOf(body);
  if (n.none && !n.note && !n.title) return null;
  if (!n.note) return 'This pull request is marked feature but has no note: add one line "Title: <2 to 6 words>" and one line "Note: <one sentence on what the user can now do>", or "No note: <why>" for a change only a developer feels.';
  const faults = [...titleFaults(n.title, taken), ...noteFaults(n.note)];
  if (faults.length) return `The note breaks the plain-writing guide (docs/plain-writing.md). ${faults.join(' ')}`;
  if (!n.picture || !PICTURE.test(n.picture)) return 'This feature\'s note has no drawn picture: add "Picture: <a .svg, committed under .github/notes/ or a link>" (docs/design/illustrations.md). No motion or still is needed.';
  const place = noStepsPlace(n.steps);
  if (place) return saysPlace(n.note, place) ? null : `This feature's note says its control is "${place}" but its sentence does not say where the control is: name the place in the note.`;
  const steps = n.steps && stepsOf(n.steps);
  if (!steps) return 'This feature\'s note has no walkthrough: add one line "Steps: [{"target": "<the control>", "text": "<what the step says>", "until": "<the action that moves it on, optional>"}]" beside its "Picture:". A control outside the app window (the menu bar) has no step to mark: write "Steps: none, <where the control is>" and say the place in the note.';
  return (checkSteps ? stepFaults(steps)[0] : null) ?? unreported(steps);
}

// True when a step's text asks the user to do something: one of the asks anywhere in it, as a whole word or phrase in any
// case ("Hover a card and pick S", "then Tap Send", "Turn on"), or a key combination (Cmd+Z, Cmd-drag, ⌘Z).
// The list of actions is a file of the engine's own install (package.json "files"): one that is missing is an engine fault with its own cause code.
// On the gate, HEAD_DIR holds the pull request's files: the list of actions and the app's controls are read from there when it
// holds them, so a pull request that lists its own new control and marks it in a step is judged by the list it brings (the
// checks themselves stay the base's). Elsewhere the engine's own copy is read.
export const designFile = name => {
  const own = process.env.HEAD_DIR && join(process.env.HEAD_DIR, 'docs/design', name);
  return readFileSync(own && existsSync(own) ? own : new URL(`../docs/design/${name}`, import.meta.url), 'utf8');
};
const actionsList = () => {
  try { return JSON.parse(designFile('app-actions.json')); } catch (e) {
    throw e?.code === 'ENOENT' ? Object.assign(e, { faultCause: 'engine-file-missing' }) : e;
  }
};
export const asks = (text, { asks: words, keys } = actionsList()) => {
  const t = String(text ?? '');
  return words.some(w => new RegExp(`(?<![\\p{L}])${w.split(/\s+/).join('\\s+')}(?![\\p{L}])`, 'iu').test(t)) || new RegExp(keys, 'iu').test(t);
};

// The faults of a walkthrough that its words show without drawing the app, the same the note check (scripts/note-check.mjs) finds on the
// gate: a step that asks the user to act but has no until, and a step that marks a plain class or id that the app's controls
// (docs/design/app-controls.html) never hold. A selector of another shape is left to the drawn check.
const SIMPLE = /^[.#][\w-]+$/;
function known(target) {
  let html;
  try { html = designFile('app-controls.html'); } catch { return true; }
  if (!SIMPLE.test(target)) return true;
  const name = target.slice(1);
  return new RegExp(target[0] === '.' ? `class="[^"]*(?<![\\w-])${name}(?![\\w-])[^"]*"` : `id="${name}"`).test(html);
}
export function stepFaults(steps) {
  const out = [];
  for (const s of steps) {
    if (!s.until && asks(s.text)) out.push(`The step "${s.text}" asks the user to do something but has no until: add "until": "click" (the app moves on when its control is clicked) or "until": "<a part that shows>", from the actions in docs/design/app-actions.json.`);
    if (!known(s.target)) out.push(`The step "${s.text}" marks "${s.target}", which is no control of the app (docs/design/app-controls.html).`);
  }
  return out;
}

// A walkthrough mended once the send-backs are spent: a step on no control of the app goes, and a step that asks for an action gets
// "click" when its target is a control the app reports a click on, else goes. [] when no step is left.
export function mendSteps(steps) {
  let controls = [];
  try { controls = JSON.parse(designFile('app-actions.json')).actions.map(a => a.control); } catch { /* none */ }
  return steps.filter(s => known(s.target)).flatMap(s => !s.until && asks(s.text) ? (controls.includes(s.target) ? [{ ...s, until: 'click' }] : []) : [s]);
}

// A step that waits for an action the app does not report (docs/design/app-actions.json), by the listed selectors: the note check
// would fail it on the gate, so it goes back to the build with the note. Null when every wait is listed (or the list cannot be read).
function unreported(steps) {
  let acts;
  try { acts = JSON.parse(designFile('app-actions.json')).actions; } catch { return null; }
  const controls = acts.map(a => a.control), shows = acts.map(a => a.shows).filter(Boolean);
  const bad = steps.find(s => s.until && !(s.until === 'click' ? controls.includes(s.target) : shows.includes(s.until)));
  if (!bad) return null;
  return bad.until === 'click'
    ? `The step "${bad.text}" waits for a click on "${bad.target}", which is no control the app reports a click on: mark a control that docs/design/app-actions.json lists, or add the action there.`
    : `The step "${bad.text}" waits for "${bad.until}", which is no action the app reports: use "click" on a control that docs/design/app-actions.json lists, or a part that it lists as shown.`;
}

// What the gate check refuses in a body, in its own words, or null when it passes. The push check (scripts/prepush.mjs) uses it too.
export function kindFault(body, { taken = [] } = {}) {
  if (!kindOf(body)) return 'This pull request names no kind. Keep one line in its description: "Kind: feature" (it gives an app user or a developer using the public API more power) or "Kind: fix" (fixes and internal work).';
  return noteGap(body, { taken });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const feed = process.env.NOTES_FEED && existsSync(process.env.NOTES_FEED) ? JSON.parse(readFileSync(process.env.NOTES_FEED, 'utf8')) : null;
  const fault = kindFault(process.env.PR_BODY, { taken: (feed?.entries ?? []).map(e => e.title).filter(Boolean) });
  if (fault) { console.error(fault); process.exit(1); }
  console.log(`kind: ${kindOf(process.env.PR_BODY)}`);
}
