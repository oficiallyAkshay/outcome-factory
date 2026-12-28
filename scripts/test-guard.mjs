// The check of the shared test process (scripts/test.mjs): all the files in tests/ that are not isolated run in one Node
// process, so a test that changes something the process shares and does not put it back changes what later files see.
// snapshot() reads what a test may change; changes() names what differs. The environment is named by variable name, never value.
import { END, put } from './test-failed.mjs';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';

// The globals that tests replace.
const WATCHED = [
  ['fetch', () => globalThis.fetch], ['Date', () => globalThis.Date], ['Date.now', () => Date.now], ['Math.random', () => Math.random],
  ['setTimeout', () => globalThis.setTimeout], ['setInterval', () => globalThis.setInterval], ['console.log', () => console.log],
  ['console.error', () => console.error], ['process.exit', () => process.exit], ['process.stdout.write', () => process.stdout.write],
];

// One turn of the event loop first, so a close under way is not counted as an open timer or server.
export async function snapshot() {
  await turn();
  const resources = {};
  for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] || 0) + 1;
  return { env: { ...process.env }, cwd: process.cwd(), globals: WATCHED.map(([name, get]) => [name, get()]), resources };
}

// What is different in `after`, as a list of "key: sentence" lines; the key names the thing, the sentence says what changed.
export function changes(before, after) {
  const out = [];
  for (const k of new Set([...Object.keys(before.env), ...Object.keys(after.env)])) {
    if (before.env[k] === after.env[k]) continue;
    out.push([`env:${k}`, `the environment variable ${k} was ${before.env[k] === undefined ? 'added' : after.env[k] === undefined ? 'removed' : 'changed'}`]);
  }
  if (before.cwd !== after.cwd) out.push(['cwd', 'the working folder changed']);
  before.globals.forEach(([name, v], i) => { if (v !== after.globals[i][1]) out.push([`global:${name}`, `${name} was replaced`]); });
  // Only a resource that is open and was not before counts: a test may close one that a hook opened.
  for (const [r, n] of Object.entries(after.resources)) {
    const more = n - (before.resources[r] || 0);
    if (more > 0) out.push([`resource:${r}`, `${more} ${r} resource${more > 1 ? 's are' : ' is'} still open (a timer or a server left running)`]);
  }
  return out;
}

// Registers the hooks on the root test: every test of every shared file is checked, and the end of the run once more.
// `pristine` is the state before any file loaded; `loadedBy` maps a key a file changed while it loaded to that file; `where`
// names the file of a test. A change made by a hook and undone by an after hook is allowed: only what is still changed at
// the end of the run, or what one test changed and did not undo itself, fails.
export function guard({ beforeEach, afterEach, after }, { pristine, loadedBy, where }) {
  const open = [];
  const since = new Map(); // a key that differs from the pristine state at a test -> the file of the first test that saw it
  const reported = new Set();
  beforeEach(async t => {
    const now = await snapshot();
    const diff = new Set(changes(pristine, now).map(([k]) => k));
    for (const k of diff) if (!since.has(k)) since.set(k, where(t));
    for (const k of [...since.keys()]) if (!diff.has(k)) since.delete(k);
    open.push(now);
  });
  // The check is a hook of the test that runs last: a test's own t.after cleanup runs after the afterEach hooks, so a check there would miss it.
  afterEach(t => t.after(async () => {
    // A mock the test made is put back after the hooks too, so put it back first: using t.mock is not a leak.
    t.mock?.restoreAll();
    t.mock?.timers?.reset?.();
    const was = open.pop();
    let found = changes(was, await snapshot());
    // A server that is closing, with its idle connections, needs a few turns to be gone: give a resource that is still open up to 100 ms.
    for (let i = 0; i < 5 && found.some(([k]) => k.startsWith('resource:')); i++) { await sleep(20); found = changes(was, await snapshot()); }
    if (!found.length) return;
    for (const [k] of found) reported.add(k);
    throw new Error(`the test "${t.name}" in ${where(t)} left the shared test process changed: ${found.map(([, s]) => s).join('; ')}. Put it back in the test (or in an after hook), or list the file in tests/isolated.txt with its reason.`);
  }));
  after(async () => {
    const left = changes(pristine, await snapshot()).filter(([k]) => !reported.has(k));
    if (!left.length) return put(END); // read by scripts/test.mjs
    process.exitCode = 1; // a failed hook of the root test does not always fail the run
    throw new Error(`the shared test process ends changed and nothing put it back: ${left.map(([k, s]) => `${s} (by ${loadedBy.get(k) ? `${loadedBy.get(k)}, when it loaded` : `a hook of ${since.get(k) || 'an unknown file'}`})`).join('; ')}. Put it back in an after hook, or list the file in tests/isolated.txt with its reason.`);
  });
}
