// The report agent has no copy of schemas/report.json, so the prompt spells out each list item's fields. 71 reports in 48 hours
// were refused once for plain strings or wrong fields (2026-12-12). This keeps the prompt's shapes equal to the schema's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const schema = JSON.parse(readFileSync(new URL('../schemas/report.json', import.meta.url)));
const prompt = readFileSync(new URL('../template/index/report.md', import.meta.url), 'utf8');
const D = schema.$defs;
const shown = name => {
  const m = prompt.match(new RegExp('`' + name + '` `\\{([^}]*)\\}`'));
  assert.ok(m, `the prompt shows the shape of ${name}`);
  return m[1].match(/"([^"]+)"/g).map(x => x.slice(1, -1)).sort();
};
const keys = def => Object.keys(def.properties).sort();

test('the report prompt shows each list item with exactly the schema\'s fields', () => {
  // pullRequests are filled by the engine from the child tickets, so the prompt shows no shape for them.
  for (const k of ['releases', 'files', 'settings']) assert.deepEqual(shown(k), keys(D.changed.properties[k].items), k);
  // `private` is the engine's own mark, read from GitHub when the report opens; the prompt tells the agent to leave it out.
  assert.deepEqual(shown('repos'), keys(D.common.properties.repos.items).filter(k => k !== 'private'));
  assert.match(prompt, /Leave out a repository's `private` mark/);
  assert.deepEqual(shown('timeline'), keys(D.common.properties.timeline.items));
  assert.deepEqual(shown('constraints'), keys(D.common.properties.constraints.items));
  assert.deepEqual(shown('answers'), keys(D.listed.items));
});
