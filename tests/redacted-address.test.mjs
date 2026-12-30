// A plain name (a public owner) is never hidden like a key, a real key still is, and a proof whose source holds [redacted] is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, withoutOwners } from '../cell/receiver/index.mjs';
import { proofFaults } from '../src/proof-typed.mjs';

const URL = 'https://api.github.com/repos/sample-owner/sample-repo/pulls/7';

test('a value that is a plain name keeps its place in an address', () => {
	const own = ['sample-owner/sample-repo'];
	assert.equal(redact(URL, withoutOwners(['sample-owner'], own)), URL);
	assert.equal(redact('owner SampleOwner here', withoutOwners(['SampleOwner'], ['SampleOwner/x'])), 'owner SampleOwner here');
});

test('a real key in the same text is still hidden', () => {
	const key = 'value-of-APP_KEY';
	assert.equal(redact(`${URL} ${key}`, withoutOwners(['sample-owner', key], ['sample-owner/r'])), `${URL} [redacted]`);
	assert.equal(redact('t ghp_' + 'b'.repeat(30), []), 't [redacted]');
});

test('a proof whose source holds [redacted] is refused, naming the field', () => {
	const proof = { measure: 'x', target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'command', command: 'curl https://api.github.com/repos/[redacted]/sample-repo/pulls/7', read: 'x', select: 'number' }, readOn: 'anywhere' };
	assert.ok(proofFaults(proof, { select: true }).some(f => f.field === 'source' && /\[redacted\]/.test(f.reason)));
});

test('the owner of a repository address is no key, and a key beside it is', () => {
	const addr = ['sample-owner/sample-repo'];
	const kept = withoutOwners(['sample-owner', 'value-of-BUILD_KEY', 'Sample-Owner'], addr);
	assert.deepEqual(kept, ['value-of-BUILD_KEY']);
	assert.equal(redact(`${URL} value-of-BUILD_KEY`, kept), `${URL} [redacted]`);
});
