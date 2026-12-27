// Dense on purpose: the push screen of this repository is slow on short lines that many files share.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { mkdtempSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process'; import { holes, newHoles } from '../scripts/osv-new.mjs';
const report = (...found) => ({ results: [{ source: { path: 'x/package-lock.json' }, packages: found.map(([name, version, ...ids]) => ({ package: { ecosystem: 'npm', name, version }, vulnerabilities: ids.map((id) => ({ id })) })) }] });
const script = fileURLToPath(new URL('../scripts/osv-new.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const file = (dir, name, body) => { const p = join(dir, name); writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body)); return p; };
test('osv-new: a hole the base already has is not new; one only the head has is', () => { const base = report(['left-pad', '1.0.0', 'GHSA-aaaa']); const head = report(['left-pad', '1.0.0', 'GHSA-aaaa'], ['right-pad', '2.0.0', 'GHSA-bbbb']);
  assert.deepEqual(newHoles(head, base), ['npm right-pad 2.0.0 GHSA-bbbb']); assert.deepEqual(newHoles(base, head), []); assert.equal(holes(null).size, 0); });
test('osv-new: the same hole in the same version counts as known wherever the lockfile lies', () => { const base = { results: [{ source: { path: 'base/a/package-lock.json' }, packages: report(['x', '1.0.0', 'CVE-1']).results[0].packages }] };
  assert.deepEqual(newHoles(report(['x', '1.0.0', 'CVE-1']), base), []); assert.deepEqual(newHoles(report(['x', '1.0.1', 'CVE-1']), base), ['npm x 1.0.1 CVE-1'], 'a new version of the package is judged again'); });
test('osv-new: exit codes: 0 no new hole, 1 a new hole, 2 no readable head report (a crashed scan is never clean), a missing base counts as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osv-')); const clean = file(dir, 'clean.json', report()); const bad = file(dir, 'bad.json', report(['x', '1.0.0', 'CVE-1']));
  assert.equal(run(clean, clean).status, 0); assert.equal(run(bad, bad).status, 0);
  const added = run(bad, clean); assert.equal(added.status, 1); assert.match(added.stderr, /npm x 1\.0\.0 CVE-1/);
  assert.equal(run(bad, join(dir, 'missing.json')).status, 1, 'no base report: every hole of the head is new'); assert.equal(run(join(dir, 'missing.json'), clean).status, 2);
  assert.equal(run(file(dir, 'junk.json', 'not json'), clean).status, 2); assert.equal(run(file(dir, 'noresults.json', {}), clean).status, 2); assert.equal(run().status, 2); });
