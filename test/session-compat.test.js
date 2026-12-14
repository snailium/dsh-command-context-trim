import assert from 'node:assert/strict';
import test from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Session, createSession } from './session-api.js';
import { detectReplaceKeys, replaceKeys, replacementOp } from '../lib/session-compat.js';

const message = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });

/** The candidate the installed harness is expected to reject. */
const otherKeys = (keys) => (keys.start === 'startSeq' ? { start: 'start', end: 'end' } : { start: 'startSeq', end: 'endSeq' });

test('the detected marker shape is the one this harness accepts', () => {
	// The probe runs on the class of a live session, because that is the class the
	// plugin will actually be handed (0.3.0 moved the class and dropped its factory).
	const session = createSession('compat-accept');
	const keys = replaceKeys(session);
	assert.ok(keys.start === 'startSeq' || keys.start === 'start', `unexpected key ${keys.start}`);
	const op = replacementOp(keys, 1, 1);
	assert.equal(op.op, 'replace');
	assert.deepEqual(Object.keys(op).sort(), ['op', keys.start, keys.end].sort());
	assert.equal(Object.keys(op).length, 3);

	session.append('user/message', message('first'), { surfaceOp: 'append' });
	session.append('user/message', message('second'), { surfaceOp: 'append' });
	const replacement = session.append('user/message', message('marker'), { surfaceOp: op, sourceEventSeqs: [1] });
	assert.deepEqual([...session.surface.nodes], [0, replacement.seq]);
});

test('the other known marker shape is rejected by this harness', () => {
	const session = createSession('compat-reject');
	const keys = replaceKeys(session);
	session.append('user/message', message('first'), { surfaceOp: 'append' });
	session.append('user/message', message('second'), { surfaceOp: 'append' });
	assert.throws(
		() =>
			session.append('user/message', message('marker'), {
				surfaceOp: replacementOp(otherKeys(keys), 1, 1),
				sourceEventSeqs: [1]
			}),
		/invalid replace surfaceOp/
	);
});

test('detection is cached and stable', () => {
	const session = createSession('compat-cache');
	assert.equal(replaceKeys(session), replaceKeys(session));
	assert.deepEqual(detectReplaceKeys(session), replaceKeys(session));
});

test('a harness whose session class has no factory falls back to the modern shape', () => {
	// 0.3.0 removed the static factory that the probe needs, and every line that
	// removed it writes the modern keys. A bare object stands in for that class.
	const modernOnly = { constructor: class WithoutFactory {} };
	assert.deepEqual(detectReplaceKeys(modernOnly), { start: 'startSeq', end: 'endSeq' });
	assert.deepEqual(detectReplaceKeys(undefined), { start: 'startSeq', end: 'endSeq' });
});
