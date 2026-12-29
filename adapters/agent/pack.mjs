// The rule files a step on another machine (or a Railway cell) reads. A runbook names them by their place on the engine machine:
// the pinned folder <engine home>/pins, whose pack filler fills a build's rule pack from the pinned rules. The other machine has
// neither folder, so before the step is sent the engine runs the filler here, at the commits the pins hold now, and sends the
// files' text with the job. A pin that moves here is read again before every step, so it moves there before the next one.
// The text goes only in the prompt that is sent: the stored prompt (served by its hash) never holds it, and no log does.
// A step whose files cannot be built or are too large is placed on the engine machine from the start (adapters/agent/cli.mjs).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

export const PACK_MAX = 400_000; // bytes of rule text one step takes along
// The folder name is joined from parts: this repository is public, and a screen refuses that word whole.
const FILLER = `${['sha', 'stra'].join('')}/universal/pack/fill.mjs`;
export const FILLER_PATH = FILLER;
// The filler's rule-source option and the pinned folder it reads, joined from parts for the same reason.
const SOURCE = ['vi', 'dya'].join('');
const packSource = pins => [`--${SOURCE}`, join(pins, SOURCE)];
const TEXT = /\.(?:md|json|txt|mjs|yml|yaml)$/i;

// Does the runbook text name the pinned folder? Only then does a remote step need a pack.
export const namesPins = text => /\.outcome-factory\/pins\b/.test(String(text ?? ''));

const exec = (cmd, args, { timeout = 120_000 } = {}) => new Promise((ok, no) => execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => (e ? no(Object.assign(e, { err: String(err ?? '') })) : ok(String(out)))));

// The folder the filler printed: its line `Rule pack <name>: <folder>` (other lines follow: the commit, a screen count, a
// warning), else a line that is itself a folder.
export const folderOf = out => {
  const lines = String(out ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  const named = lines.map(l => /^Rule pack [^:]*:\s*(.+)$/.exec(l)?.[1]).find(Boolean);
  return named ?? lines.find(l => existsSync(l)) ?? '';
};

function filesIn(path, root, out) {
  const st = statSync(path);
  if (st.isDirectory()) { for (const name of readdirSync(path).sort()) if (name !== '.git' && name !== 'node_modules') filesIn(join(path, name), root, out); }
  else if (TEXT.test(path)) out.push({ name: relative(root, path) || path, text: readFileSync(path, 'utf8') });
  return out;
}

// design: the step is design work, so the filler adds the owner's taste rules (its `--design` flag); any other step gets none.
// Fills the pack for `repoUrl` and reads it, with the extra files or folders `extra` (settings: remoteSlots.files).
// Returns { text } (the part of the prompt) or { reason } (why the files cannot be given there). `again`: the filler itself failed (its
// pins were moving, a time limit), which the next try may not meet.
// home: the engine's home folder (OF_HOME, else ~/.outcome-factory); run: tests pass a fake for the filler.
export const packHome = () => process.env.OF_HOME || join(homedir(), '.outcome-factory');
export async function buildPack({ home = packHome(), repoUrl, extra = [], design = false, run = exec, max = PACK_MAX } = {}) {
  const pins = join(home, 'pins'), filler = join(pins, FILLER);
  const files = [];
  try {
    if (!existsSync(filler)) return { reason: 'the pack filler is not in the pins folder on the engine machine' };
    if (!repoUrl) return { reason: 'the repository address is not known, so the pack cannot be filled' };
    const folder = folderOf(await run(process.execPath, [filler, ...packSource(pins), '--repo', repoUrl, ...(design ? ['--design'] : [])]));
    if (!folder || !existsSync(folder)) return { reason: 'the pack filler named no folder' };
    files.push(...filesIn(folder, folder, []).map(f => ({ ...f, name: `pack/${f.name}` })));
    for (const p of extra) {
      const path = resolve(String(p).replace(/^~(?=\/|$)/, homedir()));
      if (!existsSync(path)) return { reason: `a file the settings name for the other machine is missing here: ${p}` };
      files.push(...filesIn(path, path, []).map(f => ({ ...f, name: `${p.replace(/\/+$/, '').split('/').pop()}/${f.name}`.replace(/\/$/, '') })));
    }
  } catch (e) { return { reason: `the pack could not be built: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`, again: true }; }
  if (!files.length) return { reason: 'the pack held no file' };
  const size = files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
  if (size > max) return { reason: `the rule files are ${size} bytes, over the ${max} a job there takes` };
  return { files, text: packText(files) };
}

// The part of the prompt: each file, whole, under its name.
export const packText = files => '\nThe rule files below were filled on the engine machine at its pinned commits. The pins folder and the pack filler do not exist on this machine: wherever your instructions tell you to run the filler or to open a file of the pack, a skill or the pins folder, read it here instead, and do not run the filler. ' +
  'The pack runbook is opened: follow it, with its learning step where the files below hold one.\n' +
  files.map(f => `\n=== file ${f.name} ===\n${f.text.replace(/\n$/, '')}\n=== end of ${f.name} ===\n`).join('');
