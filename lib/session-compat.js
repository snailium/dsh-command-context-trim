/**
 * Version tolerance for the harness's positional replacement marker.
 *
 * DeepSeek Harness renamed the surface-replacement keys in 0.1.5
 * (`{op:'replace', start, end}` → `{op:'replace', startSeq, endSeq}`), and the
 * session rejects any other shape at append time. Rather than parse a version
 * string, the accepted shape is probed against the harness actually running.
 *
 * The probe deliberately does not import a session class. dsh 0.3.0 moved
 * `Session` from `@deepseek-ai/dsh-session` to `@deepseek-ai/dsh-session-store`
 * and removed its static `create`, so any import-based probe breaks on one line
 * or the other. The live session handed to a trim knows its own class
 * (`session.constructor`), and that class still offers `create` on every line
 * that writes the legacy marker — which is exactly the set of lines that needs
 * the probe. Where `create` is gone (0.3.0+), the modern keys are the only shape
 * that line has ever written.
 *
 * @module dsh-command-context-trim/session-compat
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';

/** Candidate key sets, newest harness first. */
const CANDIDATES = Object.freeze([
	Object.freeze({ start: 'startSeq', end: 'endSeq' }),
	Object.freeze({ start: 'start', end: 'end' })
]);

/** The shape every line from 0.1.5 on writes, and the only one 0.3.0 knows. */
const MODERN = CANDIDATES[0];

/** Cached probe result for the installed harness. */
let cached;

/**
 * The replacement-marker keys this harness accepts.
 *
 * @param session - a live session of the harness being used; its class is what the
 *   probe runs on, so the answer is the running harness's rather than whichever
 *   copy of a session package happens to be resolvable.
 * @returns `{ start, end }` key names.
 */
export function replaceKeys(session) {
	cached ??= detectReplaceKeys(session);
	return cached;
}

/**
 * Probe every known marker shape against a detached session of the given class.
 *
 * Without a usable class — no session, or a line whose static `create` is gone —
 * the modern shape is the answer: it is what every harness from 0.1.5 on writes,
 * and the line that removed `create` (0.3.0) has no legacy shape at all.
 *
 * @param session - a live session whose constructor can build a detached probe.
 * @returns the first accepted key set.
 */
export function detectReplaceKeys(session) {
	const SessionClass = session?.constructor;
	if (typeof SessionClass?.create !== 'function') return MODERN;
	for (const candidate of CANDIDATES) {
		if (acceptsReplacement(SessionClass, candidate)) return candidate;
	}
	throw new Error(
		'context-trim: this harness build accepts neither the 0.1.5+ nor the legacy positional replacement marker; ' +
			'report it with the installed @deepseek-ai/dsh-session version'
	);
}

/**
 * Build the positional replacement marker in the harness's own key spelling.
 * @param keys - key set returned by {@link replaceKeys}.
 * @param startSeq - inclusive first shadowed surface seq.
 * @param endSeq - inclusive last shadowed surface seq.
 * @returns the marker to pass as `surfaceOp`.
 */
export function replacementOp(keys, startSeq, endSeq) {
	return { op: 'replace', [keys.start]: startSeq, [keys.end]: endSeq };
}

/** Whether one detached session accepts a replacement written with these keys. */
function acceptsReplacement(SessionClass, keys) {
	try {
		const session = SessionClass.create('context-trim-probe');
		session.append('user/message', probeMessage('probe first'), { surfaceOp: 'append' });
		session.append('user/message', probeMessage('probe second'), { surfaceOp: 'append' });
		session.append('user/message', probeMessage('probe marker'), {
			surfaceOp: replacementOp(keys, 1, 1),
			sourceEventSeqs: [1]
		});
		return true;
	} catch {
		return false;
	}
}

/** One frozen probe message; detached sessions never publish it. */
function probeMessage(text) {
	return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'context-trim-probe' } });
}
