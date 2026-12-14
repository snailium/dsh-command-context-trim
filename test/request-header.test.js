import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHeader } from '../lib/request-header.js';

const config = { provider: 'p', model: 'm' };

test('empty tools are dropped and a non-empty list is kept in order', () => {
	assert.deepEqual(canonicalHeader({ config, tools: [] }), { config });
	const tools = [{ name: 'a' }, { name: 'b' }];
	const canonical = canonicalHeader({ config, tools });
	assert.deepEqual(canonical.tools, tools);
	assert.equal(canonical.tools, tools, 'the list is not copied');
});

test('adapterDefaults survive only while they carry a flag that changes the request', () => {
	assert.deepEqual(canonicalHeader({ config, adapterDefaults: { maxTokens: true } }).adapterDefaults, { maxTokens: true });
	assert.deepEqual(canonicalHeader({ config, adapterDefaults: { reasoningEffort: true } }).adapterDefaults, {
		reasoningEffort: true
	});
	assert.equal(canonicalHeader({ config, adapterDefaults: { maxTokens: false } }).adapterDefaults, undefined);
	assert.equal(canonicalHeader({ config }).adapterDefaults, undefined);
});

test('a header field the session layer no longer carries is not resurrected', () => {
	// dsh 0.3.x keeps the system prompt on the surface, not on the header. A stray
	// `system` field must not survive canonicalisation, or the header would stop
	// matching what the token meter canonicalises.
	assert.equal(canonicalHeader({ config, system: 'prompt' }).system, undefined);
});

test('the input is not mutated', () => {
	const header = { config, tools: [], adapterDefaults: {} };
	const snapshot = structuredClone(header);
	canonicalHeader(header);
	assert.deepEqual(header, snapshot);
});
