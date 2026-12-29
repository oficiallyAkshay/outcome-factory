import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, validate, SCHEMAS, guessSchema, formatErrors } from '../src/schema.mjs';
import { loadConfig } from '../src/config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// The keywords the walker implements, and the annotations it ignores on purpose.
const KEYWORDS = new Set(['type', 'enum', 'const', 'required', 'properties', 'additionalProperties', 'items', 'minItems', 'maxItems',
  'minimum', 'maximum', 'exclusiveMinimum', 'minLength', 'maxLength', 'pattern', 'oneOf', 'anyOf', '$ref', '$defs']);
const ANNOTATIONS = new Set(['$id', 'version', 'default', 'x-reload', 'description']);
const errs = (id, v) => validate(id, v);
const has = (list, path, word) => list.some(e => e.path === path && e.message.includes(word));

test('schema: every schema carries an integer version and an $id', () => {
  for (const [id, s] of Object.entries(SCHEMAS)) {
    assert.equal(typeof s.$id, 'string', id);
    assert.ok(Number.isInteger(s.version) && s.version >= 1, `${id} has no version`);
  }
});

test('schema: unknown fields are refused (additionalProperties false)', () => {
  assert.ok(has(errs('ticket', { id: 'a', source: 's', colour: 'red' }), '$.colour', 'unknown field'));
  assert.ok(has(errs('lane', { id: 'main', slots: 1, extra: 1 }), '$.extra', 'unknown field'));
  assert.ok(has(errs('event', { key: 'k', source: 's', type: 't', extra: 1 }), '$.extra', 'unknown field'));
  assert.ok(has(errs('entry', { ticket: 'a', kind: 'note', body: {}, extra: 1 }), '$.extra', 'unknown field'));
  assert.ok(has(errs('workflow', { id: 'w', runbooks: [], extra: 1 }), '$.extra', 'unknown field'));
  assert.ok(has(errs('runbook', { id: 'r', steps: [{ id: 's', kind: 'code', run: 'x' }], extra: 1 }), '$.extra', 'unknown field'));
});

test('schema: the derived ticket fields (stage, updated, change) are refused as input; the kernel sets them', async () => {
  for (const k of ['stage', 'updated', 'change']) assert.ok(has(errs('ticket', { id: 'A-1', source: 's', [k]: k === 'stage' ? 'ready' : 5 }), `$.${k}`, 'unknown field'), k);
  assert.deepEqual(errs('ticket', { id: 'A-1', source: 's', blockers: [], rank: 0, title: null }), []);
  const { open } = await import('../src/db.mjs');
  const db = open();
  assert.throws(() => db.upsertTicket({ id: 'A-1', source: 's', stage: 'done' }), /stage/);
  assert.ok(!db.ticket('A-1'));
  db.upsertTicket({ id: 'A-1', source: 's' });
  const t = db.ticket('A-1');
  assert.ok(t.stage && t.updated > 0 && t.change > 0, 'the kernel sets them');
});

test('schema: pattern refuses ids with spaces', () => {
  assert.ok(has(errs('lane', { id: 'two words', slots: 1 }), '$.id', 'pattern'));
  assert.ok(has(errs('runbook', { id: 'r', steps: [{ id: 'a b', kind: 'code', run: 'x' }] }), '$.steps[0].id', 'pattern'));
  assert.deepEqual(errs('lane', { id: 'main', slots: 1 }), []);
});

test('schema: maxLength refuses an over-long string', () => {
  assert.ok(has(errs('ticket', { id: 'x'.repeat(201), source: 's' }), '$.id', 'longer than 200'));
});

test('schema: $ref resolves to another schema and to local $defs', () => {
  const cfg = { lanes: [{ id: 'main', slots: 1, min: 'one' }] };
  assert.ok(has(errs('config', cfg), '$.lanes[0].min', 'expected integer'));
  const local = { $defs: { n: { type: 'integer' } }, type: 'object', properties: { a: { $ref: '#/$defs/n' } } };
  assert.deepEqual(check(local, { a: 1 }), []);
  assert.equal(check(local, { a: 'x' }).length, 1);
  assert.throws(() => check({ $ref: 'nope' }, 1), /unknown \$ref/);
});

test('schema: oneOf step kinds need their own field', () => {
  const step = s => errs('runbook', { id: 'r', steps: [{ id: 's', ...s }] });
  assert.ok(has(step({ kind: 'code' }), '$.steps[0].run', 'missing'));
  assert.ok(has(step({ kind: 'agent' }), '$.steps[0].index', 'missing'));
  assert.ok(has(step({ kind: 'wait' }), '$.steps[0].until', 'missing'));
  assert.ok(has(step({ kind: 'workflow' }), '$.steps[0].workflow', 'missing'));
  assert.ok(has(step({ kind: 'agent', index: 'i.md', run: 'x' }), '$.steps[0].run', 'unknown field'));
  assert.ok(has(step({ kind: 'teleport' }), '$.steps[0].kind', 'not one of'));
  for (const ok of [{ kind: 'code', run: 'x' }, { kind: 'agent', index: 'i.md' }, { kind: 'wait', until: 'w' }, { kind: 'workflow', workflow: 'b' }])
    assert.deepEqual(step(ok), [], ok.kind);
});

test('schema: steps stay open for step fields through with and explicit fields', () => {
  const rb = { id: 'r', steps: [
    { id: 'a', kind: 'code', run: 'shell', command: 'true', retries: 1 },
    { id: 'b', kind: 'code', run: 'question.ask', text: 'ok?' },
    { id: 'c', kind: 'agent', index: 'i.md', with: { model: 'small', anything: [1, 2] } },
  ] };
  assert.deepEqual(errs('runbook', rb), []);
  assert.ok(has(errs('runbook', { id: 'r', steps: [{ id: 'a', kind: 'code', run: 'x', with: 3 }] }), '$.steps[0].with', 'expected object'));
});

test('schema: the template files and template config all validate', () => {
  const t = join(root, 'template');
  assert.deepEqual(errs('config', JSON.parse(readFileSync(join(t, 'outcome-factory.json'), 'utf8'))), []);
  for (const f of readdirSync(join(t, 'runbooks'))) assert.deepEqual(errs('runbook', JSON.parse(readFileSync(join(t, 'runbooks', f), 'utf8'))), [], f);
  for (const f of readdirSync(join(t, 'workflows'))) assert.deepEqual(errs('workflow', JSON.parse(readFileSync(join(t, 'workflows', f), 'utf8'))), [], f);
});

test('schema: the install config is checked by loadConfig', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-schema-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 0, port: 99999, typo: true }));
  assert.throws(() => loadConfig(file), e => /config/.test(e.message) && has(e.errors, '$.slots', 'below 1') && has(e.errors, '$.port', 'above 65535') && has(e.errors, '$.typo', 'unknown field'));
  writeFileSync(file, JSON.stringify({ slots: 2, lanes: [{ id: 'main', catchAll: true, slots: 2 }] }));
  assert.equal(loadConfig(file).slots, 2);
  // A lane in the old form (min, max, rank, no slots) is refused at load, and the message names the missing slots.
  writeFileSync(file, JSON.stringify({ lanes: [{ id: 'main', min: 1, max: 2, rank: 1 }] }));
  assert.throws(() => loadConfig(file), e => has(e.errors, '$.lanes[0].slots', 'missing') && has(e.errors, '$.lanes[0].max', 'unknown field'));
});

test('schema: guessSchema picks a schema from the file', () => {
  assert.equal(guessSchema('/x/outcome-factory.json', {}), 'config');
  assert.equal(guessSchema('/x/runbooks/a.json', { id: 'a', steps: [] }), 'runbook');
  assert.equal(guessSchema('/x/workflows/a.json', { id: 'a', runbooks: [] }), 'workflow');
});

test('schema: formatErrors prints one path and message per line', () => {
  assert.equal(formatErrors('f.json', [{ path: '$.a', message: 'missing' }, { path: '$.b[0]', message: 'expected string, got integer' }]),
    'f.json\n  $.a: missing\n  $.b[0]: expected string, got integer');
});

test('schema: `of schema check <file>` exits 1 with path and message, 0 when valid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-schema-cli-'));
  mkdirSync(join(dir, 'runbooks'));
  const bad = join(dir, 'runbooks', 'bad.json');
  writeFileSync(bad, JSON.stringify({ id: 'bad', steps: [{ id: 's', kind: 'wait' }] }));
  const run = f => { try { return { code: 0, out: execFileSync('node', [join(root, 'bin/of.mjs'), 'schema', 'check', f], { encoding: 'utf8', stdio: 'pipe' }) }; }
    catch (e) { return { code: e.status, out: e.stdout + e.stderr }; } };
  const r = run(bad);
  assert.equal(r.code, 1);
  assert.match(r.out, /\$\.steps\[0\]\.until: missing/);
  const good = join(dir, 'runbooks', 'good.json');
  writeFileSync(good, JSON.stringify({ id: 'good', steps: [{ id: 's', kind: 'wait', until: 'w' }] }));
  const g = run(good);
  assert.equal(g.code, 0);
  assert.match(g.out, /ok/);
});

test('a config names one tracker team or a list of teams', () => {
  const base = { lanes: [], adapters: { tracker: { kind: 'linear', team: 'A' } } };
  assert.deepEqual(errs('config', base), []);
  assert.deepEqual(errs('config', { ...base, adapters: { tracker: { kind: 'linear', team: ['A', 'B'] } } }), []);
});

test('config: filing.leftoverParts, which nothing reads now, still loads', () => {
  const config = JSON.parse(readFileSync(join(root, 'template/outcome-factory.json'), 'utf8'));
  config.filing = { ...config.filing, leftoverParts: 5 };
  assert.deepEqual(validate('config', config), []);
});

test('config: the documented update and cors keys load and reach the loaded config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cfg-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ update: { auto: false, everyHours: 12 }, cors: ['https://ui.example'] }));
  const cfg = loadConfig(file);
  assert.deepEqual(cfg.update, { auto: false, everyHours: 12 });
  assert.deepEqual(cfg.cors, ['https://ui.example']);
  writeFileSync(file, '{}');
  assert.deepEqual(loadConfig(file).cors, []);
});

// The config schema and the code that reads adapter options must agree: a key a reader takes is a key the schema allows,
// so a documented option (repos.<name>.requiredCheck) is never refused and a typo (maxturns) is never accepted.
test('schema: config adapters accept every option their reader takes, and refuse a typo', () => {
  const props = SCHEMAS.config.properties.adapters.properties;
  const readerKeys = (file, re) => {
    const m = readFileSync(join(root, file), 'utf8').replace(/\s\/\/.*$/gm, '').match(re);
    assert.ok(m, `${file}: options not found`);
    return m[1].split(/,(?![^{}]*\})/).map(x => x.trim().split(/[\s=:]/)[0]).filter(k => /^[A-Za-z]+$/.test(k));
  };
  const skip = new Set(['fetchImpl', 'now', 'run', 'git', 'env', 'guard', 'denyOn', 'onDenyFault', 'sleep', 'limits', 'policy', 'completeTimeout', 'db', 'repos', 'repoInfo', 'cwd', 'base', 'remote', 'onNote', 'limiter', 'configModule', 'keepDir']);
  const check = (name, keys, extra = []) => {
    for (const k of [...keys.filter(k => !skip.has(k)), ...extra]) assert.ok(k in props[name].properties, `adapters.${name}.${k} is read but not in the schema`);
  };
  check('tracker', readerKeys('adapters/tracker/linear.mjs', /export function linear\(\{([\s\S]*?)\} = \{\}\)/), ['gateTitles']);
  check('github', readerKeys('adapters/github.mjs', /export function github\(\{([\s\S]*?)\} = \{\}\)/), ['cwd']);
  check('chat', readerKeys('adapters/chat.mjs', /export function chat\(\{([\s\S]*?)\} = \{\}\)/));
  check('agent', readerKeys('adapters/agent/cli.mjs', /const \{([\s\S]*?)\} = cfg;/), ['cmd', 'timeout', 'maxTurns', 'permissionMode', 'cwd']);
  assert.ok('accounts' in props);
  assert.ok('requiredCheck' in props.repos.additionalProperties.properties);
  assert.ok(has(errs('config', { adapters: { agent: { maxturns: 3 } } }), '$.adapters.agent.maxturns', 'unknown field'));
  assert.deepEqual(errs('config', { adapters: { repos: { a: { path: '/x', github: 'o/n', requiredCheck: 'gate' } }, agent: { maxTurns: 3, timeout: 60 } } }), []);
});

// Every key the engine reads from the config (cfg.*, set('...'), step.*) and every key the docs name must pass the schema.
test('schema: every documented or read agent, github and top-level key validates', () => {
  assert.deepEqual(errs('config', { pullBackoffSeconds: 5, adapters: { agent: { silent: 3600, promptBudget: 120000, model: 'm', models: { build: 'a', plan: 'b', interpret: 'c' } }, github: { minuteCost: { Linux: 0.008 } } } }), []);
  const src = readFileSync(join(root, 'adapters/agent/cli.mjs'), 'utf8').replace(/\s\/\/.*$/gm, '');
  const agent = SCHEMAS.config.properties.adapters.properties.agent.properties;
  const keys = [...src.matchAll(/set\('(\w+)'\)/g)].map(m => m[1]).concat([...src.matchAll(/\bcfg\.(\w+)/g)].map(m => m[1]));
  for (const k of keys.filter(k => !['repo', 'cwd', 'db', 'home', 'worktrees', 'base', 'remote', 'branchPrefix', 'cmd', 'preset', 'accounts', 'abilities', 'words', 'closed', 'linear', 'ticketFiles', 'copy', 'factsText', 'spillproof', 'recordFault', 'limiterFile'].includes(k))) assert.ok(k in agent, `adapters.agent.${k} is read but not in the schema`);
  for (const f of ['silent', 'promptBudget', 'model']) assert.deepEqual(errs('runbook', { name: 'r', steps: [{ id: 'a', kind: 'agent', index: 'x', [f]: f === 'model' ? 'm' : 100 }] }).filter(e => JSON.stringify(e).includes(f)), [], `step.${f}`);
  assert.ok('pullBackoffSeconds' in SCHEMAS.config.properties);
});

test('schema: exclusiveMinimum and anyOf are enforced (zero minutes, non-string team, number evidence)', () => {
  assert.ok(has(errs('config', { limits: { recheckMinutes: 0 } }), '$.limits.recheckMinutes', 'not above'));
  assert.ok(has(errs('config', { limits: { stepTimeoutMinutes: 0 } }), '$.limits.stepTimeoutMinutes', 'not above'));
  assert.ok(has(errs('config', { update: { everyHours: 0 } }), '$.update.everyHours', 'not above'));
  assert.ok(has(errs('config', { update: { everyMinutes: 0.5 } }), '$.update.everyMinutes', 'below 1'), 'a check more often than every minute is refused');
  assert.deepEqual(errs('config', { update: { everyMinutes: 15 } }), []);
  assert.ok(has(errs('config', { adapters: { agent: { timeout: 0 } } }), '$.adapters.agent.timeout', 'not above'));
  assert.deepEqual(errs('config', { limits: { recheckMinutes: 0.5 } }), []);
  assert.ok(errs('config', { adapters: { tracker: { kind: 'linear', team: [1, 2] } } }).length > 0);
  assert.deepEqual(errs('config', { adapters: { tracker: { kind: 'linear', team: ['a'] } } }), []);
  assert.ok(errs('question', { text: 'q', evidence: 5 }).some(e => e.path.startsWith('$.evidence')));
  assert.equal(errs('question', { text: 'q', evidence: ['x'] }).some(e => e.path.startsWith('$.evidence')), false);
});

test('schema: every keyword a schema file uses is one the walker implements', () => {
  const bad = [];
  const scan = (node, file, isMap) => {
    if (Array.isArray(node)) return node.forEach(n => scan(n, file, false));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (!isMap && !KEYWORDS.has(k) && !ANNOTATIONS.has(k)) bad.push(`${file}: ${k}`);
      if (!isMap && (k === 'default' || k === 'const' || k === 'enum')) continue;
      scan(v, file, !isMap && (k === 'properties' || k === '$defs'));
    }
  };
  for (const [id, s] of Object.entries(SCHEMAS)) scan(s, id, false);
  assert.deepEqual(bad, []);
});

test('schema: a tracker states.in value that is no intent or stage name is refused at load', () => {
  const cfg = v => ({ adapters: { tracker: { kind: 'linear', states: { in: { Shipped: v } } } } });
  assert.ok(validate('config', cfg('Done')).length > 0, 'a typo is refused');
  assert.equal(validate('config', cfg('closed')).length, 0);
  assert.equal(validate('config', cfg('done')).length, 0);
});

test('config: a duration above the timer ceiling is refused, so no timer fires at once', () => {
  for (const [path, v] of [['limits.stepTimeoutMinutes', 100000], ['limits.callSeconds', 3_000_000], ['pullEverySeconds', 2147484], ['pullBackoffMaxMinutes', 100000], ['learn.everyHours', 1000]]) {
    const [a, b] = path.split('.');
    const cfg = b ? { [a]: { [b]: v } } : { [a]: v };
    assert.ok(errs('config', cfg).length > 0, `${path}=${v} was accepted`);
  }
  assert.equal(errs('config', { limits: { stepTimeoutMinutes: 20000 }, pullEverySeconds: 3600 }).length, 0);
});

test('agent timeout and silent above the timer ceiling are refused in config and runbook', async () => {
  for (const k of ['timeout', 'silent']) {
    assert.ok(errs('config', { adapters: { agent: { [k]: 31_536_000 } } }).length > 0, `adapters.agent.${k} was accepted`);
    assert.equal(errs('config', { adapters: { agent: { [k]: 3600 } } }).length, 0);
  }
  const rb = silent => ({ id: 'r', steps: [{ id: 'a', kind: 'agent', index: 'x', silent }] });
  assert.ok(errs('runbook', rb(31_536_000)).length > 0, 'step silent was accepted');
  assert.equal(errs('runbook', rb(600)).length, 0);
  const { runTree } = await import('../adapters/exec.mjs');
  const r = await runTree('node', ['-e', 'setTimeout(()=>console.log("ok"),300)'], { timeout: 31_536_000_000, silent: 31_536_000_000 });
  assert.match(r, /ok/, 'a huge limit must not fire at once');
});

test('scheduler: --every above the timer ceiling is refused', async () => {
  const { pullSeconds } = await import('../src/scheduler.mjs');
  assert.throws(() => pullSeconds('3000000'), /at most/);
  assert.equal(pullSeconds('60'), 60);
});

test('schema: a tracker kind the engine cannot build is refused, and every default limit can be set', () => {
  assert.ok(errs('config', { adapters: { tracker: { kind: 'trello' } } }).length > 0);
  assert.deepEqual(errs('config', { adapters: { tracker: { kind: 'local' } }, limits: { sweepLookbackHours: 48 } }), []);
});

test('schema: a list of bad needs names is reported by its items, not as "expected string"', () => {
  const out = check('result', { status: 'blocked', result: 'x', needs: ['Needs more cores', 'a b'] });
  assert.ok(out.length > 0);
  assert.ok(!out.some(e => /expected string, got array/.test(e)), out.join('; '));
  assert.ok(out.some(e => /needs\[0\]/.test(e)), out.join('; '));
});
