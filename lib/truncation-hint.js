/**
 * A hint when the provider cut a reply short.
 *
 * A reply that ends on a length stop is not an error: the request succeeded, the
 * provider simply stopped generating. The automatic trim listens for
 * `CONTEXT_WINDOW_EXCEEDED`, so it never sees this case — and the user gets a
 * turn that is silently missing its answer.
 *
 * The plugin does not trim here. A length stop has two very different causes, and
 * only one of them is the context: the provider may have cut the generation at its
 * own output allowance, or it may have cut it because the request no longer fit.
 * The hint states the two numbers that tell them apart — how much the request
 * carried, and how much room the window had — and lets the user decide. The hint
 * is written into the session, because that is where the user is looking.
 *
 * @module dsh-command-context-trim/truncation-hint
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { TRIM_SOURCE_KIND } from './apply.js';
import { budgetFor } from './config.js';
import { requestPricer } from './trim-session.js';

/** Plugin name written into the hint message's source marker. */
const HINT_PLUGIN = 'dsh-command-context-trim';

/** The source kind a v4 session requires from a third-party producer. */
const HINT_SOURCE = Object.freeze({ kind: TRIM_SOURCE_KIND, plugin: HINT_PLUGIN });

/**
 * Whether the provider ended this reply on its output limit.
 *
 * The stop reason travels in the finish chunk of the event's stream, in two
 * shapes depending on the adapter: the normalised `reason.kind`, and the raw
 * provider's `stopReason` inside the replay state.
 *
 * @param event - the `assistant/message` event.
 * @returns the stop reason, or undefined when the reply ended normally.
 */
export function stopReasonOf(event) {
	for (const entry of event?.data?.stream ?? []) {
		const chunk = entry?.chunk;
		if (chunk?.type !== 'finish') continue;
		const reason = chunk?.reason?.kind;
		if (reason === 'max-tokens') return 'max-tokens';
		const raw = chunk?.replayState?.response?.stopReason;
		if (raw === 'length') return 'max-tokens';
	}
	return undefined;
}

/**
 * The context window the last request under this route declared.
 * @param session - session whose log is read.
 * @returns the window in tokens, or undefined when the log records none.
 */
function declaredWindow(session) {
	const window = session.requestContext?.()?.contextWindow;
	return Number.isInteger(window) && window > 0 ? window : undefined;
}

/**
 * The output allowance the last request under this route declared.
 * @param session - session whose log is read.
 * @returns the allowance in tokens, or undefined when the header records none.
 */
function declaredAllowance(session) {
	const maxTokens = session.requestHeader()?.config?.maxTokens;
	return Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : undefined;
}

/**
 * Build the hint's text.
 *
 * The numbers are the whole point: the request's real size against the window,
 * and the room the window had left for the reply. A request that is far below
 * the window was not stopped by the context, and saying so is more useful than
 * suggesting a trim that would free nothing.
 *
 * @param params - the measured numbers.
 * @returns the message text.
 */
function hintText({ total, measured, window, budget, allowance, produced }) {
	// A count the provider itself returned is not an estimate, and printing it with the
	// "~" the rest of the plugin uses for its own arithmetic would understate it.
	const size = measured ? `${total}` : `~${total}`;
	const allowanceText =
		allowance === undefined
			? ''
			: ` It was allowed ${allowance} tokens of output and produced${produced > 0 ? ` ${produced}` : ' none'}.`;
	if (window === undefined) {
		return (
			`[context-trim] the provider cut the previous reply short (a length stop). The request carried ` +
			`${size} tokens.${allowanceText} Run /trim to shrink the context, or raise the model's output allowance.`
		);
	}
	if (total <= budget) {
		return (
			`[context-trim] the provider cut the previous reply short (a length stop). The request carried ` +
			`${size} tokens of a ${window}-token window, within the ${budget}-token budget, so the context is not ` +
			`what stopped it.${allowanceText} The provider's own output limit is the likely cause.`
		);
	}
	return (
		`[context-trim] the provider cut the previous reply short (a length stop). The request carried ` +
		`${size} tokens of a ${window}-token window, over the ${budget}-token budget.${allowanceText} ` +
		`Run /trim to shrink the context.`
	);
}

/**
 * Register the truncation hint.
 *
 * One hint per episode: once the provider has cut a reply, the next replies in
 * the same stretch are cut for the same reason, and a note per reply would bury
 * the conversation. A reply that ends normally clears the episode.
 *
 * @param ctx - plugin context (token meter, logger).
 * @param rawConfig - the row's raw configuration; re-read per event, like the automatic trim does.
 * @returns a disposer that stops listening.
 */
export function registerTruncationHint(ctx, rawConfig) {
	const hinted = new WeakSet();
	const listener = (session, event) => {
		const cut = cutEventOf(event);
		if (cut === undefined) {
			if (event?.type === 'assistant/message') hinted.delete(session);
			return;
		}
		if (hinted.has(session)) return;
		hinted.add(session);
		// The hint cannot be written from here. `session/event` is dispatched from
		// inside the commit that published the event — `Session.commit` marks the
		// attachment as appending for the duration of the dispatch — and an append
		// re-entered from a listener is refused outright ("session append cannot
		// reenter while another append is being published"), before the log changes.
		// Deferring past the current stack is what makes the append legal, and it also
		// lets the turn close first, so the hint reads as a note on the finished turn
		// rather than a message wedged into the middle of it.
		const timer = setTimeout(() => {
			try {
				const config = typeof rawConfig === 'function' ? rawConfig() : rawConfig;
				appendHint(ctx, session, cut, config);
			} catch (error) {
				log(ctx, 'warn', `could not write the truncation hint (${describe(error)}); the reply was still cut short`);
			}
		}, 0);
		timer.unref?.();
	};
	// Cordis returns a disposer from `on`; `off` is not part of every version's surface.
	const dispose = ctx.on('session/event', listener);
	return () => {
		if (typeof dispose === 'function') dispose();
	};
}

/**
 * The event that reports a cut reply, if this one does.
 *
 * Two shapes report it, and either alone would miss a harness line: the assistant
 * message carries the provider's finish chunk (and the usage the hint quotes),
 * while `turn/end` carries the normalised reason — which is what a session records
 * when the reply is cut for any adapter-specific reason the stream does not name.
 *
 * @param event - one committed session event.
 * @returns the event to quote, or undefined when the reply ended normally.
 */
function cutEventOf(event) {
	if (event?.type === 'assistant/message') return stopReasonOf(event) === undefined ? undefined : event;
	if (event?.type === 'turn/end' && event?.data?.reason?.kind === 'max-tokens') return event;
	return undefined;
}

/**
 * Write the hint into the session.
 * @param ctx - plugin context (token meter).
 * @param session - session the hint belongs to.
 * @param event - the truncated `assistant/message` event.
 * @param config - resolved configuration.
 */
function appendHint(ctx, session, event, config) {
	const header = session.requestHeader();
	if (header === undefined) return;
	const window = declaredWindow(session);
	const allowance = declaredAllowance(session);
	const usage = event?.data?.usage;
	const produced = Number(usage?.outputTokens ?? 0);
	// The provider's own count is the truth for THIS request: `inputTokens` plus the
	// cache reads and writes it charged are exactly the prompt it saw. The plugin's
	// price is a per-route prior — it can be far off for one request whose content has
	// a different density (a session built on another route, then switched here) — so it
	// is only the fallback for a reply whose usage did not land.
	const measuredPrompt = promptTokensOf(usage);
	const measured = measuredPrompt !== undefined;
	const total = measured ? measuredPrompt : requestPricer(ctx, session, header).view(ctx.tokenMeter.measure(session, header)).totalTokens;
	let budget;
	try {
		budget = window === undefined ? undefined : budgetFor(window, config, allowance);
	} catch {
		budget = undefined;
	}
	const text = hintText({ total, measured, window, budget, allowance, produced });
	session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: HINT_SOURCE }), {
		surfaceOp: 'append'
	});
	log(ctx, 'warn', `the provider cut a reply short: ${text}`);
}

/**
 * The prompt size the provider charged for one reply.
 * @param usage - the assistant message's usage record, if any.
 * @returns the prompt tokens, or undefined when the reply carried no usage.
 */
function promptTokensOf(usage) {
	if (usage === undefined || usage === null) return undefined;
	const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
	const total = parts.reduce((sum, value) => (Number.isFinite(value) && value > 0 ? sum + value : sum), 0);
	return total > 0 ? total : undefined;
}

/** Log through the context logger when it is available. */
function log(ctx, level, message) {
	const logger = ctx.logger;
	if (logger?.[level] === undefined) return;
	logger[level](`context-trim: ${message}`);
}

/** Describe an error without leaking a stack into the log. */
function describe(error) {
	return error instanceof Error ? error.message : String(error);
}
