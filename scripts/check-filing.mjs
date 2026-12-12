// Checks filed outcomes against docs/filing.md, as the running engine reads them: node scripts/check-filing.mjs <id>...
// Draft mode checks an unfiled outcome's text, from a file or stdin (-): node scripts/check-filing.mjs --draft <file>
// Board mode checks every open outcome that has a Done-when list, and every open work ticket outside one: node scripts/check-filing.mjs --board
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { doneWhenDetail } from '../src/stage.mjs';

const OPEN = ['open', 'held'];
const labelsOf = t => (t.labels ?? []).filter(l => l.startsWith('repo:'));

// Each Done-when line is a 2 to 5 word title with its sentence indented under it; a bare requirement is no line.
function lineProblems(lines, say) {
  lines.forEach((l, i) => {
    const words = l.text.split(/\s+/).length;
    if (words > 5) say(`line ${i + 1} title is over 5 words: "${l.text}"`);
    if (words < 2) say(`line ${i + 1} title is under 2 words`);
    if (!l.detail) say(`line ${i + 1} has no description under it`);
  });
}

// The filing rules a draft can meet before anything is filed.
export function draftProblems(text) {
  const out = [];
  const say = what => out.push(`draft: ${what}`);
  const lines = doneWhenDetail(text);
  if (!lines.length) say('no "Done when" list');
  lineProblems(lines, say);
  return out;
}

export function problems(head, children) {
  const out = [];
  const say = (id, what) => out.push(`${id}: ${what}`);
  const lines = doneWhenDetail(head.body);
  if (!/^\s*parent:/i.test(head.title)) say(head.id, 'title does not start with "Parent:"');
  if (!lines.length) say(head.id, 'no "Done when" list');
  if (!head.lane) say(head.id, 'in no work stream');
  // An outcome with no ticket yet is complete: the engine writes its tickets.
  const live = children.filter(c => c.intent !== 'cancelled' && c.kind !== 'gate');
  const served = c => [c.line].flat().filter(Boolean);
  lineProblems(lines, what => say(head.id, what));
  lines.forEach((l, i) => {
    if (live.length && !live.some(c => served(c).includes(i + 1))) say(head.id, `line ${i + 1} has no ticket`);
  });
  for (const c of live.filter(c => OPEN.includes(c.intent) && !/^\s*parent:/i.test(c.title))) {
    // A child filed in a tracker state the engine does not run (Backlog, Triage, an unmapped one) is held: it never starts.
    if (c.intent === 'held') say(c.id, `is held${c.unmapped ? ` in "${c.unmapped}"` : ''}, a state the engine never runs: move it to Todo`);
    if (labelsOf(c).length !== 1) say(c.id, `needs one repo: label, has ${labelsOf(c).length}`);
    else if (!c.job) say(c.id, 'the engine will not run it: is the repository in the config?');
    if (served(c).length !== 1) say(c.id, `must serve one line, serves ${served(c).length}`);
    if (!doneWhenDetail(c.body).length) say(c.id, 'no "Done when" list');
  }
  return out;
}

// A work ticket outside any checked outcome still needs a repository the engine runs: with none it waits as a question.
export function looseProblems(t) {
  const out = [];
  if (t.job === 'review' || t.kind === 'gate') return out;
  if (labelsOf(t).length !== 1) out.push(`${t.id}: needs one repo: label, has ${labelsOf(t).length}`);
  else if (!t.job) out.push(`${t.id}: the engine will not run it: is the repository in the config?`);
  return out;
}

async function main(ids) {
  if (ids[0] === '--draft') {
    if (!ids[1]) throw new Error('give a draft file, or - for stdin');
    const found = draftProblems(readFileSync(ids[1] === '-' ? 0 : ids[1], 'utf8'));
    console.log(found.length ? found.join('\n') : 'draft: ok');
    if (found.length) process.exitCode = 1;
    return;
  }
  if (!ids.length) throw new Error('give at least one outcome id, --draft <file> or --board');
  const { url, token } = JSON.parse(readFileSync(join(homedir(), '.outcome-factory/engine.json'), 'utf8'));
  const get = async path => {
    const r = await fetch(new URL(path, url), { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status} (a new ticket can take a few seconds to be read)`);
    return r.json();
  };
  const all = [];
  for (let page; page?.length !== 0; all.push(...page)) page = await get(`/api/tickets?limit=100&offset=${all.length}`);
  let bad = 0;
  if (ids[0] === '--board') {
    const open = all.filter(t => OPEN.includes(t.intent));
    const heads = open.filter(t => /^\s*parent:/i.test(t.title) && all.some(k => k.parent === t.id));
    const loose = open.filter(t => !/^\s*parent:/i.test(t.title) && t.kind !== 'gate' && !heads.some(h => h.id === t.parent));
    const found = [];
    for (const t of loose) { const full = await get(`/api/tickets/${t.id}`); found.push(...looseProblems(full)); }
    ids = heads.map(h => h.id);
    bad += found.length;
    if (found.length) console.log(found.join('\n'));
  }
  for (const id of ids) {
    const head = await get(`/api/tickets/${id}`);
    const children = await Promise.all(all.filter(t => t.parent === id).map(t => get(`/api/tickets/${t.id}`)));
    const found = problems(head, children);
    bad += found.length;
    console.log(found.length ? found.join('\n') : `${id}: ok`);
  }
  if (bad) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
