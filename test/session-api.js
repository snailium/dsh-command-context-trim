/**
 * The harness session API, for the dsh 0.3.x line the suite tests.
 *
 * dsh 0.3.0 split the session layer: `Session`, `SessionStore` and `canonicalHeader`
 * live in `@deepseek-ai/dsh-session-store`, the log/header builders and
 * `deriveEventMessage` in `@deepseek-ai/dsh-session`, and the array-backed data
 * object in `@deepseek-ai/dsh-session-data`. `Session.create` is gone, so a
 * detached test session is built over that data object.
 *
 * @module dsh-command-context-trim/test/session-api
 */
import { buildSessionHeader, deriveEventMessage } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import { Session, SessionStore, canonicalHeader } from '@deepseek-ai/dsh-session-store';

export { Session, SessionStore, canonicalHeader, deriveEventMessage };

/**
 * The two projection states a detached session is asked for.
 *
 * `Session` reads `requestHeader`/`requestContext` from the `sessionData` service's
 * projection registry, and a detached array-backed data object has no service
 * behind it. These are the same two folds the registry performs, over the same
 * events, so a test session answers identically without a persistence provider.
 */
const detachedStates = Object.freeze({
	getState(data, key) {
		if (key === 'requestHeader') {
			let latest;
			for (const event of data.events) if (event.type === 'request/header') latest = canonicalHeader(event.data.header);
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
 * The positional replacement marker session format v4 accepts.
 * @param startSeq - inclusive first shadowed surface seq.
 * @param endSeq - inclusive last shadowed surface seq.
 * @returns the `surfaceOp` value.
 */
export function replacementOp(startSeq, endSeq) {
	return { op: 'replace', startSeq, endSeq };
}

/**
 * Build a detached session of the dsh 0.3.x line.
 * @param id - session id.
 * @param seed - optional initial events.
 * @returns a detached session that accepts appends and surface replacements.
 */
export function createSession(id, seed) {
	const log = { header: buildSessionHeader(id), inheritedEventCount: 0, events: [...(seed ?? [])] };
	const data = new ArraySessionData(log, detachedStates);
	return Session.fromData(data, { mode: 'create', projections: [] });
}
