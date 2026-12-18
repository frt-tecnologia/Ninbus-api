/**
 * Artifact lock index — hawkBit call budget for an artifact listing.
 * The old path cost (locked artifacts × company deployments) DS fetches.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { hawkbitDistributionSets } from '@common/hawkbit/client';
import { getLockIndex, invalidateLockIndex, setLockIndexLoaderForTests } from './lock-index';

const local = [
	{ dsId: 1, canceledAt: null },
	{ dsId: 2, canceledAt: null },
	{ dsId: 3, canceledAt: new Date() },
	{ dsId: 4, canceledAt: null },
];

const hb = hawkbitDistributionSets as unknown as { listByIds: unknown; getStatistics: unknown };
const real = { listByIds: hb.listByIds, getStatistics: hb.getStatistics };
const MODULES: Record<number, number[]> = { 1: [10], 2: [10, 20], 3: [20], 4: [] };
let listCalls = 0;
let statsCalls = 0;

beforeEach(() => {
	setLockIndexLoaderForTests(async () => local);
	listCalls = 0;
	statsCalls = 0;
	invalidateLockIndex('co');
	hb.listByIds = async (ids: number[]) => {
		listCalls++;
		return ids.map((id) => ({
			id,
			name: `ds-${id}`,
			deleted: false,
			modules: (MODULES[id] ?? []).map((m) => ({ id: m })),
		}));
	};
	hb.getStatistics = async (id: number) => {
		statsCalls++;
		return { actions: id === 1 ? { total: 2, FINISHED: 2 } : { total: 3, RUNNING: 3 } };
	};
});
afterEach(() => {
	setLockIndexLoaderForTests();
	hb.listByIds = real.listByIds;
	hb.getStatistics = real.getStatistics;
});

describe('getLockIndex', () => {
	test('one batched DS fetch; stats only for holders that are not cancelled', async () => {
		const index = await getLockIndex('co');
		expect(listCalls).toBe(1);
		// DS 1 and 2 hold artifacts; DS 3 is cancelled (no stats); DS 4 holds nothing.
		expect(statsCalls).toBe(2);
		expect(index.lockStatusFor(10, true)).toEqual({
			lockedByDistributionSets: [
				{ id: 1, name: 'ds-1', status: 'completed' },
				{ id: 2, name: 'ds-2', status: 'active' },
			],
			deletable: false,
		});
		expect(index.lockStatusFor(20, true).lockedByDistributionSets).toEqual([
			{ id: 2, name: 'ds-2', status: 'active' },
			{ id: 3, name: 'ds-3', status: 'completed' },
		]);
		expect(index.lockStatusFor(99, false)).toEqual({
			lockedByDistributionSets: [],
			deletable: true,
		});
	});

	test('cached within the TTL, rebuilt after invalidation or with fresh', async () => {
		await getLockIndex('co');
		await getLockIndex('co');
		expect(listCalls).toBe(1);
		invalidateLockIndex('co');
		await getLockIndex('co');
		expect(listCalls).toBe(2);
		await getLockIndex('co', { fresh: true });
		expect(listCalls).toBe(3);
	});

	test('statistics failure counts as active (never auto-clean an unknown state)', async () => {
		hb.getStatistics = async () => {
			throw new Error('hawkBit down');
		};
		const index = await getLockIndex('co');
		expect(index.lockStatusFor(10, true).deletable).toBe(false);
	});
});
