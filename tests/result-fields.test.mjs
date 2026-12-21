// Each field an index file asks for in its RESULT line is a field of schemas/result.json: the RESULT reader drops any other, so an
// answer that gave it in full would reach its step without it (the proof check's "why" list was dropped this way, 2026-12-21).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { SCHEMAS } from '../src/schema.mjs';

const dir = new URL('../template/index/', import.meta.url);

// The top-level field names of each RESULT object an index file shows. The objects hold placeholders (<n>, ...), so they are read
// by their brackets and quotes, not parsed as JSON.
function askedFields(text) {
  const out = [];
  for (const m of text.matchAll(/RESULT:\s*\{/g)) {
    const fields = [];
    let depth = 0, inString = false, word = '', last = null;
    for (let i = m.index + m[0].length - 1; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '"') { inString = false; last = word; } else word += ch;
        continue;
      }
      if (ch === '"') { inString = true; word = ''; continue; }
      if (ch === ':' && depth === 1 && last !== null) fields.push(last);
      if (!/\s/.test(ch)) last = null;
      if (ch === '{' || ch === '[') depth++;
      if (ch === '}' || ch === ']') depth--;
      if (depth === 0) break;
    }
    out.push(fields);
  }
  return out;
}

test('the field reader finds the top-level fields of a RESULT object with placeholders', () => {
  assert.deepEqual(askedFields('End with RESULT: {"status":"done","why":[{"line":<n>,"pick":"a|b"}],"report":{"at":"<now>", ...}}'), [['status', 'why', 'report']]);
});

test('every field an index file asks for in its RESULT line is in schemas/result.json', () => {
  const files = readdirSync(dir).filter(f => f.endsWith('.md'));
  let asked = 0;
  for (const f of files) {
    for (const fields of askedFields(readFileSync(new URL(f, dir), 'utf8'))) {
      for (const k of fields) {
        asked++;
        assert.ok(k in SCHEMAS.result.properties, `template/index/${f} asks for "${k}", which schemas/result.json lacks, so the RESULT reader drops it`);
      }
    }
  }
  assert.ok(asked > 20, `the reader found only ${asked} fields`);
});
