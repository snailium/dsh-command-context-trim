/**
 * The generated compaction preset must be loadable by the real
 * `@deepseek-ai/dsh-compaction-basic` of the dsh line under test.
 *
 * The arithmetic in `lib/compaction-spec.js` mirrors that package; this test is the
 * end-to-end guard that the mirror stays compatible with what actually ships. It
 * constructs the engine with the generated config and calls `compactPressure()`
 * with a measurement below every threshold, so the call validates the per-route
 * spec (including dsh 0.4's summary-room / `minSummaryTokens` rule) and returns
 * `null` without touching a session.
 *
 * CI runs the suite against 0.3.0-rc.1, 0.3.0-rc.2 and 0.4.0-rc.1 closures, so the
 * same file runs against both supported lines.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { planCompactionTuning } from '../lib/compaction-spec.js';

const ROUTES = [
	{ provider: 'b70-sycl', model: '/models/Qwen3.8-27B-Q4_K_M.gguf', contextWindow: 131072, maxTokens: 16384 },
	{ provider: 'bonsai-8gb', model: '/home/gwang/bonsai2/models/mtp-lean.gguf', contextWindow: 40960, maxTokens: 8192 },
	{ provider: 'ovms', model: '/models/Qwen3.8-27B-Q4_K_M.gguf', contextWindow: 81920, maxTokens: 65536 },
	{ provider: 'opencode-go', model: 'deepseek-v4.1-flash', contextWindow: 1000000, maxTokens: 384000 }
];

/** A context with only what BasicCompactionEngine's constructor and compactPressure need. */
function engineContext(route) {
	const ctx = new Context();
	ctx.sessionProjections = { register: () => Promise.resolve() };
	ctx.logger = { info() {}, warn() {}, error() {} };
	ctx.tokenMeter = { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }) };
	ctx.llm = {
		resolveModelInfo: async () => ({
			context: { contextWindow: route.contextWindow },
			defaultMaxTokens: route.maxTokens
		})
	};
	return ctx;
}

test('the generated compaction config loads in the installed dsh-compaction-basic', () => {
	const plan = planCompactionTuning({ routes: ROUTES, targetRatio: 0.8 });
	assert.doesNotThrow(
		() => new BasicCompactionEngine(engineContext(ROUTES[0]), plan.config),
		'the generated config must pass the installed line load-time validation'
	);
});

test('every generated route policy passes the installed line spec validation', async () => {
	const plan = planCompactionTuning({ routes: ROUTES, targetRatio: 0.8 });
	assert.equal(plan.policies.length, ROUTES.length);
	for (const route of ROUTES) {
		const policy = plan.policies.find((candidate) => candidate.provider === route.provider && candidate.model === route.model);
		assert.ok(policy !== undefined, `${route.provider}/${route.model} must have a policy`);
		const engine = new BasicCompactionEngine(engineContext(route), plan.config);
		const agent = { session: { seq: 0, eventAt: () => undefined }, options: {} };
		const header = {
			config: { provider: route.provider, model: route.model, maxTokens: route.maxTokens }
		};
		const result = await engine.compactPressure(agent, header, new AbortController().signal, false);
		assert.equal(result, null, `${route.provider}/${route.model} must resolve its spec and stay below threshold`);
	}
});
