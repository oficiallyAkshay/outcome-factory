// Lessons from outside the store: a folder of markdown lesson files (import).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ITEM = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
const HEADING = /^#{2,6}\s+(.*?)\s*#*$/;

// The lessons in one markdown text: each top-level list item (with its indented lines), and each heading (below the
// title) whose section holds no list, as "heading: its text".
export function parseLessons(md) {
  const out = [];
  let item = null, head = null;
  const endHead = () => { if (head && !head.list) out.push(head.text.length ? `${head.title}: ${head.text.join(' ')}` : head.title); head = null; };
  for (const line of md.split('\n')) {
    const h = HEADING.exec(line), i = ITEM.exec(line);
    if (h || /^#\s/.test(line)) { item = null; endHead(); if (h) head = { title: h[1], text: [], list: false }; }
    else if (i) { if (head) head.list = true; out.push(i[1].trim()); item = out.length - 1; }
    else if (!line.trim()) continue;
    else if (item !== null && /^\s/.test(line)) out[item] += ` ${line.trim().replace(ITEM, '$1')}`;
    else { item = null; head?.text.push(line.trim()); }
  }
  endHead();
  return out.map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Fill the store from every .md file under a folder: kept lessons, each with its file as source. A text already in
// the store is not added again. Returns { found, added }.
export function importLessons(db, dir, { scope = 'all' } = {}) {
  const files = readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.md')).sort();
  const before = db.lessons().length;
  let found = 0;
  db.tx(() => {
    for (const f of files) for (const text of parseLessons(readFileSync(join(dir, f), 'utf8'))) {
      db.keepLesson({ text, scope, status: 'kept', source: `file:${f}` });
      found++;
    }
  });
  return { found, added: db.lessons().length - before };
}
