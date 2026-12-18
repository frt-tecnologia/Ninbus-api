/**
 * Regression: GET .../targets/:targetId/status-trail returned 503
 * "enrichActionStatus is not defined" on every call — trail.ts used
 * enrichActionStatus/getLatestProgress without importing them.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { hawkbitTargets } from '@common/hawkbit/client';
import { getTargetStatusTrail } from './trail';

const real = {
	get: hawkbitTargets.get,
	getAction: hawkbitTargets.getAction,
	getActions: hawkbitTargets.getActions,
	getActionStatus: hawkbitTargets.getActionStatus,
};

beforeEach(() => {
	hawkbitTargets.get = (async () => ({ controllerId: 'T1', name: 'Device 1' })) as any;
	hawkbitTargets.getActions = (async () => ({
		content: [{ id: 1110, type: 'update', active: true, status: 'retrieved' }],
		total: 1,
	})) as any;
	hawkbitTargets.getAction = (async () => ({
		id: 1110,
		type: 'update',
		active: true,
		status: 'retrieved',
	})) as any;
	// hawkBit returns status history newest-first.
	hawkbitTargets.getActionStatus = (async () => ({
		content: [
			{ id: 3, type: 'running', messages: ['processing artifact'], reportedAt: 3000 },
			{ id: 2, type: 'download', messages: ['downloading 50%'], reportedAt: 2000 },
			{ id: 1, type: 'retrieved', messages: [], reportedAt: 1000 },
		],
		total: 3,
	})) as any;
});

afterEach(() => {
	Object.assign(hawkbitTargets, real);
});

describe('getTargetStatusTrail', () => {
	test('enriches the history without throwing (regression: missing import)', async () => {
		const trail = await getTargetStatusTrail('T1');
		expect(trail).not.toBeNull();
		expect(trail!.trail.map((e) => e.id)).toEqual([1, 2, 3]); // oldest → newest
		expect(trail!.trail[1]!.phase).toBe('downloading');
	});

	test('computes current phase and latest download progress', async () => {
		const trail = await getTargetStatusTrail('T1', 1110);
		expect(trail!.actionId).toBe(1110);
		expect(trail!.phase).toBe('installing'); // "processing artifact"
		expect(trail!.progress).toBe(50);
		expect(trail!.currentMessage).toBe('processing artifact');
	});

	test('scopes the action to the deployment (DS) when no actionId is given', async () => {
		const queries: (string | undefined)[] = [];
		hawkbitTargets.getActions = (async (_id: string, opts: { q?: string }) => {
			queries.push(opts?.q);
			return opts?.q === 'distributionSet.id==42'
				? { content: [{ id: 900, type: 'update' }], total: 1 }
				: { content: [{ id: 1110, type: 'update' }], total: 1 };
		}) as any;
		let asked = 0;
		hawkbitTargets.getAction = (async (_id: string, actionId: number) => {
			asked = actionId;
			return { id: actionId, type: 'update', active: false, status: 'finished' };
		}) as any;
		const trail = await getTargetStatusTrail('T1', undefined, 42);
		expect(queries).toEqual(['distributionSet.id==42']);
		expect(asked).toBe(900);
		expect(trail!.actionId).toBe(900);
	});

	test('returns null when the target has no action in that deployment', async () => {
		hawkbitTargets.getActions = (async () => ({ content: [], total: 0 })) as any;
		expect(await getTargetStatusTrail('T1', undefined, 42)).toBeNull();
	});
});
