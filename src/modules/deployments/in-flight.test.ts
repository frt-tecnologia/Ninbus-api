/**
 * In-flight guard — a new deployment must not force-close an action the
 * device is executing (incident: action #1110 force-closed mid CAN apply →
 * device `closed` rejected → next deployment stuck "queued" for minutes).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	hawkbitDistributionSets,
	hawkbitDistributionSetTypes,
	hawkbitSoftwareModules,
	hawkbitTargets,
} from '@common/hawkbit/client';
import { deploySoftwareModuleToTargets } from './deploy';
import { DeploymentTargetBusyError } from './errors';
import {
	DEFAULT_IN_FLIGHT_STALE_MS,
	findInFlightActions,
	inFlightStaleMs,
	isActionInFlight,
} from './in-flight';

const NOW = 1_797_557_956_000;
const STALE = DEFAULT_IN_FLIGHT_STALE_MS;
const update = (status: string, extra: Record<string, unknown> = {}) => ({
	active: true,
	type: 'update',
	status,
	lastModifiedAt: NOW - 20_000,
	...extra,
});

// ---------------------------------------------------------------------------
// isActionInFlight (pure)
// ---------------------------------------------------------------------------
describe('isActionInFlight', () => {
	test('retrieved + recent activity → in flight (the incident)', () => {
		const history = [
			{ type: 'running' as const, reportedAt: NOW - 5_000 },
			{ type: 'download' as const, reportedAt: NOW - 25_000 },
			{ type: 'retrieved' as const, reportedAt: NOW - 30_000 },
		];
		const v = isActionInFlight(update('retrieved'), history, NOW, STALE);
		expect(v.inFlight).toBe(true);
		expect(v.lastActivityAt).toBe(NOW - 5_000);
	});

	test('device REPORTED waiting for its controller → replaceable at once, with diagnostic', () => {
		const history = [
			{ type: 'retrieved' as const, reportedAt: NOW - 1_000, messages: ['Update Server: x'] },
			{
				type: 'running' as const,
				reportedAt: NOW - 2_000,
				messages: ['waiting for controller: not detected (attempt 2)'],
			},
			{ type: 'running' as const, reportedAt: NOW - 60_000, messages: ['processing artifact'] },
		];
		const v = isActionInFlight(update('retrieved'), history, NOW, STALE);
		expect(v.inFlight).toBe(false);
		expect(v.diagnostic).toMatchObject({
			code: 'waiting_controller',
			source: 'device',
			reason: 'not_detected',
		});
	});

	test('INFERRED controller wait (older firmware) keeps the staleness rule', () => {
		const history = [
			{ type: 'retrieved' as const, reportedAt: NOW - 1_000, messages: ['Update Server: x'] },
			{ type: 'running' as const, reportedAt: NOW - 2_000, messages: ['processing artifact'] },
		];
		const v = isActionInFlight(update('retrieved'), history, NOW, STALE);
		expect(v.inFlight).toBe(true);
		expect(v.diagnostic).toMatchObject({ code: 'waiting_controller', source: 'inferred' });
	});

	test('download retry loop stays in flight and explains why', () => {
		const history = [
			{ type: 'retrieved' as const, reportedAt: NOW - 1_000, messages: ['Update Server: x'] },
			{ type: 'download' as const, reportedAt: NOW - 90_000, messages: ['downloading artifact'] },
			{ type: 'retrieved' as const, reportedAt: NOW - 91_000, messages: ['Update Server: x'] },
			{ type: 'download' as const, reportedAt: NOW - 200_000, messages: ['downloading artifact'] },
		];
		const v = isActionInFlight(update('retrieved'), history, NOW, STALE);
		expect(v.inFlight).toBe(true);
		expect(v.diagnostic).toMatchObject({ code: 'download_retry', attempt: 3 });
	});

	test('running never retrieved by the device → replaceable', () => {
		const history = [{ type: 'running' as const, reportedAt: NOW - 1_000 }];
		expect(isActionInFlight(update('running'), history, NOW, STALE).inFlight).toBe(false);
	});

	test('running status but history proves device activity → in flight', () => {
		const history = [
			{ type: 'running' as const, reportedAt: NOW - 2_000 },
			{ type: 'retrieved' as const, reportedAt: NOW - 10_000 },
		];
		expect(isActionInFlight(update('running'), history, NOW, STALE).inFlight).toBe(true);
	});

	test('scheduled / wait_for_confirmation → replaceable', () => {
		expect(isActionInFlight(update('scheduled'), [], NOW, STALE).inFlight).toBe(false);
		expect(isActionInFlight(update('wait_for_confirmation'), [], NOW, STALE).inFlight).toBe(false);
	});

	test('stale activity (device went offline mid-apply) → replaceable', () => {
		const old = NOW - STALE - 1;
		const action = update('retrieved', { lastModifiedAt: old });
		const history = [{ type: 'retrieved' as const, reportedAt: old }];
		expect(isActionInFlight(action, history, NOW, STALE).inFlight).toBe(false);
	});

	test('no server-side timestamps at all → never block on a guess', () => {
		const action = update('retrieved', { lastModifiedAt: undefined });
		const v = isActionInFlight(action, [{ type: 'retrieved' }], NOW, STALE);
		expect(v).toEqual({ inFlight: false, lastActivityAt: null });
	});

	test('inactive, cancel-type or canceling actions are ignored', () => {
		expect(isActionInFlight(update('retrieved', { active: false }), [], NOW, STALE).inFlight).toBe(
			false,
		);
		expect(isActionInFlight(update('retrieved', { type: 'cancel' }), [], NOW, STALE).inFlight).toBe(
			false,
		);
		expect(isActionInFlight(update('canceling'), [], NOW, STALE).inFlight).toBe(false);
	});

	test('device-provided timestamp is ignored (Ninbus sends uptime-relative 1970 times)', () => {
		const action = update('retrieved', { lastModifiedAt: NOW - STALE - 1 });
		// `timestamp` near "now" must NOT make a stale action look alive.
		const history = [{ type: 'retrieved' as const, timestamp: NOW } as any];
		expect(isActionInFlight(action, history, NOW, STALE).inFlight).toBe(false);
	});
});

describe('inFlightStaleMs', () => {
	const original = process.env.DEPLOY_INFLIGHT_STALE_MS;
	afterEach(() => {
		if (original === undefined) delete process.env.DEPLOY_INFLIGHT_STALE_MS;
		else process.env.DEPLOY_INFLIGHT_STALE_MS = original;
	});

	test('defaults to 15 min and honours a valid override', () => {
		delete process.env.DEPLOY_INFLIGHT_STALE_MS;
		expect(inFlightStaleMs()).toBe(15 * 60 * 1000);
		process.env.DEPLOY_INFLIGHT_STALE_MS = '60000';
		expect(inFlightStaleMs()).toBe(60_000);
		process.env.DEPLOY_INFLIGHT_STALE_MS = 'abc';
		expect(inFlightStaleMs()).toBe(15 * 60 * 1000);
	});
});

// ---------------------------------------------------------------------------
// findInFlightActions + deploy guard (hawkBit client monkey-patched)
// ---------------------------------------------------------------------------
const real = {
	getActions: hawkbitTargets.getActions,
	getActionStatus: hawkbitTargets.getActionStatus,
	cancelAction: hawkbitTargets.cancelAction,
	listArtifacts: hawkbitSoftwareModules.listArtifacts,
	createDs: hawkbitDistributionSets.create,
	listDsTypes: hawkbitDistributionSetTypes.list,
};

/** targetId → active actions; actionId → status history. */
let actionsByTarget: Record<string, any[]>;
let historyByAction: Record<number, any[]>;
let failingTargets: Set<string>;
let pastGuard: number;
let forceClosed: number[];

beforeEach(() => {
	actionsByTarget = {};
	historyByAction = {};
	failingTargets = new Set();
	pastGuard = 0;
	forceClosed = [];
	hawkbitTargets.getActions = (async (targetId: string) => {
		if (failingTargets.has(targetId)) throw new Error('hawkBit 503');
		const content = actionsByTarget[targetId] ?? [];
		return { content, total: content.length };
	}) as any;
	hawkbitTargets.getActionStatus = (async (_t: string, actionId: number) => {
		const content = historyByAction[actionId] ?? [];
		return { content, total: content.length };
	}) as any;
	hawkbitTargets.cancelAction = (async (_t: string, actionId: number) => {
		forceClosed.push(actionId);
	}) as any;
	hawkbitSoftwareModules.listArtifacts = (async () => [{ id: 1 }]) as any;
	// First call past the guard (DS type lookup) — the stop sentinel.
	hawkbitDistributionSetTypes.list = (async () => {
		pastGuard++;
		throw new Error('STOP_AFTER_GUARD'); // nothing past the guard is under test
	}) as any;
	hawkbitDistributionSets.create = (async () => {
		throw new Error('DS create must never run in these tests');
	}) as any;
});

afterEach(() => {
	Object.assign(hawkbitTargets, {
		getActions: real.getActions,
		getActionStatus: real.getActionStatus,
		cancelAction: real.cancelAction,
	});
	hawkbitSoftwareModules.listArtifacts = real.listArtifacts;
	hawkbitDistributionSets.create = real.createDs;
	hawkbitDistributionSetTypes.list = real.listDsTypes;
});

function deviceExecuting(targetId: string, actionId: number) {
	actionsByTarget[targetId] = [{ id: actionId, ...update('retrieved') }];
	historyByAction[actionId] = [{ type: 'retrieved', reportedAt: NOW - 10_000 }];
}

describe('findInFlightActions', () => {
	test('reports only executing actions, across targets', async () => {
		deviceExecuting('A', 1110);
		actionsByTarget['B'] = [{ id: 2000, ...update('running') }];
		historyByAction[2000] = [{ type: 'running', reportedAt: NOW - 1_000 }];

		const found = await findInFlightActions(['A', 'B'], { now: NOW, staleMs: STALE });
		expect(found).toEqual([
			{ targetId: 'A', actionId: 1110, status: 'retrieved', lastActivityAt: NOW - 10_000 },
		]);
	});

	test('fails open when hawkBit cannot be queried for a target', async () => {
		deviceExecuting('A', 1110);
		failingTargets.add('B');
		const found = await findInFlightActions(['A', 'B'], { now: NOW, staleMs: STALE });
		expect(found.map((f) => f.targetId)).toEqual(['A']);
	});

	test('handles more targets than one concurrency batch', async () => {
		const ids = Array.from({ length: 12 }, (_, i) => `T${i}`);
		for (const [i, id] of ids.entries()) deviceExecuting(id, 100 + i);
		const found = await findInFlightActions(ids, { now: NOW, staleMs: STALE });
		expect(found).toHaveLength(12);
	});
});

describe('deploySoftwareModuleToTargets guard', () => {
	const sm = { id: 122, name: '12CANDM', version: '1' };
	const deploy = (opts?: { supersede?: boolean }) =>
		deploySoftwareModuleToTargets(
			'company-1',
			'user-1',
			sm,
			'configuration-nfx',
			'12CANDM',
			['1AC1500103414FFF'],
			undefined,
			opts,
		);

	beforeEach(() => {
		// Real clock is used by the guard: make the activity "just now".
		actionsByTarget['1AC1500103414FFF'] = [
			{ id: 1110, ...update('retrieved', { lastModifiedAt: Date.now() - 5_000 }) },
		];
		historyByAction[1110] = [{ type: 'retrieved', reportedAt: Date.now() - 5_000 }];
	});

	test('device executing → 409 error, nothing created, nothing force-closed', async () => {
		const error = await deploy().catch((e) => e);
		expect(error).toBeInstanceOf(DeploymentTargetBusyError);
		expect(error.code).toBe('TARGET_BUSY');
		expect(error.busyTargets).toEqual([
			{
				targetId: '1AC1500103414FFF',
				serialDisplay: '26.C.15.001.03414',
				actionId: 1110,
				status: 'retrieved',
			},
		]);
		expect(error.message).toContain('O dispositivo 26.C.15.001.03414 está');
		expect(pastGuard).toBe(0);
		expect(forceClosed).toEqual([]);
	});

	test('supersede=true → guard lets the deploy proceed', async () => {
		const error = await deploy({ supersede: true }).catch((e) => e);
		expect(error.message).toBe('STOP_AFTER_GUARD');
		expect(pastGuard).toBe(1);
	});

	test('409 carries the diagnostic of a target stuck re-downloading', async () => {
		historyByAction[1110] = [
			{ type: 'retrieved', reportedAt: Date.now() - 5_000, messages: ['Update Server: x'] },
			{ type: 'download', reportedAt: Date.now() - 60_000, messages: ['downloading artifact'] },
		];
		const error = await deploy().catch((e) => e);
		expect(error).toBeInstanceOf(DeploymentTargetBusyError);
		expect(error.busyTargets[0].diagnostic).toMatchObject({ code: 'download_retry', attempt: 2 });
		expect(error.message).toContain('Baixando novamente · tentativa 2');
	});

	test('target that REPORTED waiting for its controller → proceeds without supersede', async () => {
		historyByAction[1110] = [
			{ type: 'retrieved', reportedAt: Date.now() - 5_000, messages: ['Update Server: x'] },
			{
				type: 'running',
				reportedAt: Date.now() - 6_000,
				messages: ['waiting for controller: not detected (attempt 1)'],
			},
		];
		const error = await deploy().catch((e) => e);
		expect(error.message).toBe('STOP_AFTER_GUARD');
		expect(pastGuard).toBe(1);
	});

	test('action only queued (running, never retrieved) → proceeds without supersede', async () => {
		actionsByTarget['1AC1500103414FFF'] = [{ id: 1111, ...update('running') }];
		historyByAction[1111] = [{ type: 'running', reportedAt: Date.now() - 1_000 }];
		const error = await deploy().catch((e) => e);
		expect(error.message).toBe('STOP_AFTER_GUARD');
		expect(pastGuard).toBe(1);
	});
});
