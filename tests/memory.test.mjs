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
  200   100 307200 /usr/local/bin/node /Users/x/Library/Application Support/Outcome Factory/engine/current/bin/of.mjs serve
  201   200   2048 git fetch origin
  300   200  51200 /usr/local/bin/node --disable-warning=ExperimentalWarning /x/src/job-process.mjs --db /x/of.db --run A-1#5 --engine /x/engine.mjs
  301   300  30720 /usr/local/bin/node -e const job = Number(process.argv[1]);\\012const groups = new Set(); 300
  302   300 256000 /Users/x/.local/bin/claude -p --output-format stream-json --verbose
  303   302  20480 /Users/x/.local/bin/uv tool uvx workspace-mcp --single-user
  304   303  40960 /Users/x/.cache/uv/python3 -m workspace_mcp
  305   302   1024 /bin/zsh -c source snapshot.sh && npm test
  306   305 409600 /usr/local/bin/node --test tests/a.test.mjs
  307   302  10240 /usr/local/bin/node /x/mcp/server.mjs --stdio
  400   200  40960 /usr/local/bin/node --disable-warning=ExperimentalWarning /x/src/job-process.mjs --db /x/of.db --run B-2#6 --engine /x/engine.mjs
  401   400   4096 gh pr view 12
  500     1 30720 /usr/local/bin/node -e const job = Number(process.argv[1]);\\012const groups = new Set(); 400
  900     1 512000 /Users/x/Library/Application Support/Claude/claude-code/claude.app/Contents/MacOS/claude --output-format stream-json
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
  assert.equal(nameOf('/Users/x/.local/bin/uv tool uvx workspace-mcp --single-user'), 'workspace-mcp');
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
