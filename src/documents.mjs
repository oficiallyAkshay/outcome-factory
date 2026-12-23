// A report or a plan the owner reads on a question (owner, 2026-12-09: "it comes to me with the report for my review ... show this as a
// plan document/report document and download it"). The agent writes it as a Markdown file in its folder and never commits it; the
// engine keeps its bytes as a blob, like a picture, so it outlives the folder.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';

export const DOCUMENT_TYPE = 'text/markdown';
export const DOCUMENT_BYTES = 2_000_000;
// The folders of a worktree that are the run's own, never committed and never a change of the repository (a run that ends unfinished
// keeps its other edits as a WIP commit): its notes and proof, and its reports for the owner. Every place that leaves them out reads this list.
export const REPORT_FOLDER = '.report';
export const RUN_FOLDERS = ['.proof', REPORT_FOLDER];
export const inRunFolder = path => RUN_FOLDERS.some(f => String(path ?? '').replace(/^\.\//, '').startsWith(`${f}/`));
const NAME = /\.(?:md|markdown)$/i;
export const isDocument = name => NAME.test(String(name ?? ''));

// The document's title: its first heading, else the file name without its ending.
export const titleOf = (text, name) => (/^ {0,3}#{1,6}[ \t]+(.*?)[ \t#]*$/m.exec(text)?.[1]?.trim() || String(name).replace(NAME, '')).slice(0, 120);

// The document `path` of the folder `dir`, kept: { hash, name, type, title }. Null for a file that is no document, is too large,
// is missing or is outside the folder.
export function keepDocument(db, dir, path) {
  if (!dir || !isDocument(path)) return null;
  try {
    const top = realpathSync(dir), f = realpathSync(resolve(top, String(path)));
    if (!f.startsWith(top + sep) || statSync(f).size > DOCUMENT_BYTES) return null;
    const data = readFileSync(f), name = basename(f);
    return { hash: db.putBlob(data, DOCUMENT_TYPE), name, type: DOCUMENT_TYPE, title: titleOf(data.toString('utf8'), name) };
  } catch { return null; }
}

export const documentsOf = question => (question?.attachments ?? []).filter(a => isDocument(a.name));
export const textOf = (db, a) => String(Buffer.from(db.blob(a.hash)?.data ?? '').toString('utf8'));
// The address a person opens or saves: the file name goes with it, so the download is named and typed as the document it is.
export const documentUrl = (a, base = '') => `${base}/api/blobs/${a.hash}${isDocument(a.name) ? `?name=${encodeURIComponent(a.name)}` : ''}`;

// What an agent reads when the report it names is not there.
export const lostDocument = names => `Your question names the report ${names.join(', ')}, and there is no such file in your folder (or it is over ${DOCUMENT_BYTES / 1e6} MB), so the owner would get no report. Write it at that path, do not commit it, and ask again with it in "attachments".`;

// Plan versions (owner, 2026-12-10: a plan is revised and attached again under the same name, and nothing said which one a question
// asks about or which one the build follows). Each time a document is attached to a question it gets its version per ticket and
// file name (v1, v2, ...), the date and one line on what changed; the same bytes asked again keep their version. Build notes,
// `<plan>.build-notes.md`, are no second plan: they carry the version of their plan and start no series of their own. Earlier
// versions stay stored; `withReplaced` marks them replaced when read.
const NOTES = /\.build-notes(\.(?:md|markdown))$/i;
export const isNotes = name => NOTES.test(String(name ?? ''));
export const plansOf = question => documentsOf(question).filter(a => !a.notes && a.version);
export const versionTag = a => `${a.name} v${a.version}`;
const line = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

export function versioned(db, ticket, attachments = [], change = null, now = new Date()) {
  const earlier = db.entries(ticket, 'question').flatMap(e => documentsOf(e.body)).filter(a => !a.notes);
  const date = now.toISOString().slice(0, 10);
  const out = attachments.map(a => {
    if (!isDocument(a?.name) || isNotes(a.name)) return a;
    const same = earlier.filter(b => b.name === a.name), last = same.at(-1);
    if (last && last.hash === a.hash) return { ...a, version: last.version ?? new Set(same.map(b => b.hash)).size, date: last.date ?? date, change: last.change ?? '' };
    const version = Math.max(0, ...same.map(b => b.version ?? 0), new Set(same.map(b => b.hash)).size) + 1;
    return { ...a, version, date, change: line(change) || (version === 1 ? 'First version' : 'Revised') };
  });
  return out.map(a => {
    if (!isDocument(a?.name) || !isNotes(a.name)) return a;
    const plan = a.name.replace(NOTES, '$1');
    const of = out.find(p => p?.name === plan && p.version) ?? earlier.findLast(p => p.name === plan && p.version);
    return { ...a, notes: true, plan, ...(of ? { version: of.version, date: of.date } : {}) };
  });
}

// The attachments of a question with `replaced` set: true when a later question of the same ticket carries a newer version.
export function withReplaced(db, ticket, attachments = []) {
  const newest = new Map();
  for (const e of db.entries(ticket, 'question')) for (const b of documentsOf(e.body)) if (!b.notes && b.version) newest.set(b.name, Math.max(newest.get(b.name) ?? 0, b.version));
  return attachments.map(a => (a?.version && !a.notes ? { ...a, replaced: a.version < (newest.get(a.name) ?? 0) } : a));
}

// An approve choice: one that builds or applies the plan, not one that keeps it, refuses it or asks for changes.
const APPROVING = /\b(approve|build|apply|accept|go|start|ship|yes)\b/i, NOT = /\b(nothing|keep the report|reject|refuse|do not|don'?t|no|revise|change)\b/i;
export const approves = label => APPROVING.test(String(label ?? '')) && !NOT.test(String(label ?? ''));

// The question and its approve choices name the plan's version, so the owner sees which one he approves.
export function nameVersion({ text, choices = [], suggestion = null }, attachments) {
  const plan = plansOf({ attachments })[0];
  if (!plan) return { text, choices, suggestion };
  const tag = versionTag(plan), has = s => String(s ?? '').includes(tag);
  const relabel = c => (typeof c === 'string' ? (approves(c) && !has(c) ? `${c} (${tag})` : c) : c && approves(c.label) && !has(c.label) ? { ...c, label: `${c.label} (${tag})` } : c);
  const next = choices.map(relabel);
  const renamed = choices.findIndex(c => (typeof c === 'string' ? c : c?.label) === suggestion);
  return {
    text: has(text) ? text : `${String(text ?? '').trim()} (${tag})`,
    choices: next,
    suggestion: renamed >= 0 ? (typeof next[renamed] === 'string' ? next[renamed] : next[renamed].label) : suggestion,
  };
}

// The plan an approval on this ticket or one above it settled: the newest answered question that carried a versioned plan, when its
// answer approves it. A ticket filed from it says which version it follows and links that file.
export function approvedPlan(db, id) {
  for (let t = id, seen = new Set(); t && !seen.has(t); seen.add(t), t = db.ticket(t)?.parent) {
    const answers = db.entries(t, 'answer');
    const asked = db.entries(t, 'question').filter(e => plansOf(e.body).length && answers.some(a => a.round === e.round)).at(-1);
    if (!asked) continue;
    const said = answers.find(a => a.round === asked.round)?.body ?? {};
    return approves(said.choice ?? said.text) ? plansOf(asked.body)[0] : null;
  }
  return null;
}
export const followsLine = (a, base = '') => `Follows plan ${versionTag(a)} (${a.date}): ${documentUrl(a, base)}`;
