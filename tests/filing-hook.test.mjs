// One ticket door (src/filing-hook.mjs): the engine installs the save hook in every repository of adapters.repos, and the hook
// refuses a session's direct tracker write of a new outcome or ticket, naming `outcome-factory file`. An edit goes through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFilingHooks, writeRefusal } from '../src/filing-hook.mjs';

// A clone of a repository other than this one, as adapters.repos lists it.
const otherRepo = () => {
  const path = mkdtempSync(join(tmpdir(), 'of-other-repo-'));
  mkdirSync(join(path, '.git', 'info'), { recursive: true });
  return path;
};
const settingsOf = path => JSON.parse(readFileSync(join(path, '.claude', 'settings.local.json'), 'utf8'));
// The hook as Claude Code runs it in that repository: the command from its settings, the tool call on stdin.
const runHook = (path, tool_name, tool_input) => {
  const h = settingsOf(path).hooks.PreToolUse.find(x => new RegExp(`^(${x.matcher})$`).test(tool_name));
  if (!h) return { status: 0, stderr: '' };
  return spawnSync('/bin/sh', ['-c', h.hooks[0].command], { cwd: path, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input }), encoding: 'utf8' });
};
const save = 'mcp__claude_ai_Linear__save_issue';
const ticket = { team: 'A', parentId: 'A-1', title: 'Draw the blocker wire [waits-are-visible]', state: 'Todo', labels: ['repo:r'] };

test('in another repository, a session\'s direct write of a new ticket under an outcome is refused with the door named', () => {
  const path = otherRepo();
  assert.deepEqual(installFilingHooks({ other: { path } }), []);
  const r = runHook(path, save, ticket);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /outcome-factory file <plan file>/);
  const outcome = runHook(path, 'mcp__linear__create_issue', { title: 'Parent: you see waits', parentId: undefined });
  assert.equal(outcome.status, 2);
  assert.match(outcome.stderr, /a new outcome/);
  assert.equal(runHook(path, save, { id: 'A-9', title: 'Draw it better' }).status, 0, 'an edit of an existing ticket is not refused');
  assert.equal(runHook(path, 'Bash', ticket).status, 0, 'other tools pass');
});

test('the install keeps the repository\'s own settings, adds the hook once, and keeps the file out of git', () => {
  const path = otherRepo();
  mkdirSync(join(path, '.claude'));
  writeFileSync(join(path, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] } }));
  writeFileSync(join(path, '.git', 'info', 'exclude'), '# theirs');
  installFilingHooks({ other: { path } });
  installFilingHooks({ other: { path } });
  const s = settingsOf(path);
  assert.deepEqual(s.permissions, { allow: ['Bash(ls)'] });
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.equal(s.hooks.PreToolUse.filter(h => h.hooks[0].command.includes('filing-hook.mjs')).length, 1);
  assert.equal(readFileSync(join(path, '.git', 'info', 'exclude'), 'utf8'), '# theirs\n.claude/settings.local.json\n');
});

test('a repository the hook cannot go into is named in one line, and its file is left as it was', () => {
  const bad = otherRepo();
  mkdirSync(join(bad, '.claude'));
  writeFileSync(join(bad, '.claude', 'settings.local.json'), '{ not json');
  const lines = installFilingHooks({ gone: { path: join(tmpdir(), 'of-no-such-repo-x') }, bad: { path: bad } });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^filing hook: cannot install in gone: no folder at /);
  assert.match(lines[1], /^filing hook: cannot install in bad: .* is not JSON$/);
  assert.equal(readFileSync(join(bad, '.claude', 'settings.local.json'), 'utf8'), '{ not json');
});

test('only a new write is refused: an edit and another tool are not', () => {
  assert.match(writeRefusal(save, ticket), /a new ticket .* `outcome-factory file <plan file>`/);
  assert.match(writeRefusal(save, { title: 'Parent: x' }), /a new outcome/);
  assert.equal(writeRefusal(save, { ...ticket, id: 'A-2' }), null);
  assert.equal(writeRefusal('mcp__linear__get_issue', ticket), null);
});

test('a direct write of a new ticket that links a tracker attachment is refused with the branch way named; an edit and a plain ticket are not', () => {
  const link = 'https://uploads.linear.app/aaaa/bbbb/design.zip';
  const why = writeRefusal(save, { ...ticket, description: `See ${link}` });
  assert.match(why, /tracker attachment/);
  assert.match(why, /branch of a private repository/);
  assert.match(writeRefusal(save, { ...ticket, links: [{ url: link, title: 'design' }] }), /tracker attachment/);
  assert.match(writeRefusal(save, ticket), /one ticket door/);
  assert.equal(writeRefusal(save, { id: 'A-9', description: link }), null, 'an edit of an existing ticket is not refused');
});
