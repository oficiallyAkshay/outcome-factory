// The repo-checks workflow: one job, one step for each tool named exactly as the tool, every step runs after a failure, and the blocking tools block.
// The proof of a pull request reads these step names. (Dense on purpose: the push screen of this repository is slow on short lines that many files share.)
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync, readdirSync } from 'node:fs'; import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url)); const text = readFileSync(root + '.github/workflows/repo-checks.yml', 'utf8');
const steps = text.slice(text.indexOf('    steps:')).split(/^ {6}- /m).slice(1).map((s) => ({ name: s.match(/^name: (.+)$/m)?.[1] ?? null, body: s }));
const named = (n) => steps.find((s) => s.name === n);
const TOOLS = ['zizmor', 'actionlint', 'spillproof', 'osv-scanner', 'lychee', 'lychee-outside', 'jscpd', 'knip', 'shellcheck', 'publint', 'agnix']; const WARNS = ['lychee-outside', 'jscpd', 'agnix'];
test('repo-checks: runs on every pull request with no path filter, in one job named repo-checks', () => { assert.match(text, /^on:\n {2}pull_request:\n/m); assert.doesNotMatch(text, /paths(-ignore)?:/);
  assert.deepEqual([...text.slice(text.indexOf('\njobs:')).matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]), ['repo-checks']); });
test('repo-checks: each tool is one step named exactly as the tool, and each step runs even when an earlier one failed', () => { for (const t of TOOLS) { const s = named(t); assert.ok(s, `no step named ${t}`);
  assert.match(s.body, /^ {8}if: \$\{\{ !cancelled\(\) \}\}$/m, `${t} must run after a failed step`); } });
test('repo-checks: the blocking tools can fail the job, and only lychee-outside and jscpd only warn', () => { for (const t of TOOLS) { const warns = /^ {8}continue-on-error: true$/m.test(named(t).body);
  assert.equal(warns, WARNS.includes(t), `${t}: ${WARNS.includes(t) ? 'warns only' : 'blocks'}`); } });
test('repo-checks: a read-only token, no secret, and every action pinned to a full commit that Dependabot can raise', () => { assert.match(text, /^permissions: \{ contents: read \}$/m); assert.doesNotMatch(text, /secrets\./);
  const uses = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]); assert.ok(uses.length >= 6); for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a commit`);
  const dependabot = readFileSync(root + '.github/dependabot.yml', 'utf8'); for (const e of ['github-actions', 'npm', 'pip']) assert.match(dependabot, new RegExp(`package-ecosystem: ${e}`));
  const tools = JSON.parse(readFileSync(root + '.github/tools/package.json', 'utf8')); for (const v of Object.values(tools.devDependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, 'an exact version');
  assert.ok(readdirSync(root + '.github/tools').includes('package-lock.json'));
  for (const l of readFileSync(root + '.github/tools/requirements.txt', 'utf8').trim().split('\n')) assert.match(l, /^[\w-]+==[\d.]+$/); });
test('repo-checks: no other workflow runs one of these tools again', () => { for (const f of readdirSync(root + '.github/workflows').filter((n) => n !== 'repo-checks.yml')) {
  const other = readFileSync(root + '.github/workflows/' + f, 'utf8').replace(/#.*$/gm, ''); // the comments may name a tool
  assert.doesNotMatch(other, /spillproof@|zizmor|actionlint|osv-scanner|lychee|jscpd|knip|publint|shellcheck /, `${f} runs a tool of repo-checks`); } });
test('repo-checks: CodeQL warns and never holds a merge', () => { const codeql = readFileSync(root + '.github/workflows/codeql.yml', 'utf8');
  assert.match(codeql, /^ {4}continue-on-error: true/m); assert.match(codeql, /languages: javascript-typescript/);
  assert.match(codeql, /^on:\n  push: \{ branches: \[main\] \}\n  schedule:/m, 'main only, not a pull request');
  assert.match(codeql, /cancel-in-progress: false/, 'a scan of main goes to its end'); });
