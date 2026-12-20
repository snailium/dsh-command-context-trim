/**
 * Tests for the target resolution's output allowance.
 *
 * A request has to fit the window together with the output it is allowed to
 * produce: a provider rejects a request whose prompt plus its own output
 * allowance exceeds the window. The route's declared allowance is therefore
 * reserved in full, and the logged request header wins when it names the same
 * route — that is the allowance the request actually carried. A header logged
 * on ANOTHER route only carries over when its allowance survives the model
 * switch: an adapter-materialized allowance (`adapterDefaults.maxTokens`) is
 * dropped by dsh on the switch, an explicitly configured one is kept.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { outputAllowanceFor } from '../lib/target.js';

test('a route that declares no allowance reserves nothing', () => {
	assert.equal(outputAllowanceFor({ provider: 'p', model: 'm' }, undefined), 0);
	assert.equal(outputAllowanceFor({ provider: 'p', model: 'm' }, { config: { provider: 'p', model: 'm' } }), 0);
});

test('the route allowance is the answer for a route the session is not using', () => {
	const target = { provider: 'p', model: 'm', maxTokens: 32768 };
	assert.equal(outputAllowanceFor(target, undefined), 32768);
	// An adapter-materialized allowance on another route says nothing about the
	// target: dsh drops it on the model switch and the target's own default applies.
	assert.equal(
		outputAllowanceFor(target, {
			config: { provider: 'other', model: 'm', maxTokens: 131072 },
			adapterDefaults: { maxTokens: true }
		}),
		32768
	);
});

test('the header allowance counts when it names the same route', () => {
	const target = { provider: 'p', model: 'm', maxTokens: 32768 };
	assert.equal(outputAllowanceFor(target, { config: { provider: 'p', model: 'm', maxTokens: 131072 } }), 131072);
	// A session that lowered the allowance does not raise the route's own.
	assert.equal(outputAllowanceFor(target, { config: { provider: 'p', model: 'm', maxTokens: 4096 } }), 32768);
	// The same rule holds when the allowance was adapter-materialized on this route.
	assert.equal(
		outputAllowanceFor(target, {
			config: { provider: 'p', model: 'm', maxTokens: 131072 },
			adapterDefaults: { maxTokens: true }
		}),
		131072
	);
});

test('an adapter-materialized allowance from another route is not reserved', () => {
	// The deadlock shape: a 131072-window target whose session last logged a
	// 131072 allowance materialized by another route's adapter. Reserving it
	// would leave zero room and throw; dsh drops the value on the model switch,
	// so the target route's own default is what the next request carries.
	const target = { provider: 'strata', model: 'qwen4', maxTokens: 16384 };
	assert.equal(
		outputAllowanceFor(target, {
			config: { provider: 'opencode-go', model: 'glm-5.4', maxTokens: 131072 },
			adapterDefaults: { maxTokens: true }
		}),
		16384
	);
});

test('an explicitly configured allowance survives a route change and is reserved', () => {
	// Unlike an adapter-materialized value, an explicit allowance is not dropped
	// by the model switch, so the next request on the target route still carries it.
	const target = { provider: 'p', model: 'm', maxTokens: 16384 };
	assert.equal(outputAllowanceFor(target, { config: { provider: 'other', model: 'x', maxTokens: 32768 } }), 32768);
	// A target that declares more than the carried allowance reserves its own.
	assert.equal(outputAllowanceFor({ provider: 'p', model: 'm', maxTokens: 65536 }, { config: { provider: 'other', model: 'x', maxTokens: 32768 } }), 65536);
});
