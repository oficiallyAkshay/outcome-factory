import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeLines } from '../cell/receiver/message-hook.mjs';

test('takeLines reads only the bytes past the offset of a 50 MB transcript', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-'));
	const file = path.join(dir, 't.jsonl');
	const offsetFile = path.join(dir, 'off');
	const old = 50 * 1024 * 1024;
	fs.writeFileSync(file, '');
	fs.truncateSync(file, old - 1);
	fs.appendFileSync(file, '\n');
	fs.writeFileSync(offsetFile, String(old));
	fs.appendFileSync(file, '{"a":1}\n{"b":2}\n{"partial"');
	let bytes = 0;
	const { readFileSync, readSync } = fs;
	fs.readFileSync = (f, ...r) => { const v = readFileSync(f, ...r); if (f === file) bytes += v.length; return v; };
	fs.readSync = (fd, buf, ...r) => { const n = readSync(fd, buf, ...r); bytes += n; return n; };
	let lines;
	try { lines = takeLines(file, offsetFile); } finally { fs.readFileSync = readFileSync; fs.readSync = readSync; }
	assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
	assert.ok(bytes < 1024, `read ${bytes} bytes`);
	assert.equal(fs.readFileSync(offsetFile, 'utf8'), String(old + 16));
});
