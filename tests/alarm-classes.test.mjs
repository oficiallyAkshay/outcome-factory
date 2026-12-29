// Every alarm has a class, a stable cause and episodes; a repeat of one cause stays quiet (src/alarm-classes.mjs, src/db.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { ALARM_CLASSES, familyOf, entryOf, isListed, classOf, causeOf, cleanCause, refusedClass, todoOf, CLASSES } from '../src/alarm-classes.mjs';
import { fault } from '../src/engine-alarm.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const walk = d => readdirSync(join(root, d)).flatMap(f => {
  const p = `${d}/${f}`;
  return statSync(join(root, p)).isDirectory() ? walk(p) : p.endsWith('.mjs') ? [p] : [];
});
const FILES = ['src', 'adapters', 'bin'].flatMap(walk).filter(f => f !== 'src/db.mjs' && f !== 'src/engine-alarm.mjs').map(f => ({ file: f, text: readFileSync(join(root, f), 'utf8') }));
const ALL = FILES.map(f => f.text).join('\n');

// The literal start(s) of a key expression: a string, a template's text before its first ${}, a constant, or a key function's template.
function prefixes(expr, at = null, depth = 0) {
  expr = expr.trim();
  if (depth > 4) return [];
  let m = /^'([^']*)'$/.exec(expr) ?? /^"([^"]*)"$/.exec(expr);
  if (m) return [m[1]];
  if (expr.startsWith('`')) {
    const head = /^`([^`$]*)/.exec(expr)[1];
    const lead = /^`\$\{([A-Za-z_]\w*)\}/.exec(expr);
    return lead ? prefixes(lead[1], at, depth + 1) : [head];
  }
  if ((m = /^([A-Za-z_]\w*)\(/.exec(expr))) { // a key function: name = (...) => `...`
    const out = [...ALL.matchAll(new RegExp(`\\b${m[1]}\\s*=\\s*(?:\\([^)]*\\)|\\w+)\\s*=>\\s*(\`[^\`]*\`|'[^']*')`, 'g'))].flatMap(x => prefixes(x[1], null, depth + 1));
    return out;
  }
  if ((m = /^([A-Za-z_][\w.]*)$/.exec(expr))) {
    const name = m[1].split('.').at(-1);
    const re = new RegExp(`\\b${name}\\s*=\\s*(\`[^\`]*\`|'[^']*')`, 'g');
    // the nearest assignment before the call in its own file, else the constants of the other files
    const near = at && [...at.text.slice(0, at.pos).matchAll(re)].at(-1);
    if (near) return prefixes(near[1], null, depth + 1);
    return [...ALL.matchAll(re)].flatMap(x => prefixes(x[1], null, depth + 1));
  }
  return [];
}
// The key expression of an alarm({ ... }) call: `key: <expr>` up to its comma, or the shorthand `key`.
function keyExpr(body) {
  const m = /\bkey(\s*:\s*|\s*[,}])/.exec(body);
  if (!m) return null;
  if (!m[1].includes(':')) return 'key';
  let i = m.index + m[0].length, depth = 0, quote = null, out = '';
  for (; i < body.length; i++) {
    const c = body[i];
    if (quote) { out += c; if (c === quote && body[i - 1] !== '\\') quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; continue; }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) { if (!depth) break; depth--; }
    if (c === ',' && !depth) break;
    out += c;
  }
  return out;
}
function raises() {
  const out = [];
  for (const { file, text } of FILES) {
    for (const m of text.matchAll(/(?<![\w.]alarm)\b(?:[\w.]+\.)?alarm\(\s*\{/g)) {
      const body = /^[\s\S]*?\}\);|^[\s\S]*?\} *\)/.exec(text.slice(m.index))?.[0] ?? text.slice(m.index, m.index + 800);
      out.push({ file, kind: 'alarm', expr: keyExpr(body.slice(body.indexOf('{'))), body, at: { text, pos: m.index } });
    }
    for (const m of text.matchAll(/\b(?:fault|faultSoon|healed)\(\s*(?:[\w.]*db)\s*,\s*('[^']+'|[A-Za-z_]\w*)/g)) {
      if (m[0].startsWith('healed')) continue;
      out.push({ file, kind: 'fault', expr: `'engine:' + ${m[1]}`, what: m[1], body: m[0] });
    }
  }
  return out;
}

test('every alarm raise in src, adapters and bin names a family the table lists, and a wait raise gives until', () => {
  const rs = raises();
  assert.ok(rs.length > 40, `read ${rs.length} raises`);
  const bad = [];
  for (const r of rs) {
    const keys = r.kind === 'fault' ? prefixes(r.what).map(w => `engine:${w}`) : r.expr ? prefixes(r.expr, r.at) : [];
    if (!keys.length) { bad.push(`${r.file}: key not readable: ${r.expr ?? r.body.slice(0, 60)}`); continue; }
    for (const k of keys) {
      if (!isListed(k)) { bad.push(`${r.file}: family "${familyOf(k)}" of ${k} is not in the table`); continue; }
      if (entryOf(k).class === 'wait' && r.kind === 'alarm' && !/\buntil\b/.test(r.body)) bad.push(`${r.file}: wait raise ${k} gives no until`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the table holds only the three classes, and an owner family says what to do', () => {
  for (const [k, e] of Object.entries(ALARM_CLASSES)) {
    assert.ok(CLASSES.includes(e.class), k);
    assert.equal(e.class === 'owner', typeof e.todo === 'string' && e.todo.length > 10, `${k}: only an owner family has a todo`);
  }
  for (const k of ['engine:instructions-edited', 'engine:instructions-unreadable', 'engine:restart', 'engine:refused', 'engine:claude-login']) assert.equal(entryOf(k).class, 'owner', k);
  assert.equal(familyOf('engine:restart:port'), 'engine:restart');
  assert.equal(familyOf('merge-stuck:OSS-1'), 'merge-stuck');
  assert.equal(classOf('never-listed:1'), 'fix');
  assert.equal(entryOf('never-listed:1'), null);
  assert.match(todoOf('engine:restart:port'), /Restart/);
});

test('a refused call is the owner\'s unless a sign-in the engine holds was not tried; a 404 of a named setting is the owner\'s', () => {
  assert.equal(refusedClass({ status: 403 }), 'owner');
  assert.equal(refusedClass({ status: 403, untried: true }), 'fix');
  assert.equal(refusedClass({ status: 404, untried: true, named: true }), 'owner');
  assert.equal(refusedClass({ status: 410, named: true }), 'owner');
  assert.equal(classOf('question:T-1:1', { refused: { call: 'q', status: 403, untried: true } }), 'fix');
  assert.equal(classOf('question:T-1:1', { refused: { call: 'q', status: 403 } }), 'owner');
});

test('a cause holds the family and what failed, and no ticket, pull request, run, count or time', () => {
  assert.equal(cleanCause('Merge off #12 for OSS-4706 after 3 tries at 12:30'), 'merge-off-for-after-tries-at');
  assert.equal(causeOf('merge-stuck:OSS-1', 'merge-off'), 'merge-stuck:merge-off');
  assert.equal(causeOf('merge-stuck:OSS-1'), 'merge-stuck');
  assert.equal(causeOf('engine:restart:port', 'merge-stuck:x'), 'engine:restart:merge-stuck:x');
  assert.equal(causeOf('question:T-9:2', null, { call: 'comment', status: 403 }), 'question:comment:403');
  const db = open(':memory:');
  db.alarm({ key: 'saved:run-7', ticket: 'OSS-1', text: 'could not save', cause: 'save OSS-1 run-7 #4 after 12 tries' });
  assert.equal(db.alarms()[0].cause, 'saved:save-after-tries');
});

test('raising one cause 100 times sends one change on the stream and one row holds count 100', () => {
  const db = open(':memory:');
  const seen = [];
  db.on('change', k => seen.push(k));
  const before = db.raw.prepare(`SELECT value FROM meta WHERE key='change'`).get().value;
  for (let i = 0; i < 100; i++) db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'pull request 5 has not merged', cause: 'held' });
  assert.equal(seen.filter(k => k === 'alarm').length, 1);
  const rows = db.alarms();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 100);
  assert.equal(Number(db.raw.prepare(`SELECT value FROM meta WHERE key='change'`).get().value) - Number(before), 1, 'one change number was spent');
});

test('a repeat changes only count, last and until', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.alarm({ key: 'engine:github-limit', text: 'limit', until: 5000 });
  const a = db.alarms()[0];
  t = 2000;
  db.alarm({ key: 'engine:github-limit', text: 'limit', until: 7000 });
  const b = db.alarms()[0];
  assert.deepEqual([b.count, b.last, b.until, b.first, b.change], [2, 2000, 7000, 1000, a.change]);
});

test('a new cause and a raise after a clear each start a new episode at count 1', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  db.on('change', k => seen.push(k));
  db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'a', cause: 'merge-off' });
  t = 2000; db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'a', cause: 'merge-off' });
  assert.deepEqual([db.alarms()[0].count, db.alarms()[0].first], [2, 1000]);
  t = 3000; assert.equal(db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'b', cause: 'behind-base' }), 1);
  assert.deepEqual([db.alarms()[0].count, db.alarms()[0].first, db.alarms()[0].cause], [1, 3000, 'stuck:behind-base']);
  db.alarmActed('stuck:OSS-1', 'filed a fix ticket');
  assert.equal(db.alarms()[0].acted, 1);
  t = 4000; assert.equal(db.clearAlarm('stuck:OSS-1'), true);
  const cleared = db.raw.prepare(`SELECT * FROM alarms WHERE key='stuck:OSS-1'`).get();
  assert.deepEqual([cleared.count, cleared.class, cleared.cause, cleared.acted, cleared.acted_at, JSON.parse(cleared.recovered_at)], [0, 'fix', 'stuck:behind-base', 1, 3000, [4000]]);
  t = 5000; assert.equal(db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'b', cause: 'behind-base' }), 1);
  const again = db.alarms()[0];
  assert.deepEqual([again.count, again.first, again.acted], [1, 5000, 0]);
  assert.equal(seen.filter(k => k === 'alarm').length, 5); // raise, cause change, acted, clear and raise after clear; the repeat sends none
});

test('a recovery list keeps the last day only', () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  for (const at of [1000, 2000, 90_000_000]) { t = at; db.alarm({ key: 'heat:OSS-1', text: 'x' }); db.clearAlarm('heat:OSS-1'); }
  assert.deepEqual(JSON.parse(db.raw.prepare(`SELECT recovered_at FROM alarms WHERE key='heat:OSS-1'`).get().recovered_at), [90_000_000]);
});

test('two tickets with the same failure get the same cause; a short fault is a wait with an end time', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.alarm({ key: 'stuck:OSS-1', ticket: 'OSS-1', text: 'x', cause: 'held' });
  db.alarm({ key: 'stuck:OSS-2', ticket: 'OSS-2', text: 'x', cause: 'held' });
  const [a, b] = db.alarms();
  assert.equal(a.cause, b.cause);
  fault(db, 'github-poll', Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }));
  fault(db, 'update', new Error('bad ref'));
  const by = Object.fromEntries(db.alarms().map(r => [r.key, r]));
  assert.deepEqual([by['engine:github-poll'].class, by['engine:github-poll'].until], ['wait', 1000 + 10 * 60_000]);
  assert.deepEqual([by['engine:update'].class, by['engine:update'].until], ['fix', null]);
  db.alarm({ key: 'engine:tracker-limit', text: 'limit' });
  assert.equal(db.alarms().find(r => r.key === 'engine:tracker-limit').until, 1000 + 10 * 60_000, 'a wait raise with no end time takes 10 minutes');
  db.alarm({ key: 'engine:restart:port', text: 'restart needed: port' });
  assert.equal(db.alarms().find(r => r.key === 'engine:restart:port').class, 'owner');
  t = 2000;
});

test('a counter row (no text) behaves as before and takes its class when text comes', () => {
  const db = open(':memory:');
  assert.equal(db.alarm({ key: 'k', until: 50 }), 1);
  assert.equal(db.alarm({ key: 'k', until: 90 }), 2);
  assert.deepEqual(db.alarms(), []);
  assert.equal(db.alarm({ key: 'k', text: 'gave up' }), 3);
  assert.deepEqual([db.alarms()[0].cause, db.alarms()[0].class], ['k', 'fix']);
});

test('a board database from before the change opens with a class and a cause on every standing alarm, and a second open changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-alarm-'));
  const path = join(dir, 'board.db');
  try {
    open(path).close();
    const raw = new DatabaseSync(path);
    raw.exec('DROP TRIGGER alarms_change_update');
    for (const c of ['class', 'cause', 'acted', 'action', 'acted_at', 'recovered_at']) raw.exec(`ALTER TABLE alarms DROP COLUMN ${c}`);
    raw.exec(`CREATE TRIGGER alarms_change_update AFTER UPDATE ON alarms WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change'; UPDATE alarms SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END`);
    const ins = raw.prepare('INSERT INTO alarms (key,ticket,text,count,first,last,until) VALUES (?,?,?,?,?,?,?)');
    ins.run('engine:claude-login', null, 'signed out', 3, 1, 2, null);
    ins.run('engine:github-limit', null, 'limit with no end', 4, 1, 2, null);
    ins.run('engine:tracker-limit', null, 'limit with an end', 4, 1, 2, 99);
    ins.run('merge-stuck:OSS-1', 'OSS-1', 'stuck', 9, 1, 2, null);
    ins.run('never-listed:1', null, 'unknown family', 1, 1, 2, null);
    ins.run('rearm:run-1', null, '', 2, 1, 2, null);
    raw.close();
    const db = open(path);
    const rows = Object.fromEntries(db.raw.prepare('SELECT * FROM alarms').all().map(r => [r.key, r]));
    assert.deepEqual([rows['engine:claude-login'].class, rows['engine:claude-login'].cause, rows['engine:claude-login'].count], ['owner', 'engine:claude-login', 3]);
    assert.deepEqual([rows['merge-stuck:OSS-1'].class, rows['merge-stuck:OSS-1'].cause], ['fix', 'merge-stuck']);
    assert.deepEqual([rows['never-listed:1'].class, rows['never-listed:1'].cause], ['fix', 'never-listed']);
    assert.deepEqual([rows['engine:tracker-limit'].class, rows['engine:tracker-limit'].count], ['wait', 4]);
    assert.deepEqual([rows['engine:github-limit'].class, rows['engine:github-limit'].count], ['wait', 0], 'a wait alarm with no end time is cleared');
    assert.equal(rows['rearm:run-1'].cause, null, 'a counter row has no class');
    assert.equal(db.alarms().length, 4);
    // the repeat is quiet on the migrated database too
    const n0 = db.raw.prepare(`SELECT value FROM meta WHERE key='change'`).get().value;
    db.alarm({ key: 'merge-stuck:OSS-1', text: 'stuck' });
    assert.equal(db.raw.prepare(`SELECT value FROM meta WHERE key='change'`).get().value, n0);
    db.close();
    const again = open(path);
    assert.equal(again.alarms().length, 4);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the alarms of the two GitHub token pools are the owner\'s', () => {
  const keys = ['engine:config:github-pool', 'engine:config:github-merge-pool'];
  assert.deepEqual(keys.map(k => classOf(k)), ['owner', 'owner']);
  assert.ok(keys.every(k => ALL.includes('`engine:config:github-${from.pool}`') && isListed(k)));
});

test('the 1Password read limit alarm is a wait: it ends by itself and files no fix ticket', () => {
  assert.equal(classOf('op-limit'), 'wait');
  assert.ok(isListed('op-limit'));
});
