/**
 * Regression test for the trim deadlock after a failed model switch.
 *
 * The session logged a request whose allowance was adapter-materialized on one
 * route (`opencode-go/glm-5.4`, maxTokens 131072), then selected a smaller-window
 * target (`strata-flashnext`, window 131072) whose switch failed — so the header
 * still names the old route. `/trim` used to reserve the stale 131072 allowance
 * against the 131072 window and throw "reserving 131072 tokens for the output
 * leaves no room inside the 131072-token window", because the header rewritten
 * for pricing names the target route by construction and every logged allowance
 * looked like it was actually sent on the target.
 *
 * dsh drops an adapter-materialized allowance on the model switch, so the target
 * route's own default (16384) is what the next request carries — and that is the
 * only allowance the trim may reserve.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { canonicalHeader, createSession } from './session-api.js';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import { resolveConfig } from '../lib/config.js';
import { executeTrim } from '../lib/trim-session.js';

/** The real meter, on a context that swallows the session projections. */
function meterFor() {
	const ctx = new Context();
	ctx.sessionProjections = { register: () => () => undefined };
	return new TokenMeter(ctx, {});
}

test('/trim fits a smaller-window target after a failed switch, without the stale allowance', async () => {
	const ctx = {
		tokenMeter: meterFor(),
		llm: {
			// The target route (strata-flashnext): a 131072 window, 16384 default allowance.
			resolveModelInfo: async () => ({ context: { contextWindow: 131072 }, defaultMaxTokens: 16384 })
		},
		get: () => undefined,
		logger: { info: () => undefined, warn: () => undefined }
	};
	const session = createSession('trim-target-regression');
	session.append(
		'user/message',
		createUserMessage({ content: [{ type: 'text', text: 'x'.repeat(8000) }], source: { kind: 'user' } }),
		{ surfaceOp: 'append' }
	);
	session.append('turn/start', { turn: 1 });
	session.append('step/start', { turn: 1, step: 1 });
	session.append(
		'assistant/message',
		{
			turn: 1,
			step: 1,
			stream: [],
			message: createAssistantMessage({
				content: [{ type: 'text', text: 'y'.repeat(8000) }],
				source: { provider: 'opencode-go', model: 'glm-5.4' }
			})
		},
		{ surfaceOp: 'append' }
	);
	session.append('step/end', { turn: 1, step: 1 });
	session.append('turn/end', { turn: 1, reason: 'completed' });
	// The logged request: a 131072 allowance materialized by the old route's adapter.
	session.append('request/header', {
		header: canonicalHeader({
			config: { provider: 'opencode-go', model: 'glm-5.4', reasoningEffort: 'low', maxTokens: 131072 },
			adapterDefaults: { maxTokens: true }
		}),
		reason: 'initial'
	});
	// The pending switch to the smaller-window target — the switch itself failed
	// (compaction deadlock), so the header still names the old route.
	session.append('model/selection', { provider: 'strata-flashnext', model: 'qwen4-35b-a3b-custom-ggml-q8-0' });

	const agent = { session, options: {}, runMaintenance: (job) => job(new AbortController().signal) };
	const outcome = await executeTrim(ctx, resolveConfig({}), { agent, signal: new AbortController().signal });
	assert.equal(outcome.result.kind, 'success', outcome.result.text);
	// The old route's 131072 allowance must not be reserved against the 131072
	// window; the target's own 16384 default is what the next request carries.
	assert.match(outcome.label, /window 131072, 16384 reserved for output/);
});