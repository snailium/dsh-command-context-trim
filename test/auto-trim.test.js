import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { Session, deriveEventMessage, createSession } from './session-api.js';
import { registerAutoTrim } from '../lib/auto-trim.js';
import { resolveConfig } from '../lib/config.js';

/** Heuristic node price, matching the token meter's own /4 vocabulary. */
const priceMessage = (message) => Math.ceil(JSON.stringify(message.content).length / 4) + 4;

/** Minimal token meter pricing a real session surface. */
const stubMeter = () => ({
	measure(session) {
		const nodes = session.surface.nodes.map((seq) => {
			const message = deriveEventMessage(session.eventAt(seq));
			return { seq, heuristicTokens: message === null ? 0 : priceMessage(message) };
		});
		const surfaceTokens = nodes.reduce((total, node) => total + node.heuristicTokens, 0);
		return { nodes, surfaceTokens, totalTokens: surfaceTokens };
	},
	estimateMessage: priceMessage
});

const taskMessage = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });

/** One task statement plus fat assistant/tool-result pairs on the surface. */
function buildSession(pairs = 8) {
	const session = createSession('auto-trim-test');
	session.append('user/message', taskMessage('Build the thing.'), { surfaceOp: 'append' });
	for (let turn = 1; turn <= pairs; turn += 1) {
		session.append('turn/start', { turn });
		session.append('step/start', { turn, step: 1 });
		session.append(
			'assistant/message',
			{
				turn,
				step: 1,
				stream: [],
				message: createAssistantMessage({
					content: [
						{ type: 'text', text: 'x'.repeat(4000) },
						{ type: 'tool-call', id: `call-${turn}`, name: 'bash', arguments: '{"command":"ls"}' }
					],
					source: { provider: 'mock', model: 'mock-1' }
				})
			},
			{ surfaceOp: 'append' }
		);
		session.append(
			'tool/result',
			{
				turn,
				step: 1,
				message: createToolResultMessage({ callId: `call-${turn}`, content: [{ type: 'text', text: 'y'.repeat(4000) }], isError: false })
			},
			{ surfaceOp: 'append' }
		);
		session.append('step/end', { turn, step: 1 });
		session.append('turn/end', { turn, reason: 'completed' });
	}
	return session;
}

/** Agent stub: a session, a fallback route, and idle-maintenance passthrough. */
const stubAgent = (session) => ({
	session,
	options: { provider: 'mock', model: 'mock-1' },
	runMaintenance: (job) => job(new AbortController().signal)
});

/** Capture the listeners this plugin registers without a full cordis host. */
function captureContext(config) {
	const listeners = new Map();
	const logs = [];
	const logRecords = [];
	const record = (level) => (message) => {
		logs.push(String(message));
		logRecords.push({ level, message: String(message) });
	};
	const ctx = {
		logger: { info: record('info'), warn: record('warn') },
		on(name, listener, options) {
			const entries = listeners.get(name) ?? [];
			entries.push({ listener, options });
			listeners.set(name, entries);
			return () => undefined;
		},
		tokenMeter: stubMeter(),
		llm: { resolveModelInfo: async () => ({ context: { contextWindow: 16000 } }) },
		get: () => undefined
	};
	registerAutoTrim(ctx, resolveConfig(config));
	return {
		ctx,
		logs,
		logRecords,
		listener: (name) => listeners.get(name)?.[0],
		entries: (name) => listeners.get(name) ?? []
	};
}

const overflow = { code: 'CONTEXT_WINDOW_EXCEEDED' };

// ── the mechanism the automatic path depends on ─────────────────────────────

test('cordis: a prepended listener runs first and can veto the rest of the waterfall', async () => {
	const ctx = new Context();
	const seen = [];
	ctx.on('agent/request-error', async (payload, next) => {
		seen.push('registered-first');
		return next();
	});
	ctx.on(
		'agent/request-error',
		async (payload, next) => {
			seen.push('prepended');
			return { kind: 'retry' };
		},
		{ prepend: true }
	);
	const action = await ctx.waterfall('agent/request-error', { failure: overflow }, () => {
		seen.push('inner');
		return undefined;
	});
	assert.deepEqual(seen, ['prepended'], 'a prepended listener that returns without next() must veto the chain');
	assert.deepEqual(action, { kind: 'retry' });
});

test('cordis: without prepend the earlier registration wins (why prepend is required)', async () => {
	const ctx = new Context();
	const seen = [];
	ctx.on('agent/request-error', async (payload, next) => {
		seen.push('first');
		return { kind: 'retry' };
	});
	ctx.on('agent/request-error', async (payload, next) => {
		seen.push('second');
		return next();
	});
	await ctx.waterfall('agent/request-error', { failure: overflow }, () => undefined);
	assert.deepEqual(seen, ['first']);
});

test('the plugin registers its overflow listener prepended', () => {
	const { entries } = captureContext({});
	for (const event of ['agent/request-finish', 'agent/request-error']) {
		const entry = entries(event)[0];
		assert.equal(entry.options?.prepend, true, `${event} must be prepended so the trim runs before compaction`);
	}
});

// dsh 0.4.x finishes every attempt through `agent/request-finish` with a `reason`.
const finishError = (code = 'CONTEXT_WINDOW_EXCEEDED') => ({
	kind: 'error',
	failure: { code }
});

test('it trims a dsh 0.4 capture wall through agent/request-finish', async () => {
	const { listener } = captureContext({ maxAutoTrimRetries: 1 });
	const session = buildSession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	let nexted = false;
	const action = await listener('agent/request-finish').listener(
		{ agent, reason: finishError(), signal: new AbortController().signal },
		() => {
			nexted = true;
			return undefined;
		}
	);
	assert.deepEqual(action, { kind: 'retry' });
	assert.equal(nexted, false, 'the chain (compaction summarisation) must not run after a successful trim');
	assert.ok(session.surface.replaceGeneration > generation, 'the surface must actually shrink');
});

test('request-finish leaves every other finish reason to the chain', async () => {
	const { listener } = captureContext({});
	const session = buildSession();
	const agent = stubAgent(session);
	const seq = session.seq;
	let calls = 0;
	const next = () => {
		calls += 1;
		return undefined;
	};
	const aborted = new AbortController();
	aborted.abort();
	const payloads = [
		{ agent, reason: { kind: 'stop' }, signal: new AbortController().signal },
		{ agent, reason: { kind: 'tool-calls' }, signal: new AbortController().signal },
		{ agent, reason: { kind: 'max-tokens', maxTokens: 100 }, signal: new AbortController().signal },
		{ agent, reason: finishError('RATE_LIMIT'), signal: new AbortController().signal },
		{ agent, reason: { kind: 'aborted', failure: { code: 'ABORTED' } }, signal: new AbortController().signal },
		{ agent, reason: finishError(), signal: aborted.signal }
	];
	for (const payload of payloads) await listener('agent/request-finish').listener(payload, next);
	assert.equal(calls, payloads.length);
	assert.equal(session.seq, seq, 'nothing may be trimmed');
});

test('request-finish takes the emergency trim when downstream compaction cannot recover', async () => {
	const { listener } = captureContext({});
	const session = buildHeadHeavySession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	const action = await listener('agent/request-finish').listener(
		{ agent, reason: finishError(), signal: new AbortController().signal },
		() => undefined
	);
	assert.deepEqual(action, { kind: 'retry' });
	assert.ok(session.surface.replaceGeneration > generation);
	assert.ok(hasUserMessageReplacement(session));
});

// ── the handler's behaviour ─────────────────────────────────────────────────

test('it trims on the context wall and asks for a retry without summarising', async () => {
	const { listener } = captureContext({ maxAutoTrimRetries: 1 });
	const session = buildSession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	let nexted = false;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => {
		nexted = true;
		return undefined;
	});
	assert.deepEqual(action, { kind: 'retry' });
	assert.equal(nexted, false, 'the chain (compaction summarisation) must not run after a successful trim');
	assert.ok(session.surface.replaceGeneration > generation, 'the surface must actually shrink');
	assert.equal(session.eventAt(session.seq - 1).type, 'user/message');
	assert.equal(session.eventAt(session.seq - 2).type, 'compaction/prune');
});

test('it leaves unrelated failures and aborted turns to the rest of the chain', async () => {
	const { listener } = captureContext({});
	const session = buildSession();
	const agent = stubAgent(session);
	const seq = session.seq;
	let calls = 0;
	const next = () => {
		calls += 1;
		return undefined;
	};
	await listener('agent/request-error').listener({ agent, failure: { code: 'RATE_LIMIT' }, signal: new AbortController().signal }, next);
	const aborted = new AbortController();
	aborted.abort();
	await listener('agent/request-error').listener({ agent, failure: overflow, signal: aborted.signal }, next);
	assert.equal(calls, 2);
	assert.equal(session.seq, seq, 'nothing may be trimmed');
});

test('it exhausts its retry budget and then defers to compaction', async () => {
	const { listener } = captureContext({ maxAutoTrimRetries: 1 });
	const session = buildSession();
	const agent = stubAgent(session);
	const next = () => undefined;
	assert.deepEqual(await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next), {
		kind: 'retry'
	});
	const seq = session.seq;
	assert.equal(await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next), undefined);
	assert.equal(session.seq, seq, 'the second overflow must not trim again inside the same episode');
});

test('an assistant message resets the retry budget', async () => {
	const { listener, entries, logs } = captureContext({ maxAutoTrimRetries: 1 });
	const session = buildSession();
	const agent = stubAgent(session);
	const next = () => undefined;
	const first = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next);
	assert.deepEqual(first, { kind: 'retry' }, 'the first overflow must trim');
	// The conversation advanced: the same session reports a completed assistant message.
	session.append(
		'assistant/message',
		{ turn: 99, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'mock', model: 'mock-1' } }) },
		{ surfaceOp: 'append' }
	);
	for (const entry of entries('session/event')) {
		entry.listener(session, { type: 'assistant/message' });
	}
	// The first trim brought the request under budget; grow the conversation again
	// so a second overflow is genuinely over the line.
	session.append('turn/start', { turn: 99 });
	session.append('step/start', { turn: 99, step: 1 });
	session.append(
		'assistant/message',
		{
			turn: 99,
			step: 1,
			stream: [],
			message: createAssistantMessage({
				content: [
					{ type: 'text', text: 'z'.repeat(4000) },
					{ type: 'tool-call', id: 'call-99', name: 'bash', arguments: '{"command":"ls"}' }
				],
				source: { provider: 'mock', model: 'mock-1' }
			})
		},
		{ surfaceOp: 'append' }
	);
	session.append(
		'tool/result',
		{ turn: 99, step: 1, message: createToolResultMessage({ callId: 'call-99', content: [{ type: 'text', text: 'w'.repeat(4000) }], isError: false }) },
		{ surfaceOp: 'append' }
	);
	session.append('step/end', { turn: 99, step: 1 });
	session.append('turn/end', { turn: 99, reason: 'completed' });
	// With the budget refreshed, the next overflow is handled again rather than
	// short-circuiting on "retry budget spent".
	logs.length = 0;
	await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next);
	assert.equal(
		logs.some((line) => line.includes('retry budget spent')),
		false,
		'the budget must be fresh after a completed assistant message'
	);
});

test('it defers when the fixed request envelope already exceeds the budget', async () => {
	const { ctx, listener } = captureContext({});
	// An envelope larger than any budget makes every span plan infeasible.
	ctx.tokenMeter = {
		measure(session) {
			const priced = stubMeter().measure(session);
			return { ...priced, totalTokens: priced.surfaceTokens + 50000 };
		},
		estimateMessage: priceMessage
	};
	const session = buildSession(1);
	const agent = stubAgent(session);
	const seq = session.seq;
	let nexted = false;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => {
		nexted = true;
		return undefined;
	});
	assert.equal(action, undefined);
	assert.equal(nexted, true, 'compaction must get its chance when trimming cannot help');
	assert.equal(session.seq, seq);
});

test('it defers when the target route declares no window', async () => {
	const { ctx, listener } = captureContext({});
	ctx.llm = {
		resolveModelInfo: async () => {
			throw new Error('unknown model route mock:mock-1');
		}
	};
	const session = buildSession();
	const agent = stubAgent(session);
	const seq = session.seq;
	let nexted = false;
	await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => {
		nexted = true;
		return undefined;
	});
	assert.equal(nexted, true);
	assert.equal(session.seq, seq);
});

test('autoTrim: false keeps the listener resident but delegates to next() on overflow', async () => {
	const { entries, listener } = captureContext({ autoTrim: false });
	assert.equal(entries('agent/request-error').length, 1, 'listener stays resident to support dynamic GUI toggles');
	const session = buildSession();
	const agent = stubAgent(session);
	const seq = session.seq;
	let nexted = false;
	const outcome = await listener('agent/request-error').listener(
		{ agent, failure: overflow, signal: new AbortController().signal },
		() => {
			nexted = true;
			return 'from-downstream';
		}
	);
	assert.equal(nexted, true);
	assert.equal(outcome, 'from-downstream');
	assert.equal(session.seq, seq, 'session was not touched');
});

test('autoTrim reacts dynamically to volatile runtime toggle', async () => {
	let autoTrimEnabled = false;
	const volatileHandle = { get: () => autoTrimEnabled };
	const listeners = new Map();
	const ctx = {
		logger: { info() {}, warn() {} },
		on(name, listener, options) {
			const entries = listeners.get(name) ?? [];
			entries.push({ listener, options });
			listeners.set(name, entries);
			return () => undefined;
		},
		tokenMeter: stubMeter(),
		llm: { resolveModelInfo: async () => ({ context: { contextWindow: 16000 } }) },
		get: () => undefined
	};
	registerAutoTrim(ctx, { autoTrim: volatileHandle });
	const session = buildSession();
	const agent = stubAgent(session);

	// Initially false -> delegates to next()
	let nexted = false;
	await listeners.get('agent/request-error')[0].listener(
		{ agent, failure: overflow, signal: new AbortController().signal },
		() => {
			nexted = true;
			return undefined;
		}
	);
	assert.equal(nexted, true);

	// Dynamically toggled to true -> executes auto-trim
	autoTrimEnabled = true;
	const result = await listeners.get('agent/request-error')[0].listener(
		{ agent, failure: overflow, signal: new AbortController().signal },
		() => undefined
	);
	assert.deepEqual(result, { kind: 'retry' });
});


test('it never touches ordinary compaction: no pre-step/pressure hook is registered', () => {
	const { entries } = captureContext({});
	const names = [...new Set([...entries('agent/pre-step'), ...entries('agent/request-error')])].length;
	assert.equal(names > 0, true);
	assert.equal(entries('agent/pre-step').length, 0, 'pressure compaction must stay untouched');
	assert.equal(entries('session/event').length, 1, 'only the assistant-message budget reset');
	assert.equal(entries('agent/status').length, 1, 'only the idle budget reset');
	// and the overflow listener is gated on the context-wall code, nothing else
	const source = entries('agent/request-error')[0].listener.toString();
	assert.match(source, /CONTEXT_WINDOW_EXCEEDED/);
});

test('a repeat overflow retargets to a fraction of the request that just failed', async () => {
	const { listener } = captureContext({ maxAutoTrimRetries: 3, autoTrimShrink: 0.5 });
	const session = buildSession();
	const agent = stubAgent(session);
	const next = () => undefined;
	const overflowCall = () => listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next);

	assert.deepEqual(await overflowCall(), { kind: 'retry' }, 'the first attempt trusts the declared window');
	const afterFirst = stubMeter().measure(session).totalTokens;
	// Simulate the retry being rejected again: the declared window lied.
	const action = await overflowCall();
	assert.deepEqual(action, { kind: 'retry' });
	const afterSecond = stubMeter().measure(session).totalTokens;
	assert.ok(
		afterSecond <= Math.floor(afterFirst * 0.5) + 64,
		`the repeat attempt must halve the failing request (${afterFirst} -> ${afterSecond})`
	);
});

test('a repeat overflow says the declared contextWindow does not match the backend', async () => {
	const { listener, logs } = captureContext({ maxAutoTrimRetries: 3, autoTrimShrink: 0.5 });
	const session = buildSession();
	const agent = stubAgent(session);
	const next = () => undefined;
	const overflowCall = () => listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next);
	await overflowCall();
	logs.length = 0;
	await overflowCall();
	assert.equal(
		logs.some((line) => line.includes('contextWindow is larger than the backend actually serves')),
		true,
		'the second attempt must point at the misdeclared window'
	);
});

test('every automatic-trim decision is logged at warn, so it survives the default log level', async () => {
	const { listener, logRecords } = captureContext({ maxAutoTrimRetries: 1 });
	const session = buildSession();
	const agent = stubAgent(session);
	const next = () => undefined;
	const overflowCall = () => listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, next);
	await overflowCall();
	await overflowCall();
	const decisions = logRecords.filter((entry) => entry.message.includes('context-overflow auto-trim'));
	assert.ok(decisions.length >= 2, `expected a line per decision, saw ${decisions.length}`);
	assert.deepEqual([...new Set(decisions.map((entry) => entry.level))], ['warn']);
});

/** One open turn whose tool result alone exceeds the in-place prune threshold. */
function buildHugeToolResultSession() {
	const session = createSession('auto-trim-prune');
	session.append('user/message', taskMessage('read the big file'), { surfaceOp: 'append' });
	session.append('turn/start', { turn: 1 });
	session.append('step/start', { turn: 1, step: 1 });
	session.append(
		'assistant/message',
		{
			turn: 1,
			step: 1,
			stream: [],
			message: createAssistantMessage({
				content: [{ type: 'tool-call', id: 'call-big', name: 'bash', arguments: '{}' }],
				source: { provider: 'mock', model: 'mock-1' }
			})
		},
		{ surfaceOp: 'append' }
	);
	session.append(
		'tool/result',
		{
			turn: 1,
			step: 1,
			message: createToolResultMessage({ callId: 'call-big', content: [{ type: 'text', text: 'z'.repeat(40_000) }], isError: false })
		},
		{ surfaceOp: 'append' }
	);
	return session;
}

/** Whether any surface replacement on this session is a user/message (a span elision). */
function hasUserMessageReplacement(session) {
	for (let seq = 0; seq < session.seq; seq += 1) {
		const event = session.eventAt(seq);
		if (event?.type === 'user/message' && typeof event.surfaceOp === 'object') return true;
	}
	return false;
}

test('slims one oversized tool result in place and retries without eliding any span', async () => {
	const { listener, logs } = captureContext({ maxAutoTrimRetries: 3 });
	const session = buildHugeToolResultSession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => undefined);
	assert.deepEqual(action, { kind: 'retry' });
	assert.ok(session.surface.replaceGeneration > generation, 'the surface must change');
	const claim = session.eventAt(session.seq - 2);
	const replacement = session.eventAt(session.seq - 1);
	assert.equal(claim.type, 'compaction/prune');
	assert.equal(replacement.type, 'tool/result');
	assert.equal(replacement.data.message.source.callId, 'call-big', 'the tool call keeps its result');
	assert.equal(hasUserMessageReplacement(session), false, 'no span may be elided when slimming in place is enough');
	assert.equal(logs.some((line) => line.includes('in place')), true, 'the decision must say it slimmed in place');
	assert.equal(logs.some((line) => line.includes('context-overflow auto-trim')), true);
});

test('falls back to a span elision only when slimming in place is not enough', async () => {
	const { listener } = captureContext({ maxAutoTrimRetries: 3 });
	// Big assistant text (not a tool result) plus one oversized tool result: the
	// in-place slim cannot reach the budget on its own, so a span must follow.
	const session = buildSession(10);
	session.append('turn/start', { turn: 99 });
	session.append('step/start', { turn: 99, step: 1 });
	session.append(
		'assistant/message',
		{
			turn: 99,
			step: 1,
			stream: [],
			message: createAssistantMessage({
				content: [
					{ type: 'text', text: 'q'.repeat(60_000) },
					{ type: 'tool-call', id: 'call-late', name: 'bash', arguments: '{}' }
				],
				source: { provider: 'mock', model: 'mock-1' }
			})
		},
		{ surfaceOp: 'append' }
	);
	session.append(
		'tool/result',
		{ turn: 99, step: 1, message: createToolResultMessage({ callId: 'call-late', content: [{ type: 'text', text: 'w'.repeat(40_000) }], isError: false }) },
		{ surfaceOp: 'append' }
	);
	session.append('step/end', { turn: 99, step: 1 });
	session.append('turn/end', { turn: 99, reason: 'completed' });
	const agent = stubAgent(session);
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => undefined);
	assert.deepEqual(action, { kind: 'retry' });
	assert.equal(hasUserMessageReplacement(session), true, 'the span fallback must run');
});

/** A surface whose only freeable mass sits inside the head protection. */
function buildHeadHeavySession() {
	const session = createSession('auto-trim-emergency');
	// Head-protected (protectHeadNodes 1): the only large node on the surface.
	session.append('user/message', taskMessage('T'.repeat(30_000)), { surfaceOp: 'append' });
	// The newest human instruction is the anchor and stays untouchable.
	session.append('user/message', taskMessage('keep me'), { surfaceOp: 'append' });
	session.append('turn/start', { turn: 1 });
	session.append('step/start', { turn: 1, step: 1 });
	session.append(
		'assistant/message',
		{
			turn: 1,
			step: 1,
			stream: [],
			message: createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'mock', model: 'mock-1' } })
		},
		{ surfaceOp: 'append' }
	);
	return session;
}

test('a downstream recovery is respected: no emergency trim is taken', async () => {
	const { listener, logs } = captureContext({});
	const session = buildHeadHeavySession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => ({ kind: 'retry' }));
	assert.deepEqual(action, { kind: 'retry' }, 'compaction\'s own retry is passed through');
	assert.equal(session.surface.replaceGeneration, generation, 'nothing is trimmed when compaction recovered');
	assert.equal(logs.some((line) => line.includes('emergency')), false);
});

test('a failed compaction is rescued by one emergency trim of the head-protected statement', async () => {
	const { listener, logs } = captureContext({});
	const session = buildHeadHeavySession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => undefined);
	assert.deepEqual(action, { kind: 'retry' }, 'the turn is rescued instead of dying with the original error');
	assert.ok(session.surface.replaceGeneration > generation, 'the surface changed');
	assert.ok(hasUserMessageReplacement(session), 'the emergency trim elided a span');
	assert.equal(logs.some((line) => line.includes('compaction could not recover; emergency')), true, `expected the emergency log, saw ${JSON.stringify(logs)}`);

	// Once per episode: a second failure in the same episode must not trim again.
	const before = session.surface.replaceGeneration;
	logs.length = 0;
	const second = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => undefined);
	assert.equal(second, undefined, 'the emergency budget is spent, so the original error is preserved');
	assert.equal(session.surface.replaceGeneration, before);
	assert.equal(logs.some((line) => line.includes('emergency trim is spent')), true);
});

test('emergencyTrim: false keeps the old hand-off behaviour', async () => {
	const { listener, logs } = captureContext({ emergencyTrim: false });
	const session = buildHeadHeavySession();
	const agent = stubAgent(session);
	const generation = session.surface.replaceGeneration;
	const action = await listener('agent/request-error').listener({ agent, failure: overflow, signal: new AbortController().signal }, () => undefined);
	assert.equal(action, undefined);
	assert.equal(session.surface.replaceGeneration, generation);
	assert.equal(logs.some((line) => line.includes('emergency')), false);
});

test('a throwing downstream is swallowed only when the emergency path can run', async () => {
	const withEmergency = captureContext({});
	const session = buildHeadHeavySession();
	const generation = session.surface.replaceGeneration;
	const rescued = await withEmergency.listener('agent/request-error').listener(
		{ agent: stubAgent(session), failure: overflow, signal: new AbortController().signal },
		() => {
			throw new Error('compaction blew up');
		}
	);
	assert.deepEqual(rescued, { kind: 'retry' });
	assert.ok(session.surface.replaceGeneration > generation);

	const withoutEmergency = captureContext({ emergencyTrim: false });
	await assert.rejects(
		withoutEmergency.listener('agent/request-error').listener(
			{ agent: stubAgent(buildHeadHeavySession()), failure: overflow, signal: new AbortController().signal },
			() => {
				throw new Error('compaction blew up');
			}
		),
		/compaction blew up/
	);
});
