// The old note scripts and the switch back to them are gone: Shipsheet makes the release and checks each pull request. This
// fails if one of them, or the RELEASE_WITH setting, comes back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const at = p => new URL(`../${p}`, import.meta.url);
const read = p => readFileSync(at(p), 'utf8');

test('no old note script or its rewrite list is in scripts/', () => {
  for (const f of ['next-version.mjs', 'release-notes.mjs', 'note-check.mjs', 'note-rewrites.json'])
    assert.ok(!existsSync(at(`scripts/${f}`)), `scripts/${f} is back`);
});

test('the release workflow has no old step, no RELEASE_WITH switch and no old script in RELEASE_PATHS', () => {
  const wf = read('.github/workflows/release.yml');
  assert.doesNotMatch(wf, /RELEASE_WITH|the old scripts|next-version|release-notes\.mjs|note-rewrites/);
  assert.match(wf, /uses: outcome-factory\/shipsheet@[0-9a-f]{40}\n\s+with:\n\s+mode: release/);
});

test('no code, workflow or guide of the engine names an old note script or the switch', () => {
  const files = ['AGENTS.md', '.github/CONTRIBUTING.md', '.github/pull_request_template.md', 'docs/guides/release.md', 'package.json',
    ...['scripts', 'src', 'bin', 'adapters'].flatMap(d => readdirSync(at(d), { recursive: true }).filter(f => /\.(mjs|json)$/.test(f)).map(f => `${d}/${f}`)),
    ...readdirSync(at('.github/workflows')).map(f => `.github/workflows/${f}`)];
  for (const f of files) assert.doesNotMatch(read(f), /next-version\.mjs|release-notes\.mjs|note-check\.mjs|note-rewrites\.json|RELEASE_WITH/, `${f} names an old note script`);
});
