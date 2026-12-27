import assert from 'node:assert/strict';
import test from 'node:test';
import {
	COMPACTION_DEFAULTS,
	FALLBACK_SUMMARIZER_MAX_TOKENS,
	LEGACY_COMPACTION_DEFAULTS,
	minSummaryTokensFor,
	headroomForRatio,
	planCompactionTuning,
	routedSpec,
	summaryOutputCap
} from '../lib/compaction-spec.js';

/** The routes this machine actually declares (settings.yaml), as the command reads them. */
const ROUTES = [
	{ provider: 'b70-sycl', model: '/models/Qwen3.8-27B-Q4_K_M.gguf', contextWindow: 131072, maxTokens: 16384 },
	{ provider: 'bonsai-8gb', model: '/home/gwang/bonsai2/models/mtp-lean.gguf', contextWindow: 40960, maxTokens: 8192 },
	{ provider: 'ovms', model: '/models/Qwen3.8-27B-Q4_K_M.gguf', contextWindow: 81920, maxTokens: 65536 },
	{ provider: 'opencode-go', model: 'deepseek-v4.1-flash', contextWindow: 1000000, maxTokens: 384000 }
];

test('routedSpec reproduces dsh 0.4 arithmetic and reports the 0.3 trigger beside it', () => {
	// dsh 0.4's defaults on a 131072 route: headroom 32768 caps the trigger at 75 %.
	const withDefaults = routedSpec({
		contextWindow: 131072,
		reservedCompletionTokens: 16384,
		thresholdRatio: COMPACTION_DEFAULTS.thresholdRatio,
		headroomTokens: COMPACTION_DEFAULTS.headroomTokens
	});
	assert.equal(withDefaults.thresholdTokens, 98304);
	assert.equal(withDefaults.achievedRatio, 0.75);
	assert.equal(withDefaults.thresholdTokensLegacy, 81920);
	assert.equal(withDefaults.achievedRatioLegacy, 0.625);
	assert.equal(withDefaults.retainTokens, Math.floor(114688 * LEGACY_COMPACTION_DEFAULTS.retainRatio));

	// With the generated headroom the ratio decides on both lines.
	const tuned = routedSpec({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdRatio: 0.8, headroomTokens: headroomForRatio({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdRatio: 0.8 }) });
	assert.equal(tuned.thresholdTokens, Math.floor(131072 * 0.8));
	assert.equal(tuned.thresholdTokensLegacy, Math.floor(131072 * 0.8));
	// Exact: the trigger is the floored ratio term, so the achieved fraction is
	// floor(W*f)/W, not f itself.
	assert.equal(tuned.achievedRatio, Math.floor(131072 * 0.8) / 131072);
	assert.ok(tuned.retainTokens < tuned.thresholdTokens);
});

test('routedSpec rejects the cases dsh itself throws on', () => {
	assert.throws(
		() => routedSpec({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, headroomTokens: 65536 }),
		/leaves no pressure budget/
	);
	assert.throws(
		() => routedSpec({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, headroomTokens: 0, retainTokens: 40000 }),
		/retainTokens \(40000\) must be less than threshold tokens/
	);
	assert.throws(() => routedSpec({ contextWindow: 0, reservedCompletionTokens: 0, thresholdRatio: 0.8, headroomTokens: 0 }), /contextWindow \(0\) must be a positive integer/);
});

test('headroomForRatio is the largest headroom that lets the ratio decide', () => {
	assert.equal(headroomForRatio({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdRatio: 0.8 }), 9831);
	assert.equal(headroomForRatio({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.75 }), 2048);
	assert.equal(headroomForRatio({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdRatio: 0.9 }), 0, 'an impossible ratio floors at zero');
});

test('planCompactionTuning emits one policy per usable route and states the top level explicitly', () => {
	const plan = planCompactionTuning({ routes: ROUTES, targetRatio: 0.8 });
	assert.equal(plan.policies.length, 4);
	assert.equal(plan.config.thresholdRatio, 0.8);
	assert.equal(plan.config.headroomTokens, 0, 'a zero top-level headroom keeps unlisted routes on the ratio');
	assert.equal(plan.config.maxTokens, FALLBACK_SUMMARIZER_MAX_TOKENS, 'maxTokens must be explicit because headroom would otherwise supply it');
	assert.deepEqual(
		plan.policies.map((policy) => [policy.provider, policy.thresholdRatio, policy.headroomTokens]),
		[
			['b70-sycl', 0.8, 9831],
			['bonsai-8gb', 0.8, 0],
			['ovms', 0.8, 0],
			['opencode-go', 0.8, 0]
		]
	);
	// dsh 0.4's summary-room rule lowers the small route's own maxTokens so its
	// minimum summary output fits above the 80 % trigger; larger routes keep 8192.
	assert.equal(plan.policies.find((policy) => policy.provider === 'bonsai-8gb').maxTokens, 6144);
	assert.equal(plan.policies.find((policy) => policy.provider === 'b70-sycl').maxTokens, undefined);
	// Their real windows: dsh 0.4 reaches 80 % everywhere, while the legacy output
	// reserve still caps the 81920/65536 route at 20 % and the 1M/384k route at 61.6 %.
	const notes = plan.notes.join('\n');
	assert.match(notes, /b70-sycl\/.*triggers at 80\.0 %/);
	assert.match(notes, /bonsai-8gb\/.*triggers at 80\.0 %/);
	assert.match(notes, /bonsai-8gb\/.*maxTokens 6144 \(top level 8192\)/);
	assert.match(notes, /ovms\/.*triggers at 80\.0 % \(~65536 tokens\) on dsh 0\.4, 20\.0 % \(~16384 tokens\) on dsh 0\.3/);
	assert.match(notes, /opencode-go\/.*triggers at 80\.0 % \(~800000 tokens\) on dsh 0\.4, 61\.6 % \(~616000 tokens\) on dsh 0\.3/);
});

test('planCompactionTuning keeps dsh 0.4 summary room satisfied for every policy', () => {
	const plan = planCompactionTuning({ routes: ROUTES, targetRatio: 0.8 });
	for (const route of ROUTES) {
		const policy = plan.policies.find((candidate) => candidate.provider === route.provider);
		const headroom = policy.headroomTokens;
		const threshold = Math.floor(Math.min(route.contextWindow * 0.8, route.contextWindow - headroom));
		const maxTokens = policy.maxTokens ?? plan.config.maxTokens;
		const fitted = summaryOutputCap(maxTokens, route.contextWindow, threshold);
		assert.ok(
			fitted >= minSummaryTokensFor(maxTokens),
			`${route.provider}: fitted summary ${fitted} must reach minSummaryTokens ${minSummaryTokensFor(maxTokens)}`
		);
	}
});

test('planCompactionTuning names the summarization route and sizes maxTokens from it', () => {
	const plan = planCompactionTuning({
		routes: ROUTES,
		targetRatio: 0.8,
		summarizationRoute: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
	});
	assert.equal(plan.config.summarizationProvider, 'opencode-go');
	assert.equal(plan.config.summarizationModel, 'deepseek-v4.1-flash');
	assert.equal(plan.config.maxTokens, 384000, 'the summarizer call is sized by its own route');
	assert.match(plan.notes.join('\n'), /summarization on opencode-go\/deepseek-v4\.1-flash/);
	assert.equal(
		plan.policies.find((policy) => policy.provider === 'bonsai-8gb').maxTokens,
		undefined,
		'a configured summarization route skips the summary-room policy clamp'
	);

	const unknown = planCompactionTuning({ routes: ROUTES, targetRatio: 0.8, summarizationRoute: { provider: 'nope', model: 'nope' } });
	assert.equal(unknown.config.summarizationProvider, 'nope');
	assert.equal(unknown.config.maxTokens, FALLBACK_SUMMARIZER_MAX_TOKENS);
	assert.match(unknown.notes.join('\n'), /is not in the current route inventory/);
});

test('planCompactionTuning skips unusable routes with a reason and refuses an empty result', () => {
	const plan = planCompactionTuning({
		routes: [...ROUTES, { provider: 'broken', model: 'm', contextWindow: 8192, maxTokens: 8192 }, { provider: 'nowindow', model: 'm' }],
		targetRatio: 0.8
	});
	assert.equal(plan.policies.length, 4);
	assert.deepEqual(
		plan.skipped.map((entry) => entry.provider),
		['broken', 'nowindow']
	);
	assert.match(plan.notes.join('\n'), /broken\/m: skipped — maxTokens 8192 leaves no message budget inside 8192/);
	assert.match(plan.notes.join('\n'), /nowindow\/m: skipped — no declared contextWindow/);
	assert.throws(() => planCompactionTuning({ routes: [], targetRatio: 0.8 }), /no route in the inventory can carry a pressure threshold/);
	assert.throws(() => planCompactionTuning({ routes: ROUTES, targetRatio: 0 }), /compactionTargetRatio \(0\) must be a number in \(0, 1\]/);
});

test('a route whose stock profile has no pressure trigger is tuned automatically', () => {
	// 40960 - 8192 = 32768 message budget, below dsh 0.3's stock 65536 headroom.
	// The planner directly tunes it by computing the appropriate headroomTokens.
	const routes = [
		{ provider: 'lc', model: 'qwen', contextWindow: 131072, maxTokens: 16384 },
		{ provider: 'lc', model: 'bonsai2', contextWindow: 40960, maxTokens: 8192 }
	];
	const tuned = planCompactionTuning({ routes, targetRatio: 0.8 });
	const bonsaiPolicy = tuned.policies.find((policy) => policy.model === 'bonsai2');
	assert.equal(bonsaiPolicy.headroomTokens, 0, 'headroom computed as 0 so pressure trigger is active');
	assert.equal(
		tuned.policies.find((policy) => policy.model === 'qwen').headroomTokens,
		9831,
		'the large route is also tuned, with the headroom its ratio needs'
	);
	assert.match(tuned.notes.join('\n'), /bonsai2: triggers at 80\.0 % \(~32768 tokens\)/);
});

test('headroomForRatio respects reasoningBudget as the headroom floor', () => {
	// On 40K (40960 - 8192 = 32768, 40960 * 0.8 = 32768, ratio headroom = 0):
	// A reasoning budget of 4096 elevates headroom from 0 to 4096.
	assert.equal(headroomForRatio({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, reasoningBudget: 4096 }), 4096);
	// On 48K at 0.7 ratio (49152 - 8192 = 40960, 49152 * 0.7 = 34406, ratio headroom = 6554):
	// Since 6554 > 4096, ratio headroom wins.
	assert.equal(headroomForRatio({ contextWindow: 49152, reservedCompletionTokens: 8192, thresholdRatio: 0.7, reasoningBudget: 4096 }), 6554);
	// On 128K (131072 - 16384 = 114688, 131072 * 0.8 = 104857, ratio headroom = 9831):
	// Since 9831 > 4096, ratio headroom wins.
	assert.equal(headroomForRatio({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdRatio: 0.8, reasoningBudget: 4096 }), 9831);
	// Invalid reasoning budget throws
	assert.throws(() => headroomForRatio({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, reasoningBudget: -1 }), /reasoningBudget/);
	assert.throws(() => headroomForRatio({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, reasoningBudget: 1.5 }), /reasoningBudget/);
});

test('planCompactionTuning incorporates reasoningBudget into headroom and top level', () => {
	const routes = [
		{ provider: 'bonsai', model: 'mtp', contextWindow: 40960, maxTokens: 8192 },
		{ provider: 'large', model: 'qwen', contextWindow: 131072, maxTokens: 16384 },
		{ provider: 'custom', model: 'explicit', contextWindow: 40960, maxTokens: 8192, reasoningBudget: 2048 }
	];
	const plan = planCompactionTuning({ routes, targetRatio: 0.8, reasoningBudget: 4096 });
	assert.equal(plan.config.headroomTokens, 4096, 'top-level headroom carries global reasoning budget');
	const bonsai = plan.policies.find((p) => p.provider === 'bonsai');
	assert.equal(bonsai.headroomTokens, 4096, 'bonsai headroom is elevated to 4096');
	const large = plan.policies.find((p) => p.provider === 'large');
	assert.equal(large.headroomTokens, 9831, 'large route keeps larger ratio headroom (9831 > 4096)');
	const custom = plan.policies.find((p) => p.provider === 'custom');
	assert.equal(custom.headroomTokens, 2048, 'per-route reasoningBudget overrides global setting');

	// dsh 0.4 no longer subtracts the output reserve: 40960 - 4096 = 36864 leaves
	// the 80 % ratio term (32768) in charge, while dsh 0.3's message budget caps it at 28672.
	const spec = routedSpec({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, headroomTokens: bonsai.headroomTokens });
	assert.equal(spec.thresholdTokens, 32768);
	assert.equal(spec.achievedRatio, 0.8);
	assert.equal(spec.thresholdTokensLegacy, 28672);
	assert.equal(spec.achievedRatioLegacy, 0.7);
	assert.match(
		plan.notes.join('\n'),
		/bonsai\/mtp: triggers at 80\.0 % \(~32768 tokens\) on dsh 0\.4, 70\.0 % \(~28672 tokens\) on dsh 0\.3/
	);

	// A reasoning budget large enough to cap dsh 0.4 itself is reported as capped there.
	const capped = routedSpec({ contextWindow: 40960, reservedCompletionTokens: 8192, thresholdRatio: 0.8, headroomTokens: 12000 });
	assert.equal(capped.thresholdTokens, 28960);
	assert.equal(capped.thresholdTokensLegacy, 20768);
});

test('planCompactionTuning skips a route where dsh 0.4 has no summary output room left', () => {
	const plan = planCompactionTuning({
		routes: [
			{ provider: 'full', model: 'm', contextWindow: 40960, maxTokens: 8192 },
			{ provider: 'large', model: 'm', contextWindow: 131072, maxTokens: 16384, reasoningBudget: 8192 }
		],
		targetRatio: 0.99999
	});
	// The 40K route's trigger leaves one token of room, below dsh 0.4's quarter-room
	// margin; the large route's reasoning headroom leaves enough for a 6144-token summary.
	assert.deepEqual(
		plan.policies.map((policy) => [policy.provider, policy.maxTokens]),
		[['large', 6144]]
	);
	assert.match(plan.notes.join('\n'), /full\/m: skipped — no output room above the .* trigger for a summary on dsh 0\.4/);
	assert.throws(
		() => planCompactionTuning({ routes: [{ provider: 'full', model: 'm', contextWindow: 40960, maxTokens: 8192 }], targetRatio: 0.99999 }),
		/no route in the inventory can carry a pressure threshold/
	);
});
