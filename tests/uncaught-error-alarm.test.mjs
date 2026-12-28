// An unhandled rejection in the running engine leaves one alarm row with its cause, not only a log line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';

test('an unhandled rejection raises one engine alarm that names the cause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-uncaught-'));
  let child;
  try {
    mkdirSync(join(dir, 'runbooks'));
    const cfg = join(dir, 'outcome-factory.json');
    writeFileSync(cfg, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }], port: 47390, paused: true, db: 'work.db' }));
    const pre = join(dir, 'pre.mjs');
    // Planted only once the engine listens for it: a slow machine takes longer than any fixed wait, and an earlier one ends the process.
    writeFileSync(pre, "const t = setInterval(() => { if (!process.listenerCount('unhandledRejection')) return; clearInterval(t); Promise.reject(new Error('planted cause 7')); }, 100); t.unref();\n");
    const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'of.mjs');
    child = spawn(process.execPath, ['--no-warnings', '--import', pre, bin, 'serve', '--config', cfg], { stdio: 'ignore', env: { ...process.env, OF_HOME: dir, OF_TELEMETRY_TEST: '1' } });
    let rows = [];
    for (let i = 0; i < 80 && !rows.length; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (!existsSync(join(dir, 'work.db'))) continue;
      try { const db = open(join(dir, 'work.db')); rows = db.alarms().filter(a => a.key === 'engine:uncaught'); db.close(); } catch {}
    }
    assert.equal(rows.length, 1);
    assert.match(rows[0].text, /planted cause 7/);
  } finally { child?.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});
