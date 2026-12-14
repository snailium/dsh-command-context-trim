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

test('a legacy header keeps its system prompt, a modern one has none to keep', () => {
	// 0.1.2 carried the system prompt on the header; 0.1.5+ moved it onto the surface.
	// Dropping a field the meter still canonicalises would stop the anchor matching.
	assert.deepEqual(canonicalHeader({ config, system: 'prompt' }).system, 'prompt');
	assert.equal(canonicalHeader({ config, system: '' }).system, undefined);
	assert.equal(canonicalHeader({ config }).system, undefined);
});

test('the input is not mutated', () => {
	const header = { config, tools: [], adapterDefaults: {} };
	const snapshot = structuredClone(header);
	canonicalHeader(header);
	assert.deepEqual(header, snapshot);
});
