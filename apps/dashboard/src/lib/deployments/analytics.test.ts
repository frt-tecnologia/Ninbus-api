import { describe, expect, test } from 'bun:test';
import { creationBuckets, dayKey, summarize } from './analytics';

const TZ = 'America/Sao_Paulo';
// 2026-12-10 12:00 in São Paulo (UTC−3)
const D10 = Date.UTC(2026, 11, 10, 15, 0, 0);
const DAY = 86_400_000;

describe('summarize', () => {
	test('sums reach and outcomes, counts active deployments', () => {
		const s = summarize([
			{ status: 'completed', statistics: { totalTargets: 4, finished: 4, failed: 0 } },
			{ status: 'in_progress', statistics: { totalTargets: 6, finished: 2, failed: 1 } },
			{ status: 'pending', statistics: null },
		]);
		expect(s).toEqual({ count: 3, targets: 10, done: 6, failed: 1, active: 2, successRate: 60 });
	});

	test('no targets → 0% instead of NaN', () => {
		expect(summarize([]).successRate).toBe(0);
	});
});

describe('creationBuckets', () => {
	test('one bucket per calendar day in the platform time zone', () => {
		// 02:00 UTC on the 11th is still the 10th in São Paulo
		const lateNight = Date.UTC(2026, 11, 11, 2, 0, 0);
		const buckets = creationBuckets(
			[{ createdAt: D10 }, { createdAt: lateNight }, { createdAt: D10 + DAY }],
			D10 - DAY,
			D10 + DAY,
			TZ,
		);
		expect(buckets.map((b) => [b.key, b.value])).toEqual([
			['2026-12-09', 0],
			['2026-12-10', 2],
			['2026-12-11', 1],
		]);
		expect(buckets[1]?.axisLabel).toBe('10/12');
	});

	test('ignores rows outside the window and without a date', () => {
		const buckets = creationBuckets(
			[{ createdAt: D10 - 5 * DAY }, { createdAt: null }, { createdAt: D10 }],
			D10,
			D10,
			TZ,
		);
		expect(buckets.reduce((n, b) => n + b.value, 0)).toBe(1);
	});

	test('long spans switch to weekly buckets', () => {
		const buckets = creationBuckets([{ createdAt: D10 }], D10 - 90 * DAY, D10, TZ);
		expect(buckets.length).toBeLessThanOrEqual(14);
		expect(buckets.reduce((n, b) => n + b.value, 0)).toBe(1);
	});

	test('dayKey uses the given zone', () => {
		expect(dayKey(Date.UTC(2026, 11, 11, 2, 0, 0), TZ)).toBe('2026-12-10');
	});
});
