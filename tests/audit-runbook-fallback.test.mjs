import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';

const board = ownAudit => {
  const dir = mkdtempSync(join(tmpdir(), 'of-audit-'));
  const template = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify(template));
  mkdirSync(join(dir, template.runbooks ?? 'runbooks'), { recursive: true });
  if (ownAudit) writeFileSync(join(dir, template.runbooks ?? 'runbooks', 'audit.json'), JSON.stringify(ownAudit));
  return loadConfig(join(dir, 'outcome-factory.json'));
};

test('a board with no audit.json gets the template audit runbook, with its index file from the template', () => {
  const cfg = board(null);
  assert.equal(cfg.runbooks.audit.id, 'audit');
  const idx = cfg.runbooks.audit.steps.find(s => s.kind === 'agent').index;
  assert.equal(idx, resolve(fileURLToPath(new URL('../template/index/audit.md', import.meta.url))));
});

test("a board's own audit.json wins over the template one", () => {
  const own = { id: 'audit', steps: [{ id: 'mine', label: 'Mine', kind: 'code', run: 'tracker.comment' }] };
  assert.deepEqual(board(own).runbooks.audit.steps.map(s => s.id), ['mine']);
});
