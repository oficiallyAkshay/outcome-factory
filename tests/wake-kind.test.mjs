import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const pause = ms => new Promise(r => setTimeout(r, ms));

test('a job process writing entries does not wake the controller, a ticket change does, and the stream hears both', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-'));
  const path = join(dir, 'of.db');
  const engine = open(path), job = open(path);
  try {
    let events = 0; const changes = [];
    engine.on('event', () => events++);
    engine.on('change', k => changes.push(k));
    await pause(100); // the watcher arms
    engine.upsertTicket({ id: 'W-1', source: 'test', outcome: 'W-1' });
    for (let i = 0; i < 5; i++) job.addEntry({ ticket: 'W-1', kind: 'note', round: i + 1, body: { text: `note ${i}` } });
    await pause(300);
    assert.equal(events, 0, 'entries from another process wake no tick');
    assert.ok(changes.includes('entry'), 'the stream still hears the entry kind');
    job.upsertTicket({ id: 'W-1', source: 'test', outcome: 'W-1', title: 'x' });
    await pause(300);
    assert.ok(events >= 1, 'a ticket change from another process wakes the controller');
  } finally { engine.raw.close(); job.raw.close(); rmSync(dir, { recursive: true, force: true }); }
});

// A running agent writes what it does now on its run at each tool call (at most once in 1.5 s for each job). The tick plans nothing
// from it, and on the live board each tick took about 110 ms, so these writes kept the engine 40 to 60 percent busy with three jobs.
test('a job writing what its agent does now wakes no tick, and the stream still hears a run change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-act-'));
  const path = join(dir, 'of.db');
  const engine = open(path), job = open(path);
  try {
    engine.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open' });
    engine.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'me' });
    let events = 0; const changes = [];
    engine.on('event', () => events++);
    engine.on('change', k => changes.push(k));
    await pause(100); // the watcher arms
    for (let i = 0; i < 5; i++) job.noteAct('A-1#1', `Read file ${i}`);
    await pause(300);
    assert.equal(engine.run('A-1#1').act, 'Read file 4');
    assert.equal(events, 0, 'what the agent does now wakes no tick');
    assert.ok(changes.includes('run'), 'the stream still hears the run change, so the app shows it');
  } finally { engine.raw.close(); job.raw.close(); rmSync(dir, { recursive: true, force: true }); }
});
