/**
 * The harness session API, resolved for whichever dsh line the suite runs against.
 *
 * dsh 0.3.0 split the session layer: `Session`, `SessionStore` and `canonicalHeader`
 * moved from `@deepseek-ai/dsh-session` to `@deepseek-ai/dsh-session-store`, the old
 * module no longer exports them, and the static `Session.create` factory is gone in
 * favour of data-backed construction (`Session.fromData`). Tests should not care
 * which package owns what, only which line is under test, so this resolves once at
 * import time and offers one constructor for both shapes.
 *
 * `deriveEventMessage` stayed on `@deepseek-ai/dsh-session` in both lines.
 *
 * @module dsh-command-context-trim/test/session-api
 */
import * as sessionModule from '@deepseek-ai/dsh-session';

/** Packages that have owned the session classes, newest first. */
const OWNERS = Object.freeze(['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']);

/** Resolve the first owner that still exports the `Session` class. */
async function resolveOwner() {
	for (const specifier of OWNERS) {
		try {
			const module = await import(specifier);
			if (typeof module.Session === 'function') return module;
		} catch {
			// Not installed on this line: try the next owner.
		}
	}
	throw new Error(`no installed package exports the Session class (tried ${OWNERS.join(', ')})`);
}

const owner = await resolveOwner();

/** Session class of the harness under test. */
export const Session = owner.Session;

/** Store class of the harness under test. */
export const SessionStore = owner.SessionStore;

/** Canonical request-header form of the harness under test. */
export const canonicalHeader = owner.canonicalHeader;

/** Event-to-message derivation, which stayed on `@deepseek-ai/dsh-session`. */
export const deriveEventMessage = sessionModule.deriveEventMessage;

/** The data-backed construction path, loaded only when the factory is gone (0.3.0+). */
const dataBacked = await (async () => {
	if (typeof Session.create === 'function') return undefined;
	const data = await import('@deepseek-ai/dsh-session-data');
	if (typeof sessionModule.buildSessionHeader !== 'function') {
		throw new Error('this harness exposes neither Session.create nor buildSessionHeader');
	}
	return { ArraySessionData: data.ArraySessionData, buildSessionHeader: sessionModule.buildSessionHeader };
})();

/**
 * The two projection states a detached session is asked for.
 *
 * 0.3.0 reads `requestHeader`/`requestContext` from the `sessionData` service's
 * projection registry, and a detached array-backed data object has no service
 * behind it. These are the same two folds the registry performs, over the same
 * events, so a test session answers identically without a persistence provider.
 */
const detachedStates = Object.freeze({
	getState(data, key) {
		if (key === 'requestHeader') {
			let latest;
			for (const event of data.events) if (event.type === 'request/header') latest = owner.canonicalHeader(event.data.header);
			return latest === undefined ? undefined : { value: latest, meta: {} };
		}
		if (key === 'requestContext') {
			let latest;
			for (const event of data.events) if (event.type === 'request/context') latest = { ...event.data };
			return latest === undefined ? undefined : { value: latest, meta: {} };
		}
		return undefined;
	},
	getStates(data, keys) {
		return new Map(keys.map((key) => [key, detachedStates.getState(data, key)]));
	}
});

/**
 * Build a detached session the way this harness line expects.
 *
 * Older lines have the static factory; 0.3.0 builds a session over an array-backed
 * data object instead. Both produce a session that accepts appends and surface
 * replacements, which is all a plugin test needs.
 *
 * @param id - session id.
 * @param seed - optional initial events, as `Session.create` accepted.
 * @returns a detached session.
 */
export function createSession(id, seed) {
	if (dataBacked === undefined) return Session.create(id, seed);
	const { ArraySessionData, buildSessionHeader } = dataBacked;
	const log = { header: buildSessionHeader(id), inheritedEventCount: 0, events: [...(seed ?? [])] };
	const data = new ArraySessionData(log, detachedStates);
	return Session.fromData(data, { mode: 'create', projections: [] });
}
