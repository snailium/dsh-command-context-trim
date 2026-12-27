/**
 * Compaction threshold arithmetic for generated presets.
 *
 * Mirrors `@deepseek-ai/dsh-compaction-basic`'s `resolveCompactSpec` on both
 * supported dsh lines.
 *
 * dsh 0.4.x (current):
 *
 *   pressureBudget    = contextWindow − headroomTokens
 *   thresholdTokens   = floor(min(contextWindow × thresholdRatio, pressureBudget))
 *   summaryTokens     = min(maxTokens, floor(room − min(32768, room / 4)))   room = contextWindow − thresholdTokens
 *   validation        = summaryTokens ≥ minSummaryTokens (default min(16384, maxTokens))
 *                       unless summarizationProvider is set
 *   retention         = quoteRatio 0.16 / quoteTokens 32768; retainTokens only with retainTail: true
 *
 * dsh 0.3.x (legacy):
 *
 *   messageBudget     = contextWindow − reservedCompletionTokens
 *   pressureBudget    = messageBudget − headroomTokens
 *   thresholdTokens   = floor(min(contextWindow × thresholdRatio, pressureBudget))
 *   retainTokens      = retainTokens ?? floor(messageBudget × retainRatio)
 *
 * Consequences that drive this module:
 *
 * 1. `headroomTokens` alone does not decide the trigger while the ratio term is smaller;
 *    the headroom term wins once `headroomTokens > contextWindow − contextWindow × thresholdRatio`
 *    on 0.4 (or `> messageBudget − contextWindow × thresholdRatio` on 0.3). Stock headroom is
 *    **32768 on 0.4** (0.3 used 65536), so a 131072-token route compacts at 75 %, not the
 *    configured 90 % (and at 37.5 % with 0.3's stock 65536). A generated preset therefore
 *    emits a per-route headroom that lets the ratio decide, computed with the legacy formula:
 *    it is small enough for 0.3 and still lets the ratio decide on 0.4 (where the output
 *    reserve no longer caps the pressure budget).
 * 2. `headroomTokens` doubles as the default `maxTokens` for compaction's own summarization
 *    call, so a generated preset states `maxTokens` explicitly.
 * 3. dsh 0.4's new summary-room validation rejects a policy whose maximum output above the
 *    trigger cannot reach `minSummaryTokens`; the generated policy lowers its own `maxTokens`
 *    to the fitted cap when no summarization route is configured. `maxTokens` is an allowed
 *    policy key on both lines, so one preset stays loadable on both.
 *
 * Pure arithmetic: no dsh imports, no I/O — the caller supplies the route inventory it read
 * from the live profile.
 *
 * @module dsh-command-context-trim/compaction-spec
 */

/** dsh 0.4.x's own defaults, for reference and for the "did we change anything" notes. */
export const COMPACTION_DEFAULTS = Object.freeze({
	thresholdRatio: 0.9,
	headroomTokens: 32768,
	maxTokens: 65536,
	minSummaryTokens: 16384,
	retainRatio: 0.16,
	quoteRatio: 0.16,
	quoteTokens: 32768,
	maxOverflowRetries: 1
});

/** dsh 0.3.x's defaults, kept for the legacy half of the arithmetic reports. */
export const LEGACY_COMPACTION_DEFAULTS = Object.freeze({
	thresholdRatio: 0.8,
	headroomTokens: 65536,
	retainRatio: 0.16,
	compactionRetries: 1,
	maxOverflowRetries: 1
});

/** dsh 0.4.x's stock `headroomTokens`, i.e. the pressure budget every route starts with. */
export const STOCK_HEADROOM = 32768;

/** dsh 0.3.x's stock `headroomTokens`. */
export const LEGACY_STOCK_HEADROOM = 65536;

/** Output tokens dsh 0.4.x keeps free below a context window when fitting a summary call. */
const SUMMARY_MARGIN_TOKENS = 32768;

/** The margin is one part in this many of the remaining room, up to {@link SUMMARY_MARGIN_TOKENS}. */
const SUMMARY_MARGIN_ROOM_SHARE = 4;

/** dsh's stock pruner clip threshold, in characters. Below this we would clip more aggressively than stock. */
export const PRUNER_STOCK_CHARS = 8192;

/** The largest clip threshold worth writing: beyond this the pruner stops protecting the budget. */
export const PRUNER_MAX_CHARS = 32768;

/** dsh prices a token at four characters (`@deepseek-ai/dsh-token-meter`'s CHARS_PER_TOKEN). */
const CHARS_PER_TOKEN = 4;

/**
 * The tool-result pruner threshold a route should use.
 *
 * dsh ships a fixed 8192 characters, which is safe on a large window and actively harmful on a small one: an agent
 * that reads a source file routinely gets 8.5–29.5 KB back, so stock clips exactly the unit it needs and the agent
 * re-reads it. The rule here keeps the pruner's job (no single result may dominate the budget) while never clipping
 * a whole-file read: one result may hold up to half of the route's message budget, capped at 32 KB and floored at
 * stock so it can never become more aggressive than what dsh ships.
 *
 * `max(8192, min(32768, 2 × messageBudgetTokens × 4 / 4))` — the two `4`s cancel, so the budget term is a plain
 * doubling: half the budget, expressed in characters.
 * @param route - `{contextWindow, maxTokens}` of the route being compacted.
 * @returns the clip threshold in characters.
 */
export function prunerCharsForRoute(route) {
	const window = Number(route?.contextWindow);
	const reserve = Number(route?.maxTokens ?? 0);
	if (!Number.isFinite(window) || window <= 0) return PRUNER_STOCK_CHARS;
	const budget = Math.max(0, window - (Number.isFinite(reserve) ? reserve : 0));
	const halfBudgetChars = budget * 2 * (CHARS_PER_TOKEN / CHARS_PER_TOKEN);
	return Math.max(PRUNER_STOCK_CHARS, Math.min(PRUNER_MAX_CHARS, Math.floor(halfBudgetChars)));
}


export const FALLBACK_SUMMARIZER_MAX_TOKENS = 8192;

/**
 * dsh 0.4.x's output cap for a summary call at one input size.
 *
 * Mirrors `fittedOutputCap` in `dsh-compaction-basic`: the cap is the smaller of the configured
 * `maxTokens` and the remaining room after a safety margin of one quarter of the room, at most 32768.
 * @param maxTokens - configured summary output cap.
 * @param contextWindow - context window of the routed model.
 * @param inputTokens - input size the summary call must carry (the pressure trigger).
 * @returns the fitted output cap in tokens; `<= 0` when the input leaves no room at all.
 */
export function summaryOutputCap(maxTokens, contextWindow, inputTokens) {
	const room = contextWindow - inputTokens;
	return Math.min(maxTokens, Math.floor(room - Math.min(SUMMARY_MARGIN_TOKENS, room / SUMMARY_MARGIN_ROOM_SHARE)));
}

/**
 * dsh 0.4.x's default minimum summary output for a configured `maxTokens`.
 * @param maxTokens - configured summary output cap.
 * @returns `min(16384, maxTokens)`.
 */
export function minSummaryTokensFor(maxTokens) {
	return Math.min(COMPACTION_DEFAULTS.minSummaryTokens, maxTokens);
}

/**
 * The largest `headroomTokens` at which the ratio term still decides the trigger on dsh 0.3.x,
 * floored at `reasoningBudget` so thinking models always retain generation headroom.
 *
 * The formula uses the message budget because that is the binding budget on 0.3.x. dsh 0.4.x
 * no longer subtracts the output reserve from the pressure budget, so this headroom is
 * conservative there and still lets the ratio decide (the target is reached even on routes whose
 * reserve dominates the window).
 * @param request - context window, reserved completion tokens, target ratio and optional reasoning budget.
 * @returns a non-negative integer headroom.
 */
export function headroomForRatio(request) {
	const { contextWindow, reservedCompletionTokens, thresholdRatio, reasoningBudget = 0 } = request;
	assertCapacity(contextWindow, reservedCompletionTokens, `headroom for a ${thresholdRatio} trigger`);
	if (reasoningBudget !== undefined && (!Number.isInteger(reasoningBudget) || reasoningBudget < 0)) {
		throw new Error(`compaction spec: reasoningBudget (${String(reasoningBudget)}) must be a non-negative integer`);
	}
	const messageBudget = contextWindow - reservedCompletionTokens;
	const ratioHeadroom = Math.max(0, messageBudget - Math.floor(contextWindow * thresholdRatio));
	return Math.max(reasoningBudget ?? 0, ratioHeadroom);
}

/**
 * Apply dsh's own spec arithmetic to one route policy on both supported lines.
 * @param request - window, reserve, ratio/headroom/retention policy.
 * @returns the resolved thresholds plus the fraction they represent, for 0.4 and (when it can fire) 0.3.
 * @throws when the route cannot support the requested policy at all.
 */
export function routedSpec(request) {
	const { contextWindow, reservedCompletionTokens, thresholdRatio, headroomTokens } = request;
	assertCapacity(contextWindow, reservedCompletionTokens, "spec arithmetic");
	const messageBudget = contextWindow - reservedCompletionTokens;
	const pressureBudget = contextWindow - headroomTokens;
	if (pressureBudget <= 0) {
		throw new Error(
			`compaction spec: contextWindow ${contextWindow} with ${headroomTokens} headroom leaves no pressure budget on dsh 0.4`
		);
	}
	const pressureBudgetLegacy = messageBudget - headroomTokens;
	const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget));
	const thresholdTokensLegacy =
		pressureBudgetLegacy > 0 ? Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudgetLegacy)) : undefined;
	const retainRatio = request.retainRatio ?? LEGACY_COMPACTION_DEFAULTS.retainRatio;
	const retainTokens = request.retainTokens ?? Math.floor(messageBudget * retainRatio);
	if (retainTokens >= thresholdTokens || (thresholdTokensLegacy !== undefined && retainTokens >= thresholdTokensLegacy)) {
		throw new Error(`compaction spec: retainTokens (${retainTokens}) must be less than threshold tokens (${thresholdTokens})`);
	}
	return Object.freeze({
		contextWindow,
		reservedCompletionTokens,
		messageBudget,
		pressureBudget,
		pressureBudgetLegacy,
		thresholdTokens,
		thresholdTokensLegacy,
		retainTokens,
		/** Actual trigger as a fraction of the window on dsh 0.4, after the headroom clamp. */
		achievedRatio: thresholdTokens / contextWindow,
		/** Actual trigger as a fraction of the window on dsh 0.3, or undefined when it has no pressure budget. */
		achievedRatioLegacy: thresholdTokensLegacy === undefined ? undefined : thresholdTokensLegacy / contextWindow
	});
}

/**
 * Build the `compaction-basic` config a tuned preset should carry.
 * @param request - target ratio, optional summarization route, optional reasoning budget and the route inventory.
 * @returns `{ config, policies, notes, skipped }` — config for the preset, notes for the operator.
 */
export function planCompactionTuning(request) {
	const { routes, targetRatio, summarizationRoute, reasoningBudget = 0 } = request;
	if (!(typeof targetRatio === 'number' && targetRatio > 0 && targetRatio <= 1)) {
		throw new Error(`compaction tuning: compactionTargetRatio (${String(targetRatio)}) must be a number in (0, 1]`);
	}
	if (reasoningBudget !== undefined && (!Number.isInteger(reasoningBudget) || reasoningBudget < 0)) {
		throw new Error(`compaction tuning: reasoningBudget (${String(reasoningBudget)}) must be a non-negative integer`);
	}
	const notes = [];
	const skipped = [];
	const policies = [];
	const percent = (ratio) => `${(ratio * 100).toFixed(1)} %`;
	const summarizerRoute = summarizationRoute === undefined ? undefined : findRoute(routes, summarizationRoute);
	const maxTokens = summarizerRoute?.maxTokens ?? FALLBACK_SUMMARIZER_MAX_TOKENS;
	if (summarizationRoute !== undefined && summarizerRoute === undefined) {
		notes.push(
			`summarization route ${summarizationRoute.provider}/${summarizationRoute.model} is not in the current route inventory — ` +
				'the generated preset still names it, but a typo would fail compaction at runtime'
		);
	}
	// A configured summarization route skips dsh 0.4's summary-room validation, and that
	// route's own window sizes the summary call, so per-policy maxTokens is left alone.
	const summarizationConfigured = summarizationRoute !== undefined;

	for (const route of routes) {
		const { provider, model, contextWindow, maxTokens: routeMaxTokens } = route;
		const routeReasoningBudget = route.reasoningBudget ?? reasoningBudget ?? 0;
		const reservedCompletionTokens = Number.isInteger(routeMaxTokens) ? routeMaxTokens : 0;
		const label = `${provider}/${model}`;
		if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
			skipped.push({ provider, model, reason: 'no declared contextWindow' });
			notes.push(`${label}: skipped — no declared contextWindow, so dsh cannot size a pressure threshold for it`);
			continue;
		}
		if (contextWindow - reservedCompletionTokens <= 0) {
			skipped.push({ provider, model, reason: 'output reserve covers the whole window' });
			notes.push(`${label}: skipped — maxTokens ${reservedCompletionTokens} leaves no message budget inside ${contextWindow}`);
			continue;
		}
		const headroomTokens = headroomForRatio({
			contextWindow,
			reservedCompletionTokens,
			thresholdRatio: targetRatio,
			reasoningBudget: routeReasoningBudget
		});
		let spec;
		try {
			spec = routedSpec({ contextWindow, reservedCompletionTokens, thresholdRatio: targetRatio, headroomTokens });
		} catch (error) {
			skipped.push({ provider, model, reason: error instanceof Error ? error.message : String(error) });
			notes.push(`${label}: skipped — ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		let policyMaxTokens;
		if (!summarizationConfigured) {
			const fitted = summaryOutputCap(maxTokens, contextWindow, spec.thresholdTokens);
			if (fitted < 1) {
				const reason = `no output room above the ${percent(spec.achievedRatio)} trigger for a summary on dsh 0.4`;
				skipped.push({ provider, model, reason });
				notes.push(`${label}: skipped — ${reason}`);
				continue;
			}
			// dsh 0.4 rejects a policy when fittedOutputCap(maxTokens, W, threshold) <
			// minSummaryTokens = min(16384, maxTokens). Lowering this policy's maxTokens to
			// the fitted cap makes the minimum exactly fit; 0.3 also accepts the key.
			if (fitted < maxTokens) policyMaxTokens = fitted;
		}
		policies.push(
			Object.freeze({
				provider,
				model,
				thresholdRatio: targetRatio,
				headroomTokens,
				...(policyMaxTokens === undefined ? {} : { maxTokens: policyMaxTokens })
			})
		);
		// Integer comparison, not ratios: flooring the ratio term is not a shortfall.
		const ratioTerm = Math.floor(contextWindow * targetRatio);
		let tail;
		if (spec.thresholdTokensLegacy === undefined) tail = ' (dsh 0.3 has no pressure budget at this headroom).';
		else if (spec.thresholdTokensLegacy === spec.thresholdTokens) tail = '.';
		else tail = `, ${percent(spec.achievedRatioLegacy)} (~${spec.thresholdTokensLegacy} tokens) on dsh 0.3.`;
		if (spec.thresholdTokens < ratioTerm) {
			if (headroomTokens === routeReasoningBudget && routeReasoningBudget > 0) {
				notes.push(
					`${label}: ${percent(targetRatio)} is capped at ${percent(spec.achievedRatio)} (~${spec.thresholdTokens} tokens) ` +
						`on dsh 0.4 to reserve ${routeReasoningBudget} headroom for reasoning${tail}`
				);
			} else {
				notes.push(
					`${label}: ${percent(targetRatio)} is unreachable inside this route — the pressure budget caps the trigger at ` +
						`${percent(spec.achievedRatio)} (~${spec.thresholdTokens} tokens) on dsh 0.4${tail} ` +
						'Raise contextWindow or lower maxTokens to move it.'
				);
			}
		} else if (spec.thresholdTokensLegacy === undefined) {
			notes.push(
				`${label}: triggers at ${percent(spec.achievedRatio)} (~${spec.thresholdTokens} tokens) on dsh 0.4; ` +
					'dsh 0.3 has no pressure budget at this headroom.'
			);
		} else if (spec.thresholdTokensLegacy === spec.thresholdTokens) {
			notes.push(`${label}: triggers at ${percent(spec.achievedRatio)} (~${spec.thresholdTokens} tokens).`);
		} else {
			notes.push(
				`${label}: triggers at ${percent(spec.achievedRatio)} (~${spec.thresholdTokens} tokens) on dsh 0.4, ` +
					`${percent(spec.achievedRatioLegacy)} (~${spec.thresholdTokensLegacy} tokens) on dsh 0.3.`
			);
		}
		if (policyMaxTokens !== undefined) {
			notes.push(
				`${label}: maxTokens ${policyMaxTokens} (top level ${maxTokens}) — dsh 0.4 needs its minimum summary output ` +
					'to fit in the room above the trigger.'
			);
		}
	}
	if (policies.length === 0) {
		throw new Error('compaction tuning: no route in the inventory can carry a pressure threshold; nothing to generate');
	}
	const topLevelHeadroom = Number.isInteger(reasoningBudget) && reasoningBudget > 0 ? reasoningBudget : 0;
	const config = {
		// The ratio the operator asked for. Headroom is zeroed at the top level (or set to reasoningBudget)
		// so any route NOT listed in modelPolicies also gets the ratio (not dsh's stock 32768/65536 default);
		// maxTokens is therefore stated explicitly, because headroom would otherwise supply it.
		thresholdRatio: targetRatio,
		headroomTokens: topLevelHeadroom,
		maxTokens,
		...(summarizationRoute === undefined
			? {}
			: { summarizationProvider: summarizationRoute.provider, summarizationModel: summarizationRoute.model }),
		modelPolicies: policies
	};
	notes.push(
		`top level: thresholdRatio ${targetRatio}, headroomTokens ${topLevelHeadroom}, maxTokens ${maxTokens}` +
			`${summarizationRoute === undefined ? '' : `, summarization on ${summarizationRoute.provider}/${summarizationRoute.model}`}`
	);
	return Object.freeze({
		config: Object.freeze(config),
		policies: Object.freeze(policies),
		notes: Object.freeze(notes),
		skipped: Object.freeze(skipped)
	});
}

/** Find one route entry by provider+model, exactly as dsh matches policies. */
function findRoute(routes, wanted) {
	return routes.find((route) => route.provider === wanted.provider && route.model === wanted.model);
}

function assertCapacity(contextWindow, reservedCompletionTokens, what) {
	if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
		throw new Error(`compaction spec: contextWindow (${String(contextWindow)}) must be a positive integer (${what})`);
	}
	if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
		throw new Error(`compaction spec: reservedCompletionTokens (${String(reservedCompletionTokens)}) must be a non-negative integer (${what})`);
	}
}
