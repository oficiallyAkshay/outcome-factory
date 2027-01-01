// A job loads the engine from the pinned config, but must not depend on live runbook files it does not use:
// a half-written runbook, a duplicate id or a workflow with a runbook's id is skipped for a job (strict for the controller).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function install() {
  const dir = mkdtempSync(join(tmpdir(), 'of-jobcfg-'));
  mkdirSync(join(dir, 'runbooks'));
  writeFileSync(join(dir, 'engine.json'), '{}');
  const good = readFileSync(join(here, '..', 'template', 'runbooks', 'build.json'), 'utf8');
  writeFileSync(join(dir, 'runbooks', 'build.json'), good);
  writeFileSync(join(dir, 'runbooks', 'half.json'), '{ "id": "half", "steps": [');
  writeFileSync(join(dir, 'runbooks', 'dup.json'), good);
  return dir;
}

test('a job skips a runbook file that does not load; the controller load stays strict', () => {
  const dir = install();
  const file = join(dir, 'engine.json');
  assert.throws(() => loadConfig(file));
  const cfg = loadConfig(file, { job: true });
  assert.ok(cfg.runbooks.build);
  assert.deepEqual(Object.keys(cfg.runbooks).sort(), ['audit', 'build', 'design', 'filing', 'proof-check', 'report', 'waiting'], 'the good file and the shipped design and audit runbooks, the built-in filing-only, proof check, report and waiting runbooks; the bad files are skipped');
});

test('the shipped design runbook reads its index files from the engine template, which an older board folder lacks', () => {
  const dir = install();
  const cfg = loadConfig(join(dir, 'engine.json'), { job: true });
  const agents = cfg.runbooks.design.steps.filter(s => s.kind === 'agent');
  assert.ok(agents.length >= 4);
  for (const s of agents) assert.ok(existsSync(s.index), `${s.id} reads ${s.index}`);
});
