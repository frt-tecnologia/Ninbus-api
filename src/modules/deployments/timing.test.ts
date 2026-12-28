import { afterEach, describe, expect, test } from 'bun:test';
import { hawkbitTargets } from '@common/hawkbit/client';
import type { HawkbitActionStatus } from '@common/hawkbit/types';
import { fetchActionTiming, timingFromStatuses } from './timing';

const realGetActionStatus = hawkbitTargets.getActionStatus;
afterEach(() => {
	hawkbitTargets.getActionStatus = realGetActionStatus;
});

const entry = (id: number, type: string, message = ''): HawkbitActionStatus =>
	({ id, type, messages: [message], reportedAt: id * 1000 }) as HawkbitActionStatus;
const assigned = entry(1, 'running', "Assignment initiated by user 'admin'");

describe('timingFromStatuses (newest → oldest)', () => {
	test('starts at the first device report, not at the assignment', () => {
		const entries = [entry(9, 'finished'), entry(5, 'download'), entry(4, 'retrieved'), assigned];
		expect(timingFromStatuses(entries)).toEqual({ startedAt: 4000, finishedAt: 9000 });
	});
	test('error closes; running has no end; assignment alone has nothing', () => {
		expect(timingFromStatuses([entry(7, 'error'), entry(4, 'retrieved')]).finishedAt).toBe(7000);
		expect(timingFromStatuses([entry(5, 'download'), assigned])).toEqual({ startedAt: 5000 });
		expect(timingFromStatuses([assigned])).toEqual({});
	});
});

describe('fetchActionTiming', () => {
	const history = [
		entry(200, 'finished'),
		...Array.from({ length: 198 }, (_, i) => entry(199 - i, 'download')),
		assigned,
	];
	test('reads the oldest page of a long history', async () => {
		hawkbitTargets.getActionStatus = (async (_t: string, _a: number, p?: any) => {
			const offset = p?.offset ?? 0;
			const content = history.slice(offset, offset + (p?.limit ?? 50));
			return { content, total: history.length, size: content.length };
		}) as any;
		expect(await fetchActionTiming('T1', 1)).toEqual({ startedAt: 2000, finishedAt: 200_000 });
	});
	test('hawkBit unreachable → empty, never throws', async () => {
		hawkbitTargets.getActionStatus = (async () => {
			throw new Error('down');
		}) as any;
		expect(await fetchActionTiming('T1', 1)).toEqual({});
	});
});
