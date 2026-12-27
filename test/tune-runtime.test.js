import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULTS } from '../lib/config.js';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findCompactionRow, mergeTunedConfig, reconcileShadowedPresets, registerAutoTune, registerPresetSync, tuneCompactionAtRuntime } from '../lib/tune-runtime.js';
import { resolveConfig } from '../lib/config.js';

const CATALOG = { lc: { '/models/q.gguf': { contextWindow: 131072, defaultMaxTokens: 16384 } } };

/** Context stub with a profile-plane compaction row, an editor that records writes, and an llm catalogue. */
function stubContext(request = {}) {
	const edits = [];
	const listeners = new Map();
	const rowConfig = request.rowConfig ?? { auto: true, retainRatio: 0.16 };
	const row = { options: { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: rowConfig }, fiber: { state: request.rowState ?? 2 } };
	const prunerRow = { options: { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: request.prunerConfig ?? { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } }, fiber: { state: 2 } };
	const ctx = {
		edits,
		listeners,
		get(name) {
			if (name === 'agentPresets') return request.presetRegistryMissing === true ? undefined : request.presetRegistry;
			if (name === 'compaction') return request.plane === 'preset' ? undefined : {};
			if (name === 'toolResultPruner') return request.prunerUnreachable === true ? undefined : {};
			if (name === 'configEditor') {
				if (request.editorMissing === true) return undefined;
				return {
					entries: () => [
						request.withoutRow === true ? undefined : row,
						request.withoutPrunerRow === true ? undefined : prunerRow,
						{ options: { id: 'llm-pi-ai', config: { providers: { lc: { models: [{ id: '/models/q.gguf' }] } } } } }
					].filter(Boolean),
					edit: async (entry, change) => {
						if (request.editFails === true) throw new Error('the document moved under the draft');
						const next = change(entry.options.config ?? {}, {});
						// The real editor applies the change to the entry, so a later comparison sees
						// the new state; without that the stub would "write" the same thing forever.
						entry.options.config = next;
						edits.push({ id: entry.options.id, next });
					}
				};
			}
			return undefined;
		},
		llm: {
			async listModels(provider) {
				return Object.keys(CATALOG[provider] ?? {});
			},
			async resolveModelInfo(provider, model) {
				const entry = CATALOG[provider]?.[model];
				if (entry === undefined) throw new Error('no such model');
				return { context: { contextWindow: entry.contextWindow }, defaultMaxTokens: entry.defaultMaxTokens };
			}
		},
		on(name, listener) {
			listeners.set(name, listener);
		},
		logger: { info() {}, warn() {} }
	};
	return ctx;
}

function stubSession() {
	const appended = [];
	return { appended, seq: 0, eventAt: () => undefined, append: (type, data) => appended.push({ type, data }) };
}
const session = stubSession();
const agent = { session };
const signal = new AbortController().signal;
const CONFIG = () => resolveConfig({ prunerThresholdChars: 0 });

test('the row is only tunable where compaction is on this plane', () => {
	assert.match(findCompactionRow(stubContext({ editorMissing: true })).error, /no configuration editor/u);
	assert.match(findCompactionRow(stubContext({ plane: 'preset' })).error, /agent-preset isolate realm.*tune the preset/su);
	assert.match(findCompactionRow(stubContext({ withoutRow: true })).error, /declares no compaction-basic row/u);
	assert.match(findCompactionRow(stubContext({ rowState: 0 })).error, /is not active in this profile/u);
	assert.equal(findCompactionRow(stubContext()).entry.options.id, 'compaction-basic');
});

test('mergeTunedConfig writes the tuning and keeps every other key', () => {
	const next = mergeTunedConfig(
		{ auto: true, retainRatio: 0.16, summarizationProvider: 'stale', summarizationModel: 'stale' },
		{ config: { thresholdRatio: 0.8, headroomTokens: 0, maxTokens: 8192, modelPolicies: [{ provider: 'lc', model: 'm', thresholdRatio: 0.8, headroomTokens: 9831 }] } }
	);
	assert.equal(next.auto, true);
	assert.equal(next.retainRatio, 0.16);
	assert.equal(next.thresholdRatio, 0.8);
	assert.equal(next.headroomTokens, 0);
	assert.equal(next.maxTokens, 8192);
	assert.equal(next.modelPolicies.length, 1);
	assert.equal('summarizationProvider' in next, false, 'a stale route is removed rather than left behind');
});

test('check reports the diff without writing; apply writes once', async () => {
	const ctx = stubContext();
	const checked = await tuneCompactionAtRuntime(ctx, CONFIG(), { agent, signal, check: true });
	assert.equal(checked.result.kind, 'success');
	assert.equal(ctx.edits.length, 0, 'check never writes');
	assert.match(checked.result.text, /check: nothing written/u);
	assert.match(checked.result.text, /lc\/\/models\/q\.gguf: triggers at 80\.0 %/u);
	assert.match(checked.result.text, /thresholdRatio: undefined → 0\.8/u);

	const applied = await tuneCompactionAtRuntime(ctx, CONFIG(), { agent, signal });
	assert.equal(applied.result.kind, 'success');
	assert.equal(ctx.edits.length, 1);
	assert.equal(ctx.edits[0].id, 'compaction-basic');
	assert.equal(ctx.edits[0].next.thresholdRatio, 0.8);
	assert.equal(ctx.edits[0].next.headroomTokens, 0);
	assert.match(applied.result.text, /Retuned compaction-basic \(headroomTokens, maxTokens, modelPolicies, thresholdRatio\)/u);
	assert.match(applied.result.text, /restarts on write/u);
});

test('an already-tuned row is left alone, and failures stay actionable', async () => {
	const ctx = stubContext({
		rowConfig: { auto: true, thresholdRatio: 0.8, headroomTokens: 0, maxTokens: 8192, modelPolicies: [{ provider: 'lc', model: '/models/q.gguf', thresholdRatio: 0.8, headroomTokens: 9831 }] }
	});
	const already = await tuneCompactionAtRuntime(ctx, CONFIG(), { agent, signal });
	assert.equal(ctx.edits.length, 0);
	assert.match(already.result.text, /Already tuned: nothing written/u);

	const failing = stubContext({ editFails: true });
	const refused = await tuneCompactionAtRuntime(failing, CONFIG(), { agent, signal });
	assert.equal(refused.result.kind, 'error');
	assert.match(refused.result.text, /Writing the compaction config failed: the document moved under the draft/u);

	const presetPlane = await tuneCompactionAtRuntime(stubContext({ plane: 'preset' }), CONFIG(), { agent, signal });
	assert.equal(presetPlane.result.kind, 'error');
	assert.match(presetPlane.result.text, /tune the preset instead/u);
});

test('auto tune writes immediately, without waiting for an idle moment', async () => {
	const off = stubContext();
	registerAutoTune(off, { autoTuneCompaction: false });
	assert.equal(off.listeners.has('agent/created'), false, 'switched off means no listener at all');

	const on = stubContext();
	const auto = registerAutoTune(on, { autoTuneCompaction: true, prunerThresholdChars: 0 });
	assert.deepEqual([...on.listeners.keys()].sort(), ['agent/created', 'agent/request', 'agent/status', 'session/event']);
	assert.equal(typeof auto.pending, 'function', 'the write is not awaited on the request path, so it exposes a handle');

	// A one-shot headless run may never be idle: the agent's creation must already tune.
	await on.listeners.get('agent/created')({ agent });
	assert.equal(on.edits.length, 1, 'tuned at agent creation, no idle needed');
	assert.equal(on.edits[0].next.thresholdRatio, 0.8);

	// A second trigger with an unchanged route writes nothing (no restart churn).
	await on.listeners.get('agent/status')({ agent, status: 'idle' });
	assert.equal(on.edits.length, 1);

	// A mid-session model switch is caught before the request that would use it, and the
	// waterfall still hands the decision on.
	let continued = false;
	on.edits.length = 0;
	CATALOG.lc['/models/q.gguf'] = { contextWindow: 200000, defaultMaxTokens: 8192 };
	try {
		on.listeners.get('agent/request')({ agent }, () => {
			continued = true;
			return 'downstream';
		});
		await auto.pending();
		assert.equal(continued, true, 'a listener must never veto the request waterfall');
		assert.equal(on.edits.length, 1, 'the switch is picked up');
		assert.notEqual(on.edits[0].next.modelPolicies[0].headroomTokens, 9012, 'the headroom follows the new window');
	} finally {
		CATALOG.lc['/models/q.gguf'] = { contextWindow: 131072, defaultMaxTokens: 16384 };
	}

	// A model switch is announced on the session, which is resolved to its agent rather than guessed.
	on.edits.length = 0;
	CATALOG.lc['/models/q.gguf'] = { contextWindow: 300000, defaultMaxTokens: 8192 };
	try {
		await on.listeners.get('session/event')(agent.session, { type: 'model/selection' });
		assert.equal(on.edits.length, 1, 'a model switch is picked up without waiting for a request');
		await on.listeners.get('session/event')(agent.session, { type: 'system/message' });
		assert.equal(on.edits.length, 1, 'a signal with no route meaning does nothing');
	} finally {
		CATALOG.lc['/models/q.gguf'] = { contextWindow: 131072, defaultMaxTokens: 16384 };
	}
});

test('the shipped patch documents the switch as off', () => {
	// The tuner's knobs are documented in the row's own patch file (as comments: a value written in a bundle patch is
	// an explicit override, so pinning the default there would undo a pre-split profile's own value). The point of the
	// assertion is that a fresh install does NOT switch the automatic tuning on by default.
	const tune = readFileSync(new URL('../cordis.tune.yml', import.meta.url), 'utf8');
	assert.match(tune, /#\s*autoTuneCompaction:\s+false/u, 'the default must be documented as off');
	assert.doesNotMatch(tune, /^\s*autoTuneCompaction:/mu, 'and must not be set to a value, only documented');
	assert.equal(DEFAULTS.autoTuneCompaction, false, 'the plugin default is off');
});

test('a retune is reported on stderr, and a no-op check is not', async () => {
	const written = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk, ...rest) => {
		written.push(String(chunk));
		return original(chunk, ...rest);
	};
	try {
		const ctx = stubContext();
		registerAutoTune(ctx, { autoTuneCompaction: true, prunerThresholdChars: 0 });
		const auto = registerAutoTune(stubContext(), { autoTuneCompaction: true, prunerThresholdChars: 0 });

		const fresh = stubContext();
		const handle = registerAutoTune(fresh, { autoTuneCompaction: true, prunerThresholdChars: 0 });
		await handle.pending();
		// First flush happens through agent/created in the other stubs; here check the no-op path.
		await fresh.listeners.get('agent/created')({ agent });
		assert.equal(fresh.edits.length, 1, 'the first trigger writes');
		assert.equal(written.some((line) => line.includes('Retuned compaction-basic')), true, `expected a stderr line, got ${JSON.stringify(written)}`);

		written.length = 0;
		await fresh.listeners.get('agent/created')({ agent });
		assert.equal(fresh.edits.length, 1, 'nothing changed');
		assert.equal(written.length, 0, 'an unchanged per-request check must stay silent');
		void ctx;
		void auto;
	} finally {
		process.stderr.write = original;
	}
});

test('an applied retune is recorded as a non-surface session event', async () => {
	const ctx = stubContext();
	const own = stubSession();
	const ownAgent = { session: own };
	const applied = await tuneCompactionAtRuntime(ctx, CONFIG(), { agent: ownAgent, signal, trigger: 'command' });
	assert.equal(applied.result.kind, 'success');
	assert.equal(own.appended.length, 1, 'exactly one record per applied retune');
	const [record] = own.appended;
	assert.equal(record.type, 'context-trim/tuned');
	assert.equal(record.data.mode, 'runtime');
	assert.equal(record.data.trigger, 'command');
	assert.equal(record.data.thresholdRatio, 0.8);
	assert.equal(record.data.headroomTokens, 0);
	assert.deepEqual(record.data.changedKeys, ['headroomTokens', 'maxTokens', 'modelPolicies', 'thresholdRatio']);
	assert.equal(record.data.routes[0].provider, 'lc');
	assert.equal(record.data.routes[0].contextWindow, 131072);
	assert.equal(record.data.policies[0].headroomTokens, 9831, 'the per-route policy is legible for analysis');
	// It is not a surface event: nothing may join the request.
	assert.equal('surfaceOp' in record.data, false);

	// A no-op check records nothing, and a session that refuses the append cannot break the tuning.
	const quiet = stubSession();
	quiet.append = () => {
		throw new Error('session refused the record');
	};
	const noop = await tuneCompactionAtRuntime(stubContext({ rowConfig: { thresholdRatio: 0.8, headroomTokens: 0, maxTokens: 8192, modelPolicies: [{ provider: 'lc', model: '/models/q.gguf', thresholdRatio: 0.8, headroomTokens: 9831 }] } }), CONFIG(), { agent: { session: quiet }, signal });
	assert.equal(noop.result.kind, 'success', 'a refused record must not fail the tuning');
	assert.equal(quiet.appended.length, 0, 'the refused record never landed');

	const untouched = stubSession();
	const again = await tuneCompactionAtRuntime(stubContext({ rowConfig: { thresholdRatio: 0.8, headroomTokens: 0, maxTokens: 8192, modelPolicies: [{ provider: 'lc', model: '/models/q.gguf', thresholdRatio: 0.8, headroomTokens: 9831 }] } }), CONFIG(), { agent: { session: untouched }, signal });
	assert.equal(again.result.kind, 'success');
	assert.equal(untouched.appended.length, 0, 'an unchanged row writes no record');
});

test('a repeated identical failure is reported once, not once per request', async () => {
	const written = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk, ...rest) => {
		written.push(String(chunk));
		return original(chunk, ...rest);
	};
	try {
		// A web-like context: the guard refuses every time, and agent/request triggers every time.
		const ctx = /* No preset registry: this case is about the refusal path, so the auto-sync cannot take over. */
		stubContext({ plane: 'preset', presetRegistryMissing: true });
		const auto = registerAutoTune(ctx, { autoTuneCompaction: true, prunerThresholdChars: 0 });
		const next = () => 'downstream';
		for (let i = 0; i < 4; i += 1) ctx.listeners.get('agent/request')({ agent }, next);
		await auto.pending();
		const lines = written.filter((line) => line.includes('agent-preset isolate realm'));
		assert.equal(lines.length, 1, `expected one report, got ${lines.length}`);

		// A later success clears the memory, so a subsequent failure would be reported again.
		const healthy = stubContext();
		registerAutoTune(healthy, { autoTuneCompaction: true, prunerThresholdChars: 0 });
		await healthy.listeners.get('agent/created')({ agent });
		assert.equal(healthy.edits.length, 1, 'a healthy context still tunes (and writes)');
	} finally {
		process.stderr.write = original;
	}
});

test('an inventory that is not ready yet is a deferral, not a reported failure', async () => {
	// Reproduced from a real headless boot: the earliest trigger can fire before the route inventory
	// exists, and reporting it put a misleading line in front of a successful retune in the same boot.
	const bareListeners = new Map();
	const bare = {
		on: (name, listener) => bareListeners.set(name, listener),
		get: (name) => (name === 'compaction' ? {} : name === 'configEditor' ? {
			entries: () => [{ options: { id: 'compaction-basic', config: {} }, fiber: { state: 2 } }],
			edit: async () => {
				throw new Error('must not be called');
			}
		} : undefined),
		logger: { info() {}, warn() {}, debug() {} }
	};
	const deferred = await tuneCompactionAtRuntime(bare, CONFIG(), { agent, signal });
	assert.equal(deferred.result.kind, 'deferred', deferred.result.text);
	assert.match(deferred.result.text, /no routable provider\/model pairs are visible yet/);
	assert.match(deferred.result.text, /next trigger will retry/);
	assert.match(deferred.result.text, /\/context-tune tune check reports it on demand/);

	// The automatic path must stay silent about it: no stderr, no failure memory.
	const written = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk, ...rest) => {
		written.push(String(chunk));
		return original(chunk, ...rest);
	};
	try {
		const auto = registerAutoTune(bare, { autoTuneCompaction: true, prunerThresholdChars: 0 });
		void auto;
		await bareListeners.get('agent/created')({ agent });
		assert.equal(written.length, 0, `expected silence, got ${JSON.stringify(written)}`);
	} finally {
		process.stderr.write = original;
	}
});

test('prunerThresholdChars writes the pruner row alongside the compaction row', async () => {
	const ctx = stubContext();
	const applied = await tuneCompactionAtRuntime(ctx, resolveConfig({ prunerThresholdChars: 32768 }), { agent, signal });
	assert.equal(applied.result.kind, 'success', applied.result.text);
	// Both rows on the profile plane are retuned; the pruner is planned first only because its outcome
	// decides whether anything needs writing at all.
	assert.deepEqual([...ctx.edits.map((edit) => edit.id)].sort(), ['compaction-basic', 'tool-result-pruner']);
	const prunerEdit = ctx.edits.find((edit) => edit.id === 'tool-result-pruner');
	assert.equal(prunerEdit.next.thresholdChars, 32768);
	assert.equal(prunerEdit.next.headChars, 4096, 'the other pruner keys are preserved');
	assert.match(applied.result.text, /tool-result-pruner \(thresholdChars 8192 -> 32768\)/);
	assert.match(applied.result.text, /Retuned compaction-basic .*; tool-result-pruner/);

	// The session record carries both, so an analysis pass can see them together.
	assert.deepEqual(session.appended.at(-1)?.data.pruner, { thresholdChars: 32768 });
	assert.equal(session.appended.at(-1)?.type, 'context-trim/tuned');
});

test('the pruner is derived by default, 0 opts out, and unreachable is a note rather than a failure', async () => {
	// The default is `auto`: the tuner derives the pruner value from the routed window. The stub route is
	// 131072/16384, so the formula gives max(8192, min(32768, 2*(131072-16384))) = 32768.
	const derived = stubContext();
	const derivedRun = await tuneCompactionAtRuntime(derived, resolveConfig({}), { agent, signal });
	const derivedEdit = derived.edits.find((edit) => edit.id === 'tool-result-pruner');
	assert.ok(derivedEdit, 'auto writes the pruner row');
	assert.equal(derivedEdit.next.thresholdChars, 32768);
	assert.match(derivedRun.result.text, /Pruner: thresholdChars 8192 -> 32768 \(auto:/u);
	assert.deepEqual(session.appended.at(-1)?.data.pruner, { thresholdChars: 32768 });

	// `0` is the explicit opt-out.
	const untouched = stubContext();
	await tuneCompactionAtRuntime(untouched, resolveConfig({ prunerThresholdChars: 0 }), { agent, signal });
	assert.equal(untouched.edits.length, 1, 'an explicit 0 leaves the pruner alone');
	assert.doesNotMatch(untouched.edits[0].id, /pruner/);

	// A web profile keeps the pruner inside each session's preset: the grid is absent.
	const web = stubContext({ prunerUnreachable: true });
	const result = await tuneCompactionAtRuntime(web, resolveConfig({ prunerThresholdChars: 32768 }), { agent, signal });
	assert.equal(result.result.kind, 'success', 'the compaction half still succeeded');
	assert.deepEqual(web.edits.map((edit) => edit.id), ['compaction-basic']);
	assert.match(result.result.text, /Pruner: not reachable from this plane .*preset.*left alone/s);

	// A profile that declares no pruner row is also a note.
	const bare = stubContext({ withoutPrunerRow: true });
	const bareResult = await tuneCompactionAtRuntime(bare, resolveConfig({ prunerThresholdChars: 32768 }), { agent, signal });
	assert.deepEqual(bare.edits.map((edit) => edit.id), ['compaction-basic']);
	assert.match(bareResult.result.text, /declares no tool-result-pruner row/);

	// Already at the wanted value: nothing to do, and check mode never writes.
	const same = stubContext({ prunerConfig: { thresholdChars: 32768 } });
	await tuneCompactionAtRuntime(same, resolveConfig({ prunerThresholdChars: 32768 }), { agent, signal });
	assert.equal(same.edits.some((edit) => edit.id === 'tool-result-pruner'), false);
	const checked = stubContext();
	const checkRun = await tuneCompactionAtRuntime(checked, resolveConfig({ prunerThresholdChars: 32768 }), { agent, signal, check: true });
	assert.equal(checked.edits.length, 0, 'check never writes');
	assert.match(checkRun.result.text, /Pruner: thresholdChars 8192 -> 32768 would change \(check: nothing written\)/);
});

test('registerPresetSync registers one listener and never throws', async () => {
	// The behavioural half of this lives in an isolated web instance (it needs a real preset registry). Here we pin
	// the contract the plugin entry relies on: one listener, a disposer, and no escaping error on the first agent.
	const listeners = new Map();
	const ctx = stubContext({ plane: 'preset' });
	ctx.on = (event, handler) => {
		listeners.set(event, handler);
		return () => listeners.delete(event);
	};
	const dispose = registerPresetSync(ctx, CONFIG());
	assert.equal(typeof dispose, 'function');
	assert.deepEqual([...listeners.keys()], ['agent/created']);
	await listeners.get('agent/created')({ agent });
	await new Promise((resolve) => setTimeout(resolve, 20));
	dispose();
	assert.equal(listeners.size, 0, 'the disposer unhooks the listener');
});

test('the sync reports its outcome, and never swallows a failure', async () => {
	// Both halves matter: the line is how a user learns the definition was kept current, and a swallowed failure is
	// how a "why is my new model still untuned?" question becomes unanswerable.
	const captured = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		captured.push(String(chunk));
		return true;
	};
	try {
		const listeners = new Map();
		const ctx = stubContext({ plane: 'preset' });
		ctx.on = (event, handler) => {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		};
		// A registry that throws when read: the sync must say so rather than look like a no-op.
		ctx.get = ((base) => (name) =>
			name === 'agentPresets'
				? {
						composedPreset: () => 'standard',
						remoteExportList: async () => ({ presets: [{ id: 'standard', name: 'Standard', order: 1 }] }),
						readDocument: async () => {
							throw new Error('registry refused the read');
						}
					}
				: base(name))(ctx.get);
		const dispose = registerPresetSync(ctx, CONFIG());
		await listeners.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 80));
		dispose();
		const text = captured.join('');
		assert.match(text, /auto preset sync(?: failed)?:/u, `expected a sync line, got ${JSON.stringify(text)}`);
		assert.match(text, /registry refused the read/u, 'the failure reason must survive into the log');

		// And a *skip* is not silent either: without a registry the reason must still reach the log once.
		captured.length = 0;
		const bare = stubContext({ plane: 'preset', presetRegistryMissing: true });
		const bareListeners = new Map();
		bare.on = (event, handler) => {
			bareListeners.set(event, handler);
			return () => bareListeners.delete(event);
		};
		registerPresetSync(bare, CONFIG());
		await bareListeners.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.match(captured.join(''), /auto preset sync: skipped \(this profile composes no preset registry\)/u);
	} finally {
		process.stderr.write = original;
	}
});

test('a throw from the preset registry is reported, not swallowed', async () => {
	// The composer lookup happens before any read; if it throws and that call sits outside the guarded region, the
	// whole handler rejects and the user sees nothing at all — which is how a silent no-op looks.
	const captured = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		captured.push(String(chunk));
		return true;
	};
	const unhandled = [];
	const onUnhandled = (reason) => unhandled.push(String(reason));
	process.on('unhandledRejection', onUnhandled);
	try {
		const listeners = new Map();
		const ctx = stubContext({ plane: 'preset' });
		ctx.on = (event, handler) => {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		};
		ctx.get = ((base) => (name) =>
			name === 'agentPresets'
				? {
						composedPreset: () => {
							throw new Error('composedPreset exploded');
						},
						remoteExportList: async () => ({ presets: [{ id: 'standard', name: 'Standard', order: 1 }] }),
						readDocument: async () => ({ agentPreset: 'standard', name: 'Standard', content: WITH_COMPACTION })
					}
				: base(name))(ctx.get);
		const dispose = registerPresetSync(ctx, CONFIG());
		await listeners.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 80));
		dispose();
		const text = captured.join('');
		assert.match(text, /auto preset sync(?: failed)?:/u, `expected a sync line, got ${JSON.stringify(text)}`);
		assert.match(text, /composedPreset exploded/u, 'the thrown reason must survive into the log');
		assert.deepEqual(unhandled, [], 'the handler must not reject in the background');
	} finally {
		process.stderr.write = original;
		process.off('unhandledRejection', onUnhandled);
	}
});

test('preset sync is isolated per context instance', async () => {
	const captured = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		captured.push(String(chunk));
		return true;
	};
	try {
		const makeCtx = () => {
			const listeners = new Map();
			const ctx = stubContext({ plane: 'preset' });
			ctx.on = (event, handler) => {
				listeners.set(event, handler);
				return () => listeners.delete(event);
			};
			ctx.get = ((base) => (name) =>
				name === 'agentPresets'
					? {
							composedPreset: () => 'standard',
							remoteExportList: async () => ({ presets: [{ id: 'standard', name: 'Standard', order: 1 }] }),
							readDocument: async () => {
								throw new Error('sync probe');
							}
						}
					: base(name))(ctx.get);
			return { ctx, listeners };
		};

		// First context: first trigger attempts sync and fails with "sync probe".
		const { ctx: ctx1, listeners: listeners1 } = makeCtx();
		const dispose1 = registerPresetSync(ctx1, CONFIG());
		await listeners1.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 60));
		dispose1();
		assert.equal(captured.filter((s) => s.includes('sync probe')).length, 1);

		// First context: second trigger should be skipped because preset "standard" is already recorded on ctx1.
		captured.length = 0;
		const dispose1b = registerPresetSync(ctx1, CONFIG());
		await listeners1.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 60));
		dispose1b();
		assert.equal(captured.filter((s) => s.includes('sync probe')).length, 0, 'second trigger on same ctx was skipped');

		// Second context: must NOT inherit ctx1 synced state, so it attempts sync and fires "sync probe" again.
		captured.length = 0;
		const { ctx: ctx2, listeners: listeners2 } = makeCtx();
		const dispose2 = registerPresetSync(ctx2, CONFIG());
		await listeners2.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 60));
		dispose2();
		assert.equal(captured.filter((s) => s.includes('sync probe')).length, 1, 'distinct ctx attempts sync independently');
	} finally {
		process.stderr.write = original;
	}
});

/** Create a fake dsh installation + profile patch directory for shipped-preset reconciliation tests. */
async function createShippedFixture(prefix, shippedYaml) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const installAnchor = join(root, 'install', 'package.json');
	const presetDir = join(root, 'install', 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets');
	await mkdir(presetDir, { recursive: true });
	await writeFile(installAnchor, JSON.stringify({ name: 'fake-dsh', version: '0.4.0-rc.1' }), 'utf8');
	await writeFile(join(presetDir, 'standard.patch.yml'), shippedYaml, 'utf8');
	const patchPath = join(root, 'cordis.patch.yml');
	return { root, installAnchor, presetDir, patchPath };
}

const SHIPPED_STANDARD_YAML = `- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
          - id: progress-updates
            name: '@deepseek-ai/dsh-progress-updates'
          - id: compaction
            name: cordis:group
            group: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
`;

const STALE_SHADOW_BLOCK = `# >>> dsh-command-context-trim: preset-standard (generated; delete this block to drop the preset) >>>
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    name: Standard
    description: stale
    order: 2.5
    plugins:
      - id: workflow-ptc
        name: '@deepseek-ai/dsh-workflow-ptc'
      - id: compaction-basic
        name: '@deepseek-ai/dsh-compaction-basic'
# <<< dsh-command-context-trim: preset-standard <<<
`;

function presetCtx({ installAnchor, patchPath, presets, noRoutes = false, liveDoc }) {
	const listeners = new Map();
	const ctx = stubContext({ plane: 'preset' });
	const baseGet = ctx.get;
	ctx.on = (event, handler) => {
		listeners.set(event, handler);
		return () => listeners.delete(event);
	};
	ctx.get = (name) => {
		if (name === 'profileContext') return { installAnchor, patchPath, name: 'web' };
		if (name === 'agentPresets') {
			return {
				composedPreset: () => 'standard',
				remoteExportList: async () => ({ presets }),
				readDocument: async (id) => ({
					agentPreset: id,
					name: 'Standard',
					content: liveDoc ?? '- id: workflow-ptc\n  name: \'@deepseek-ai/dsh-workflow-ptc\'\n'
				})
			};
		}
		if (name === 'configEditor' && noRoutes) {
			return { entries: () => [] };
		}
		return baseGet(name);
	};
	return { ctx, listeners };
}

test('registerPresetSync unwraps volatile config handles', async () => {
	const fixture = await createShippedFixture('trim-sync-volatile-', SHIPPED_STANDARD_YAML);
	try {
		await writeFile(fixture.patchPath, STALE_SHADOW_BLOCK, 'utf8');
		const { ctx, listeners } = presetCtx({
			installAnchor: fixture.installAnchor,
			patchPath: fixture.patchPath,
			presets: [{ id: 'standard', name: 'Standard', order: 2.5, isDefault: true }]
		});
		const volatileRaw = {
			role: 'tuning',
			compactionTargetRatio: { get: () => 0.8 },
			reasoningBudget: { get: () => 0 },
			prunerThresholdChars: { get: () => 'auto' },
			autoTuneCompaction: { get: () => true }
		};
		const dispose = registerPresetSync(ctx, volatileRaw);
		await listeners.get('agent/created')({ agent });
		await new Promise((resolve) => setTimeout(resolve, 100));
		dispose();
		const written = await readFile(fixture.patchPath, 'utf8');
		assert.match(written, /thresholdRatio: 0\.8/u);
		assert.match(written, /progress-updates/u);
		assert.doesNotMatch(written, /workflow-ptc/u);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('reconcileShadowedPresets rebuilds broken shadowed preset from shipped template even when refreshHealthy is false', async () => {
	const fixture = await createShippedFixture('trim-reconcile-broken-', SHIPPED_STANDARD_YAML);
	try {
		await writeFile(fixture.patchPath, STALE_SHADOW_BLOCK, 'utf8');
		const { ctx } = presetCtx({
			installAnchor: fixture.installAnchor,
			patchPath: fixture.patchPath,
			presets: [{ id: 'standard', name: 'Standard', order: 2.5, broken: 'workflow-ptc: never started', isDefault: true }]
		});
		const outcomes = await reconcileShadowedPresets(ctx, CONFIG(), { refreshHealthy: false });
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].presetId, 'standard');
		assert.equal(outcomes[0].status, 'rebuilt');
		const written = await readFile(fixture.patchPath, 'utf8');
		assert.doesNotMatch(written, /workflow-ptc/u);
		assert.match(written, /progress-updates/u);
		assert.match(written, /^    order: 1$/mu);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('reconcileShadowedPresets drops a broken inplace override when routes are unavailable, preserving user YAML', async () => {
	const fixture = await createShippedFixture('trim-reconcile-drop-', SHIPPED_STANDARD_YAML);
	try {
		const userContent = `- id: custom-user-row\n  name: my-plugin\n# >>> other-tool: preset-custom >>>\n- id: preset-custom\n  config: {}\n# <<< other-tool: preset-custom <<<\n`;
		await writeFile(fixture.patchPath, `${userContent}\n${STALE_SHADOW_BLOCK}`, 'utf8');
		const { ctx } = presetCtx({
			installAnchor: fixture.installAnchor,
			patchPath: fixture.patchPath,
			presets: [{ id: 'standard', name: 'Standard', order: 2.5, broken: 'workflow-ptc: never started', isDefault: true }],
			noRoutes: true
		});
		const outcomes = await reconcileShadowedPresets(ctx, CONFIG(), { refreshHealthy: false });
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].status, 'removed-broken');
		const written = await readFile(fixture.patchPath, 'utf8');
		assert.doesNotMatch(written, /dsh-command-context-trim: preset-standard/u);
		assert.doesNotMatch(written, /workflow-ptc/u);
		assert.match(written, /custom-user-row/u);
		assert.match(written, /other-tool: preset-custom/u);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('reconcileShadowedPresets refreshes healthy shadowed preset when refreshHealthy is true and skips unchanged reruns', async () => {
	const fixture = await createShippedFixture('trim-reconcile-healthy-', SHIPPED_STANDARD_YAML);
	try {
		await writeFile(fixture.patchPath, STALE_SHADOW_BLOCK, 'utf8');
		const { ctx } = presetCtx({
			installAnchor: fixture.installAnchor,
			patchPath: fixture.patchPath,
			presets: [{ id: 'standard', name: 'Standard', order: 2.5, isDefault: true }]
		});
		const first = await reconcileShadowedPresets(ctx, CONFIG(), { refreshHealthy: true });
		assert.equal(first.length, 1);
		assert.equal(first[0].status, 'rebuilt');
		const afterFirst = await readFile(fixture.patchPath, 'utf8');
		assert.match(afterFirst, /progress-updates/u);
		assert.doesNotMatch(afterFirst, /workflow-ptc/u);

		const second = await reconcileShadowedPresets(ctx, CONFIG(), { refreshHealthy: true });
		assert.equal(second.length, 1);
		assert.equal(second[0].status, 'unchanged');
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('reconcileShadowedPresets leaves marker blocks outside our namespace untouched', async () => {
	const fixture = await createShippedFixture('trim-reconcile-foreign-', SHIPPED_STANDARD_YAML);
	try {
		const foreign = `# >>> someone-else: preset-standard >>>\n- id: preset-standard\n  config: {}\n# <<< someone-else: preset-standard <<<\n`;
		await writeFile(fixture.patchPath, foreign, 'utf8');
		const { ctx } = presetCtx({
			installAnchor: fixture.installAnchor,
			patchPath: fixture.patchPath,
			presets: [{ id: 'standard', name: 'Standard', order: 1, broken: 'broken foreign preset', isDefault: true }]
		});
		const outcomes = await reconcileShadowedPresets(ctx, CONFIG(), { refreshHealthy: true });
		assert.deepEqual(outcomes, []);
		assert.equal(await readFile(fixture.patchPath, 'utf8'), foreign);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

