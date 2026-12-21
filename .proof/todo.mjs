// Read-only: the outcomes the line links pass covers (approximates linkOutcomes in src/line-links.mjs), in its order, and
// which are linked. Usage: node .proof/todo.mjs [id]
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
const db = new DatabaseSync(`${homedir()}/.outcome-factory/board/state/work.db`, { readOnly: true });
const all = db.prepare('SELECT id, parent, job, stage, lane, title FROM tickets ORDER BY rank DESC, id').all();
const parents = new Set(all.map(t => t.parent).filter(Boolean));
const hasLines = new Set(db.prepare('SELECT DISTINCT outcome FROM lines').all().map(r => r.outcome));
const now = Date.now(), RECENT = 30 * 24 * 3600 * 1000;
const doneAt = db.prepare("SELECT max(at) at FROM entries WHERE ticket=? AND kind='stage' AND body LIKE '%\"done\"%'");
const todo = all.filter(t => (parents.has(t.id) || t.job === 'review') && hasLines.has(t.id)
  && (!['done', 'stopped'].includes(t.stage) || (t.stage === 'done' && (doneAt.get(t.id)?.at ?? -Infinity) >= now - RECENT)));
const done = new Set(db.prepare("SELECT name FROM intake WHERE name LIKE 'line-links:%' AND value LIKE '{%'").all().map(r => r.name.slice(11)));
const id = process.argv[2];
console.log(`${todo.length} outcomes to link, ${done.size} linked${id ? `; ${id} is at ${todo.findIndex(t => t.id === id) + 1}` : ''}`);
if (!id) console.log(todo.slice(0, 15).map((t, i) => `${i + 1} ${t.id} ${t.stage} ${t.lane ?? ''} ${done.has(t.id) ? 'linked' : ''}`).join('\n'));
