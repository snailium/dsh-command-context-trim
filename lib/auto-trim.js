/**
 * Automatic trimming when a request hits the model's context wall.
 *
 * This is the unattended neighbour of `/trim`: a **prepended** request-finish
 * listener reacts to `CONTEXT_WINDOW_EXCEEDED`, frees space with no model call,
 * and asks the loop to retry. Only when it cannot help does the waterfall
 * continue into DSH's own recovery — which prunes oversized tool results and then
 * *summarizes*. That ordering is the whole point: dropping the oldest span is
 * cheap and works when every request is failing, whereas the summarizer must
 * itself fit the window while holding the region it is condensing, so on a small
 * local window it frequently fails for the same reason the original request did.
 *
 * Two lines, one handler: dsh 0.4.x dispatches `agent/request-finish` for every
 * finished attempt with `reason.failure` carrying the normalized error, while
 * dsh 0.3.x dispatched `agent/request-error` only for failures. The listener is
 * registered on both; the event that does not exist on the running line is inert.
 *
 * Why `prepend` matters: both are Cordis **waterfalls**, and
 * `@deepseek-ai/dsh-compaction-basic` registers its summarization recovery on the
 * same event. Listeners are stored in registration order and `{ prepend: true }`
 * unshifts to the front, so this listener runs first regardless of which bundle
 * mounted compaction (in a web profile compaction lives inside an agent-preset
 * isolate realm, mounted later than any host-plane plugin). Returning
 * `{ kind: 'retry' }` without calling `next()` vetoes the rest of the chain for
 * that attempt; calling `next()` hands the problem to compaction.
 *
 * When it cannot trim, it does not simply hand the wall to compaction: it *wraps*
 * compaction's own listener by calling `next()`, and if that comes back with no
 * action — compaction failed to recover and the turn is about to die with the
 * original error — it takes one last-resort (emergency) trim instead. That is the
 * only case where the head-protected task statement may be elided; the newest human
 * instruction is never crossed.
 *
 * Before any span is elided, oversized tool results are slimmed **in place** (the
 * cheap, information-preserving reduction DSH itself uses); a span is only elided
 * when that is not enough. See `./prune-first.js`.
 *
 * Every decision here logs at `warn`: an unattended rewrite of the user's context
 * must be visible in the host log, not filtered behind an info level (an earlier
 * run recorded a trim in the session log while the app log showed nothing).
 *
 * @module dsh-command-context-trim/auto-trim
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
import { logLineFor, describeError } from './render.js';
import { readConfig } from './config.js';
import { calibratedRequestTotal, executeTrim } from './trim-session.js';

/**
 * Register automatic context-overflow trimming.
 * @param ctx - plugin context (token meter, LLM service, events, logger).
 * @param config - resolved configuration.
 * @returns nothing; listeners are owned by the plugin's fiber and disposed with it.
 */
export function registerAutoTrim(ctx, rawConfig) {
	// Re-read per event: `compactionTargetRatio`/`compactionRoute` and `autoTrim`
	// are volatile handles, and the settings card may change them while the session runs.
	const config = () => readConfig(rawConfig);
	/** agent -> automatic trims already spent in the current overflow episode. */
	const spent = new WeakMap();
	/** agents that already used their one emergency trim this episode. */
	const emergencySpent = new WeakSet();
	/** session -> agent, so a successful assistant message can reset the budget. */
	const actors = new WeakMap();
	const onRequestFinished = async ({ agent, failure: legacyFailure, reason, signal }, next) => {
		// dsh 0.3.x: `agent/request-error` payload carries `failure`.
		// dsh 0.4.x: `agent/request-finish` payload carries `reason`, whose
		// `error`/`aborted` variants carry the normalized failure.
		const failure =
			legacyFailure ?? (reason?.kind === 'error' || reason?.kind === 'aborted' ? reason.failure : undefined);
		const current = config();
		if (current.autoTrim !== true || failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) {
			return next();
		}
		/**
		 * Hand the wall to compaction, then check whether it actually recovered.
		 * `next()` runs the rest of the waterfall and resolves to whatever the
		 * downstream handler returned: a value means compaction pruned and/or
		 * summarized and the loop is already retrying; `undefined` means the
		 * original error is about to be preserved and the turn will fail.
		 */
		const delegate = async () => {
			let downstream;
			try {
				downstream = await next();
			} catch (error) {
				// Compaction threw on its way out; keep the behaviour of the
				// non-emergency path when the switch is off.
				if (current.emergencyTrim !== true) throw error;
				downstream = undefined;
			}
			if (downstream !== undefined || signal.aborted || current.emergencyTrim !== true) return downstream;
			if (emergencySpent.has(agent)) {
				log(ctx, 'warn', 'context-overflow auto-trim: compaction could not recover and the emergency trim is spent; preserving the original error');
				return downstream;
			}
			const generation = agent.session.surface.replaceGeneration;
			let outcome;
			try {
				outcome = await executeTrim(ctx, current, { agent, signal, routedOnly: true, inPlaceFirst: true, emergency: true });
			} catch (error) {
				log(ctx, 'warn', `context-overflow auto-trim: emergency trim failed (${describeError(error)}); preserving the original error`);
				return downstream;
			}
			if (signal.aborted) return downstream;
			if (agent.session.surface.replaceGeneration <= generation) {
				log(ctx, 'warn', 'context-overflow auto-trim: compaction could not recover and nothing else can be trimmed; preserving the original error');
				return downstream;
			}
			emergencySpent.add(agent);
			actors.set(agent.session, agent);
			log(ctx, 'warn', `context-overflow auto-trim: compaction could not recover; emergency ${logLineFor(outcome)}`);
			return { kind: 'retry' };
		};
		const used = spent.get(agent) ?? 0;
		if (used >= current.maxAutoTrimRetries) {
			log(ctx, 'warn', `context-overflow auto-trim: retry budget spent (${used}); leaving recovery to compaction`);
			return delegate();
		}
		// First attempt trusts the routed model's declared window. Every later
		// attempt has proof that the declared window is wrong — this exact request
		// was rejected — so the target becomes a fraction of the size that just
		// failed, which converges even when the backend is far smaller than
		// settings.yaml claims.
		//
		// The failing size is the *real* one: the meter's fixed-density estimate
		// under-counts a real session, and a ceiling derived from the estimate
		// would be a ceiling on a number the backend never saw — the ladder would
		// keep aiming at a target that is still over the real window. The same
		// calibration factor the trim itself uses converts it.
		const failingTotal = calibratedRequestTotal(ctx, agent.session);
		const budgetCeiling =
			used === 0 ? undefined : Math.max(1, Math.floor(failingTotal * (1 - current.autoTrimShrink)));
		if (budgetCeiling !== undefined) {
			log(
				ctx,
				'warn',
				`context-overflow auto-trim: attempt ${used + 1} — a request of ~${failingTotal} tokens was still rejected; ` +
					`retargeting to ~${budgetCeiling} tokens. If this repeats, the routed model's contextWindow is larger than the ` +
					`backend actually serves — fix it in settings.yaml (and in the server's own context flag).`
			);
		}
		const generation = agent.session.surface.replaceGeneration;
		let outcome;
		try {
			outcome = await executeTrim(ctx, current, { agent, signal, routedOnly: true, budgetCeiling, inPlaceFirst: true });
		} catch (error) {
			log(ctx, 'warn', `context-overflow auto-trim failed (${describeError(error)}); leaving recovery to compaction`);
			return delegate();
		}
		if (signal.aborted) return next();
		if (agent.session.surface.replaceGeneration <= generation) {
			log(ctx, 'warn', `context-overflow auto-trim: nothing safely trimmable; leaving recovery to compaction`);
			return delegate();
		}
		spent.set(agent, used + 1);
		actors.set(agent.session, agent);
		log(ctx, 'warn', `context-overflow auto-trim: ${logLineFor(outcome)}`);
		return { kind: 'retry' };
	};
	// 0.4.x dispatches request-finish for every outcome; a non-overflow finish
	// fails the code test above and delegates to next(), so it is untouched.
	ctx.on('agent/request-finish', onRequestFinished, { prepend: true });
	// 0.3.x had only request-error; keep the listener so one bundle serves both lines.
	ctx.on('agent/request-error', onRequestFinished, { prepend: true });
	// Mirror compaction-basic's accounting: one overflow episode's budget resets
	// once the conversation advances or the agent goes idle.
	ctx.on('agent/status', ({ agent, status }) => {
		if (status !== 'idle') return;
		spent.delete(agent);
		emergencySpent.delete(agent);
	});
	ctx.on('session/event', (session, event) => {
		if (event.type !== 'assistant/message') return;
		const agent = actors.get(session);
		if (agent === undefined) return;
		spent.delete(agent);
		emergencySpent.delete(agent);
	});
}

/** Log through the context logger when it is available. */
function log(ctx, level, message) {
	const logger = ctx.logger;
	if (logger?.[level] === undefined) return;
	logger[level](`context-trim: ${message}`);
}
