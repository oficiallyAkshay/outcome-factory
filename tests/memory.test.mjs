import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePs, parseXpc, nameOf, groupMemory, biggest, formatMemory, readMemory } from '../src/memory.mjs';

// A fake `ps -axo pid=,ppid=,rss=,command=` of one app, its serve, two jobs and processes that are none of these. rss in KiB.
const PS = `
    1     0   1000 /sbin/launchd
  100     1  20480 /Applications/Outcome Factory.app/Contents/MacOS/OutcomeFactory
  110     1 102400 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent
  111     1  10240 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU
  120     1  99999 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent
  200   100 307200 /usr/local/bin/node /opt/x/Library/Application Support/Outcome Factory/engine/current/bin/of.mjs serve
  201   200   2048 git fetch origin
  300   200  51200 /usr/local/bin/node --disable-warning=ExperimentalWarning /x/src/job-process.mjs --db /x/of.db --run A-1#5 --engine /x/engine.mjs
  301   300  30720 /usr/local/bin/node -e const job = Number(process.argv[1]);\\012const groups = new Set(); 300
  302   300 256000 /opt/x/.local/bin/claude -p --output-format stream-json --verbose
  303   302  20480 /opt/x/.local/bin/uv tool uvx workspace-mcp --single-user
  304   303  40960 /opt/x/.cache/uv/python3 -m workspace_mcp
  305   302   1024 /bin/zsh -c source snapshot.sh && npm test
  306   305 409600 /usr/local/bin/node --test tests/a.test.mjs
  307   302  10240 /usr/local/bin/node /x/mcp/server.mjs --stdio
  400   200  40960 /usr/local/bin/node --disable-warning=ExperimentalWarning /x/src/job-process.mjs --db /x/of.db --run B-2#6 --engine /x/engine.mjs
  401   400   4096 gh pr view 12
  500     1 30720 /usr/local/bin/node -e const job = Number(process.argv[1]);\\012const groups = new Set(); 400
  900     1 512000 /opt/x/Library/Application Support/Claude/claude-code/claude.app/Contents/MacOS/claude --output-format stream-json
`;

const XPC = `
	subdomain = {
		     110      - 	com.apple.WebKit.WebContent.8FDE922C-A0DA-41D2-8463-A07D02325F2C
		       0      - 	com.apple.WebKit.WebContent
		     111      - 	com.apple.WebKit.GPU.5C5272E1-3462-476F-BA52-2F83AE9893A2
		com.apple.WebKit.GPU
	}
`;

const kib = (g, name) => g.parts.find(p => p.part === name)?.rss;
const jobPart = (j, name) => j.parts.find(p => p.part.startsWith(name))?.rss;

test('memory groups a fake process list by part: serve, app window, web view, and per job wrapper, agent, tool servers', () => {
  const procs = parsePs(PS);
  assert.equal(procs.length, 19);
  assert.deepEqual(parseXpc(XPC), [110, 111]);
  const g = groupMemory(procs, { serve: 200, web: parseXpc(XPC) });
  assert.equal(kib(g, 'serve'), 307200);
  assert.equal(kib(g, 'serve children'), 2048);
  assert.equal(kib(g, 'app window'), 20480, "the app is serve's parent");
  assert.equal(kib(g, 'app web view'), 102400 + 10240, 'only the web view launchd lists under the app, not another WebContent');
  assert.deepEqual(g.jobs.map(j => j.run), ['A-1#5', 'B-2#6']);
  const [a, b] = g.jobs;
  assert.equal(jobPart(a, 'wrapper'), 51200);
  assert.equal(jobPart(a, 'agent (claude)'), 256000);
  assert.equal(jobPart(a, 'tool server workspace-mcp'), 20480 + 40960, "a tool server's own children count in it");
  assert.equal(jobPart(a, 'tool server server'), 10240);
  assert.equal(jobPart(a, 'agent commands'), 1024 + 409600);
  assert.equal(jobPart(a, 'wrapper helpers (group watcher)'), 30720);
  assert.equal(a.rss, 51200 + 256000 + 61440 + 10240 + 410624 + 30720);
  assert.equal(jobPart(b, 'agent (claude)'), undefined, 'a job between agent steps has no agent');
  assert.equal(jobPart(b, 'wrapper helpers (gh, group watcher)'), 4096 + 30720, 'a watcher left at pid 1 goes to the job its argument names');
  assert.equal(g.total, procs.filter(p => ![1, 120, 900].includes(p.pid)).reduce((s, p) => s + p.rss, 0), 'launchd, a stray web view and a desktop claude are no part');
  assert.deepEqual(biggest(g).map(x => [x.part, x.n]), [['agent commands', 1], ['serve', 1], ['agent (claude)', 1]]);
  const text = formatMemory(g);
  assert.match(text, /^serve\s+300\.0$/m);
  assert.match(text, /^job A-1#5 \(pid 300\)\s+801\.0$/m);
  assert.match(text, /^total \(2 jobs\)/m);
});

test('memory names a process by the script or package its runtime runs', () => {
  assert.equal(nameOf('/opt/x/.local/bin/uv tool uvx workspace-mcp --single-user'), 'workspace-mcp');
  assert.equal(nameOf('/usr/local/bin/node /x/mcp/server.mjs --stdio'), 'server');
  assert.equal(nameOf('npx -y @scope/some-mcp'), 'some-mcp');
  assert.equal(nameOf('/bin/zsh -c ls'), 'command');
  assert.equal(nameOf('/usr/bin/git fetch'), 'git');
  assert.equal(nameOf('/usr/local/bin/node --inspect'), 'node');
});

test('memory reads the live tree through ps and launchctl, with no app when serve runs on its own', () => {
  const calls = [];
  const run = (cmd, args) => { calls.push(cmd); return cmd === 'ps' ? PS.replace('  200   100', '  200     1') : XPC; };
  const g = readMemory({ run });
  assert.equal(kib(g, 'serve'), 307200, 'serve is found by its command when no claim names it');
  assert.equal(kib(g, 'app window'), undefined);
  assert.deepEqual(calls, ['ps']);
});

// The memory log and the two numbers read from it.
import { mkdtempSync, readFileSync as readF, writeFileSync as writeF } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reading, append, mark, markOnce, readLog, windowMax, overheadMax, KEEP_MS } from '../src/memory-log.mjs';

const H = 3600_000, NOW = 1_800_000_000_000;
const rowsOf = (hours, jobs, web, rest = 100) => Array.from({ length: hours * 12 + 1 }, (_, i) => ({ t: NOW - (hours * H) + i * 300_000, jobs, agents: 5, parts: { 'app web view': web, serve: rest } }));

test('reading sums the parts by name in bytes and keeps agents apart', () => {
  const r = reading(groupMemory(parsePs(PS), { serve: 200, web: [110, 111] }), 5);
  assert.equal(r.jobs, 2);
  assert.equal(r.parts['app web view'], (102400 + 10240) * 1024);
  assert.equal(r.parts.serve, 307200 * 1024);
  assert.ok(r.agents >= 256000 * 1024 && !('agent (claude)' in r.parts));
});

test('reading keeps the engine CPU when given a number', () => {
  const g = groupMemory(parsePs(PS), { serve: 200, web: [110, 111] });
  assert.equal(reading(g, 5, 42.5).cpu, 42.5);
  assert.ok(!('cpu' in reading(g, 5)));
});

test('window prints the highest web view of the last 24 hours', () => {
  const rows = rowsOf(22, 1, 500); rows[40].parts['app web view'] = 900;
  assert.equal(windowMax(rows, NOW), 900);
});

test('under 20 hours of readings each prints an error and no number', () => {
  const rows = rowsOf(10, 9, 500);
  assert.throws(() => windowMax(rows, NOW), /at least 20/);
  assert.throws(() => overheadMax(rows, NOW), /at least 20/);
  assert.throws(() => windowMax([], NOW), /at least 20/);
});

test('overhead reads only readings with eight or more jobs and errors with none', () => {
  const rows = rowsOf(22, 3, 500);
  assert.throws(() => overheadMax(rows, NOW), /8 or more jobs/);
  rows[5].jobs = 8; rows[5].parts.serve = 7000;
  rows[6].jobs = 7; rows[6].parts.serve = 99999;
  assert.equal(overheadMax(rows, NOW), 7500);
});

test('overhead looks back to the last switch: a switch 5 hours ago leaves too little to read', () => {
  const rows = rowsOf(30, 9, 500); rows[10].parts.serve = 50000;
  const sw = [...rows, { t: NOW - 5 * H, mark: 'x' }].sort((a, b) => a.t - b.t);
  assert.throws(() => overheadMax(sw, NOW), /at least 20/);
  assert.equal(overheadMax([...rows, { t: NOW - 25 * H, mark: 'x' }], NOW), 600); // the 50000 reading is before the switch
  assert.equal(overheadMax(rows, NOW), 50500); // no switch: 7 days back
});

test('the log appends, keeps 14 days and stays small', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'ml-')), 'memory-log.jsonl');
  writeF(f, `${JSON.stringify({ t: NOW - KEEP_MS - 1, jobs: 0, parts: {} })}\nnot json\n`);
  append(f, { t: NOW, jobs: 1, agents: 0, parts: { serve: 1 } }, NOW);
  mark(f, 'cut', NOW + 1);
  const rows = readLog(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].mark, 'cut');
  assert.ok(readF(f, 'utf8').length < 300);
});

test("a job's own watcher that is a shell is named, and one left at pid 1 goes to its job", () => {
  const cmd = '/bin/sh -c job=$1; while kill -0 "$job"; do sleep 0.3; done of-group-watcher 300 file:///x/group-track.mjs /tmp/of-groups-a tag /usr/bin/node';
  assert.equal(nameOf(cmd), 'group watcher');
  const procs = parsePs(`${PS}\n 950 1 1024 ${cmd}`);
  const g = groupMemory(procs, { serve: 200, web: [110, 111] });
  assert.equal(jobPart(g.jobs.find(j => j.pid === 300), 'wrapper helpers (group watcher)'), 30720 + 1024);
});

test('a tool server counts with its agent, never as factory overhead', () => {
  const r = reading(groupMemory(parsePs(PS), { serve: 200, web: [110, 111] }), 5);
  assert.ok(!Object.keys(r.parts).some(k => k.startsWith('tool server')));
  assert.ok(r.agents >= (256000 + 20480 + 40960 + 10240) * 1024);
});

test('an agent under a launcher, a second agent and a codex agent count as agents, never as wrapper helpers', () => {
  const ps = parsePs(`
  10    1  1000 /usr/local/bin/node /x/bin/of.mjs serve
  20   10 50000 /usr/local/bin/node /x/src/job-process.mjs --db /x/of.db --run C-1#1 --engine /x/engine.mjs
  21   20  2000 /usr/bin/env OF_X=1 /opt/x/.local/bin/claude -p
  22   21 200000 /opt/x/.local/bin/claude -p --output-format stream-json
  23   22  3000 /bin/zsh -c npm test
  24   20 150000 /opt/x/.local/bin/claude -p --model review
  25   20 100000 /usr/local/bin/codex exec -
  26   20   4000 gh pr view 1
`);
  const g = groupMemory(ps, { serve: 10 });
  const j = g.jobs[0];
  assert.equal(jobPart(j, 'agent (claude)'), 2000 + 200000 + 150000 + 100000);
  assert.equal(jobPart(j, 'agent commands'), 3000);
  assert.equal(jobPart(j, 'wrapper helpers'), 4000, 'only gh is a helper');
  assert.equal(j.rss, 50000 + 2000 + 200000 + 150000 + 100000 + 3000 + 4000, 'each process counts once');
});

test('overhead counts a reading with many jobs as eight jobs: only the job parts shrink', () => {
  const rows = rowsOf(22, 3, 500);
  rows[5].jobs = 24; rows[5].parts = { serve: 1000, wrapper: 2400, 'wrapper helpers': 1200 };
  assert.equal(overheadMax(rows, NOW), 1000 + 800 + 400);
});

test('markOnce marks a new label and skips a repeat of the last one', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'memlog-')), 'memory-log.jsonl');
  assert.equal(markOnce(f, 'engine start 1.0.0', NOW), true);
  assert.equal(markOnce(f, 'engine start 1.0.0', NOW + 1), false);
  assert.equal(markOnce(f, 'engine start 1.0.1', NOW + 2), true);
  assert.equal(readLog(f).length, 2);
});
