// Every GitHub call of the engine goes through one kernel (src/github-kernel.mjs), which picks the sign-in, asks again with the
// ETag, waits on a spent limit and counts. No file in src, bin or adapters may start `gh` or name api.github.com unless it is
// listed here with the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = d => readdirSync(join(root, d), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(`${d}/${e.name}`) : /\.(mjs|js)$/.test(e.name) ? [`${d}/${e.name}`] : []));

// 'gh' handed on as a command (not compared with, and not only named to writeKind), a shell line that starts it, or the API's host.
const CALLS = [/(?<!writeKind\()(?<![!=]== )(?<![!=]==)(['"`])gh\1\s*[,\])]/, /return (['"`])gh\1/, /\b(exec|execSync|execFile|execFileSync|spawn|spawnSync)\(\s*(['"`])gh\b/, /api\.github\.com/];
const calls = line => !line.trim().startsWith('//') && CALLS.some(r => r.test(line));

// [file, the lines of it that may, why]
const ALLOWED = [
  ['src/github-kernel.mjs', /./, 'the kernel: the one maker of GitHub calls'],
  ['adapters/github.mjs', /./, 'the adapter hands its commands to the kernel; it cannot import it, so the command name stays in it'],
  ['adapters/agent/gh-shim.mjs', /./, 'the gh a job runs: it takes the limiter turn and then starts the real gh'],
  ['adapters/agent/job-gh.mjs', /./, 'writes the job folder’s gh, which runs the shim'],
  ['adapters/tracker/github-issues.mjs', /api\.github\.com\/graphql|'gh', \['auth', 'token'\]/, 'the tracker has its own token (GITHUB_TOKEN, or the gh sign-in) and its own limit; its mutations are GraphQL request bodies the kernel cannot tell from reads'],
  ['src/github-kernel-socket.mjs', /op: 'gh'/, 'the name of the request a job sends to the kernel'],
  ['src/update.mjs', /api\.github\.com\/repos\/\$\{repo\}\/releases\/latest/, 'the release check with no sign-in at all'],
  ['src/setup.mjs', /run\('gh', \['auth', 'status'\]\)/, 'doctor asks whether gh is signed in: a local question'],
  ['src/webhooks.mjs', /refuseSkipped\(toKernel\)\('gh'/, 'the limiter check reads the command name; the runner is the kernel'],
  ['src/open-stream.mjs', /guarded\('gh', args|cmd === 'gh'/, 'guarded hands gh to the kernel'],
];

test('no file starts gh or names api.github.com outside the allow list', () => {
  const bad = [];
  for (const file of ['src', 'bin', 'adapters'].flatMap(files)) {
    readFileSync(join(root, file), 'utf8').split('\n').forEach((line, i) => {
      if (calls(line) && !ALLOWED.some(([f, may]) => f === file && may.test(line))) bad.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(bad, [], 'send the call through the GitHub kernel (kernel.get or kernel.gh), or list it here with the reason');
});

test('each entry of the allow list still matches a line, and has a reason', () => {
  for (const [file, may, why] of ALLOWED) {
    assert.ok(why.length > 10, file);
    if (file === 'adapters/github.mjs') continue; // may stop naming the command altogether
    assert.ok(readFileSync(join(root, file), 'utf8').split('\n').some(l => calls(l) && may.test(l)), `${file}: nothing left to allow, take the entry out`);
  }
});

test('the check sees the ways a call was made before', () => {
  for (const line of ["await run('gh', ['api', path]);", "execFileSync('gh', ['auth', 'token'])", "const API = 'https://api.github.com';", "spawn(\"gh\", args)"]) assert.ok(calls(line), line);
  for (const line of ["if (cmd !== 'gh') return null;", "const kind = writeKind('gh', args);", "// run('gh', x)", "line('gh auth', true)"]) assert.ok(!calls(line), line);
});
