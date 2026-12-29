// One ticket door (docs/filing.md): a session files a new outcome or ticket with `outcome-factory file <plan file>`, never by a
// direct tracker write. This file is the Claude Code PreToolUse hook that refuses such a write (the tool call on stdin, exit 2 with
// the reason on stderr, which Claude Code shows the session in place of the write), and the install of that hook in a repository.
// The engine installs it in every repository of adapters.repos (installFilingHooks), so a session in any of them meets it, not only
// one in this repository (2026-12-20: a filing from another repository skipped every rule).
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachmentRefusal } from './attachment-refusal.mjs';

const SELF = fileURLToPath(import.meta.url);
export const MATCHER = 'mcp__.*__(save_issue|create_issue|CreateIssue|update_issue|UpdateIssue)';
export const DOOR = 'outcome-factory file <plan file>';
// The door as a command that runs wherever this engine is installed: this Node and this install's own CLI by full path, since
// `outcome-factory` is not on the command path of every Mac (2026-12-20: a desktop session found no such command).
const BIN = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
export const doorCommand = () => `"${process.execPath}" "${BIN}" file <plan file>`;

// Why a tracker write is refused, or null. A write with an id edits an existing ticket and goes through (an update tool always
// edits); one with none makes a new outcome or ticket, which only the door may file.
export function writeRefusal(tool, input) {
  if (!/^mcp__.*__(save_issue|create_issue|CreateIssue)$/.test(tool ?? '') || input?.id || input?.issue?.id) return null;
  const files = attachmentRefusal(input?.description, input?.links, input?.attachments);
  if (files) return `Not saved: ${files}`;
  const what = /^\s*parent:/i.test(input?.title ?? '') ? 'a new outcome' : 'a new ticket';
  return `Not saved: ${what} is filed only through the one ticket door. Write the filing plan and run \`${doorCommand()}\` (the same as \`${DOOR}\`), then read the receipt (docs/filing.md). An edit of an existing ticket (one with its id) is not refused.`;
}

const hookCommand = () => `"${process.execPath}" "${SELF}"`;
const ours = h => (h?.hooks ?? []).some(x => String(x?.command ?? '').includes('filing-hook.mjs'));

// Puts the hook in <repo>/.claude/settings.local.json, the repository's own local settings that git does not carry, beside what is
// there; an older copy of it is replaced. Returns null when it is in place, else why it cannot be.
export function installFilingHook(repo) {
  try {
    if (!repo || !existsSync(repo)) return `no folder at ${repo}`;
    const dir = join(repo, '.claude'), file = join(dir, 'settings.local.json');
    let s = {};
    if (existsSync(file)) {
      try { s = JSON.parse(readFileSync(file, 'utf8') || '{}'); } catch { return `${file} is not JSON`; }
      if (!s || typeof s !== 'object' || Array.isArray(s)) return `${file} is not a settings object`;
    }
    const pre = (s.hooks ??= {}).PreToolUse ??= [];
    if (!Array.isArray(pre)) return `hooks.PreToolUse in ${file} is not a list`;
    const entry = { matcher: MATCHER, hooks: [{ type: 'command', command: hookCommand() }] };
    const next = [...pre.filter(h => !ours(h)), entry];
    if (JSON.stringify(next) !== JSON.stringify(pre)) {
      s.hooks.PreToolUse = next;
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
    }
    // A clone's own exclude list keeps the file out of a commit (it names this machine's paths).
    if (statSync(join(repo, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
      const exclude = join(repo, '.git', 'info', 'exclude'), had = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
      if (!had.split('\n').includes('.claude/settings.local.json')) {
        mkdirSync(join(repo, '.git', 'info'), { recursive: true });
        appendFileSync(exclude, `${had && !had.endsWith('\n') ? '\n' : ''}.claude/settings.local.json\n`);
      }
    }
    return null;
  } catch (e) { return e.message; }
}

// Every repository of adapters.repos ({ name: { path } }): one line for each it cannot install in.
export const installFilingHooks = repos => Object.entries(repos ?? {}).flatMap(([name, r]) => {
  const why = installFilingHook(r?.path);
  return why ? [`filing hook: cannot install in ${name}: ${why}`] : [];
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let call = {};
  try { call = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch {}
  const why = writeRefusal(call.tool_name, call.tool_input);
  if (why) { console.error(why); process.exitCode = 2; }
  // An edit still meets the link rule: a link between tickets of two outcomes is refused with the outcome link to use.
  else if (new RegExp(`^(${MATCHER})$`).test(call.tool_name ?? '')) {
    const { linkCheck } = await import('../scripts/check-filing.mjs');
    const found = await linkCheck(call.tool_input);
    if (found.length) { console.error(`Not saved (docs/filing.md).\n${found.map(p => `${p.field}: ${p.text}`).join('\n')}`); process.exitCode = 2; }
  }
}
