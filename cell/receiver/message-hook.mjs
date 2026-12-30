// The Claude Code hook of a job: node message-hook.mjs <inbox> <read offset> <steps> <transcript offset>, the event on stdin.
// PreToolUse writes the agent's new text and the tool call as step lines, Stop writes the last text, PostToolUse gives the agent the
// messages that arrived since the last call. The receiver reads the step file, masks and cuts each line. A failure prints nothing and
// exits 0: a broken hook never stops the job. The receiver adds this hook through Claude's --settings, so nothing is written to the
// checkout.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { telling, lastParts, isResult } from '../../src/act-words.mjs';

// Long enough that the receiver still sees a whole key when it masks, before it cuts the line.
const KEEP = 4000;
const SHOWN = ['description', 'file_path', 'notebook_path', 'command', 'pattern', 'url', 'query', 'prompt'];

// The complete lines of `file` past the offset kept in `offsetFile`; the offset moves past them.
export function takeLines(file, offsetFile) {
	if (!fs.existsSync(file)) return [];
	let offset = 0;
	try { offset = Number.parseInt(fs.readFileSync(offsetFile, 'utf8'), 10) || 0; } catch { /* first read */ }
	const fd = fs.openSync(file, 'r');
	try {
		const size = fs.fstatSync(fd).size;
		if (size <= offset) return [];
		const buf = Buffer.alloc(size - offset);
		const got = fs.readSync(fd, buf, 0, buf.length, offset);
		const end = buf.subarray(0, got).lastIndexOf(0x0a) + 1;
		if (!end) return [];
		fs.writeFileSync(offsetFile, String(offset + end), { mode: 0o600 });
		return buf.subarray(0, end).toString('utf8').split('\n').filter(Boolean);
	} finally { fs.closeSync(fd); }
}
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

// The call's own description first; else the command without its folder change and variable settings; a file by the end of its path.
export function toolLine(name, input) {
	const key = SHOWN.find(k => typeof input?.[k] === 'string' && input[k].trim());
	if (!key) return String(name);
	const v = input[key];
	return `${name}: ${key === 'command' ? telling(v) || v : key === 'file_path' || key === 'notebook_path' ? lastParts(v) : v}`;
}

export function run(event, [inbox, read, steps, seen]) {
	const add = text => { const t = String(text).replace(/\s+/g, ' ').trim(); if (t && !isResult(text)) fs.appendFileSync(steps, `${JSON.stringify(t.slice(0, KEEP))}\n`, { mode: 0o600 }); };
	const name = event.hook_event_name;
	if ((name === 'PreToolUse' || name === 'Stop') && event.transcript_path) {
		for (const entry of takeLines(event.transcript_path, seen).map(parse)) {
			if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
			for (const block of entry.message.content) if (block?.type === 'text') add(block.text ?? '');
		}
	}
	if (name === 'PreToolUse') add(toolLine(event.tool_name, event.tool_input));
	if (name !== 'PostToolUse') return '';
	const messages = takeLines(inbox, read).map(parse).filter(m => m?.text);
	if (!messages.length) return '';
	const additionalContext = messages.map(m => `Message from the session that started this job (sent ${m.at}): ${m.text}`).join('\n');
	return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const out = run(JSON.parse(fs.readFileSync(0, 'utf8')), process.argv.slice(2));
		if (out) process.stdout.write(`${out}\n`);
	} catch { /* never stops the job */ }
}
