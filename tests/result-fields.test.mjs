// Each field an index file asks for is a field of schemas/result.json: the RESULT reader drops any other, so an answer that gave it
// in full would reach its step without it (the proof check's "why" list was dropped this way, 2026-12-21). A field is asked for in
// the RESULT line, or in the text as a code span that opens with it (`"audit":{...}`): the review's "audit" and "newLines" were asked
// that way and dropped.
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

// The field names that open a code span in the text: `"name":...`.
const spanFields = text => [...text.matchAll(/`"([A-Za-z_]\w*)"\s*:/g)].map(m => m[1]);

// Every property name at any depth of a schema.
function namesIn(schema, out = new Set()) {
  if (!schema || typeof schema !== 'object') return out;
  for (const k of Object.keys(schema.properties ?? {})) out.add(k);
  for (const v of Object.values(schema)) namesIn(v, out);
  return out;
}

// Fields a code span asks for inside an entry whose schema leaves its fields open, so the reader keeps them.
const OPEN_ENTRY = {
  afterRow: 'a "lines" entry (src/watch.mjs)',
  screens: 'a "lines" entry (src/seen-review.mjs)',
  needsOwner: 'a finding or a choice (src/build-findings.mjs)',
  proof: 'a "why" pick (src/proof-why.mjs)',
  after: 'a node of the filing plan',
  notYet: 'a "checkIns" entry (src/proof-read.mjs)',
  noEvent: 'a "checkIns" entry (src/proof-read.mjs)',
};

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

test('the span reader finds the field that opens each code span', () => {
  assert.deepEqual(spanFields('give `"audit":{"checks":[]}` and `"newLines":["<title>"]`, not "plain":1 or `plain`'), ['audit', 'newLines']);
});

test('every field an index file asks for in a code span is in schemas/result.json', () => {
  const known = namesIn(SCHEMAS.result);
  let asked = 0;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    for (const k of spanFields(readFileSync(new URL(f, dir), 'utf8'))) {
      asked++;
      assert.ok(known.has(k) || k in OPEN_ENTRY, `template/index/${f} asks for "${k}", which schemas/result.json lacks, so the RESULT reader drops it`);
    }
  }
  assert.ok(asked > 20, `the reader found only ${asked} fields`);
});
