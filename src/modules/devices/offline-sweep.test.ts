/**
 * Offline detection — deadline sweep + OTA hold.
 *
 * Pure: window/query/confirmation, hold registry, hold-aware extraction,
 * hold candidates. IO: one sweep tick against the test DB with hawkBit mocked
 * (list for the FIQL window, actions/history for the in-flight check).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { env } from '@common/config/env';
import { db } from '@common/db';
import { devices } from '@common/db/schema';
import { hawkbitTargets } from '@common/hawkbit/client';
import { getEffectivePollingSec, getOverdueGraceSec } from '@common/hawkbit/system-config';
import { DEFAULT_IN_FLIGHT_STALE_MS } from '@modules/deployments/in-flight';
import { eq, inArray } from 'drizzle-orm';
import { type FleetRow, otaHoldCandidates } from './connection-pass-core';
import { __resetOfflineSweep, runOfflineSweepTick } from './offline-sweep';
import { confirmedOverdue, overdueQuery, overdueWindow } from './offline-sweep-core';
import { __clearOfflineHolds, extractTargetData, holdOffline, isOfflineHeld } from './sync-core';

const NOW = 1_797_600_000_000;

// ---------------------------------------------------------------------------
// Pure
// ---------------------------------------------------------------------------
describe('overdueWindow', () => {
	test('first tick looks back one deadline span ending at now − polling − grace', () => {
		const w = overdueWindow(NOW, 60, 60, null);
		expect(w).toEqual({ from: NOW - 240_000, to: NOW - 120_000 });
	});

	test('next tick starts at the previous cutoff (no gap, no overlap)', () => {
		const first = overdueWindow(NOW, 60, 60, null)!;
		const next = overdueWindow(NOW + 10_000, 60, 60, first.to);
		expect(next).toEqual({ from: first.to, to: first.to + 10_000 });
	});

	test('empty window (clock did not advance) → null', () => {
		expect(overdueWindow(NOW, 60, 60, NOW - 120_000)).toBeNull();
	});

	test('FIQL is a half-open range on lastcontrollerrequestat', () => {
		expect(overdueQuery({ from: 10, to: 20 })).toBe(
			'lastcontrollerrequestat=ge=10;lastcontrollerrequestat=lt=20',
		);
	});

	test("only hawkBit's own overdue verdict is trusted", () => {
		const kept = confirmedOverdue([
			{ controllerId: 'A', pollStatus: { overdue: true } },
			{ controllerId: 'B', pollStatus: { overdue: false } },
			{ controllerId: 'C' },
			{ pollStatus: { overdue: true } },
		]);
		expect(kept.map((t) => t.controllerId)).toEqual(['A']);
	});
});

describe('offline hold', () => {
	afterEach(() => __clearOfflineHolds());

	test('active until the deadline, then expires', () => {
		holdOffline('T1', NOW + 1_000);
		expect(isOfflineHeld('T1', NOW)).toBe(true);
		expect(isOfflineHeld('T1', NOW + 1_000)).toBe(false);
		expect(isOfflineHeld('T1', NOW)).toBe(false); // expired entry dropped
	});

	test('a later deadline extends, an earlier one never shortens', () => {
		holdOffline('T1', NOW + 5_000);
		holdOffline('T1', NOW + 1_000);
		expect(isOfflineHeld('T1', NOW + 3_000)).toBe(true);
	});

	test('extractTargetData keeps a HELD overdue target connected', () => {
		const target = {
			controllerId: 'T1',
			pollStatus: { overdue: true, lastRequestAt: NOW - 200_000 },
		};
		expect(extractTargetData(target).connectionStatus).toBe('disconnected');
		holdOffline('T1', Date.now() + 60_000);
		expect(extractTargetData(target).connectionStatus).toBe('connected');
	});

	test('a never-polled target is never connected, held or not', () => {
		holdOffline('T1', Date.now() + 60_000);
		expect(
			extractTargetData({ controllerId: 'T1', pollStatus: { overdue: true } }).connectionStatus,
		).toBe('disconnected');
	});
});

describe('otaHoldCandidates', () => {
	const row = (id: string, connectionStatus: string): FleetRow => ({
		id,
		companyId: 'c',
		hawkbitTargetId: id,
		name: id,
		connectionStatus,
		ipAddress: null,
		lastPollAt: null,
		nextExpectedPollAt: null,
		lastSeenAt: null,
	});
	const target = (overdue: boolean, updateStatus: string) => ({
		pollStatus: { overdue },
		updateStatus,
	});

	test('only connected rows about to flip with an open action, not already held', () => {
		const rows = [
			row('flip', 'connected'),
			row('offline', 'disconnected'),
			row('fresh', 'connected'),
			row('insync', 'connected'),
			row('held', 'connected'),
		];
		const map = new Map<string, any>([
			['flip', target(true, 'pending')],
			['offline', target(true, 'pending')],
			['fresh', target(false, 'pending')],
			['insync', target(true, 'in_sync')],
			['held', target(true, 'pending')],
		]);
		expect(otaHoldCandidates(rows, map, (id) => id === 'held')).toEqual(['flip']);
	});
});

// ---------------------------------------------------------------------------
// IO — one sweep tick (test DB + mocked hawkBit)
// ---------------------------------------------------------------------------
describe('runOfflineSweepTick', () => {
	const PREFIX = `SWEEPT${Date.now().toString(36).toUpperCase()}`;
	const ids = { quiet: `${PREFIX}Q`, ota: `${PREFIX}O`, alive: `${PREFIX}A` };
	const originals = {
		list: hawkbitTargets.list,
		getActions: hawkbitTargets.getActions,
		getActionStatus: hawkbitTargets.getActionStatus,
		enabled: env.HAWKBIT_ENABLED,
	};
	let listed: any[];
	let queries: string[];
	let listFails: boolean;

	beforeEach(async () => {
		env.HAWKBIT_ENABLED = true;
		__resetOfflineSweep();
		__clearOfflineHolds();
		listed = [];
		queries = [];
		listFails = false;
		hawkbitTargets.list = (async (params: { q?: string }) => {
			queries.push(params.q ?? '');
			if (listFails) throw new Error('hawkBit 503');
			return { content: listed, total: listed.length };
		}) as any;
		// The OTA device is mid-apply: picked-up action, feedback 20s ago.
		hawkbitTargets.getActions = (async (targetId: string) => {
			const content =
				targetId === ids.ota
					? [
							{
								id: 7,
								active: true,
								type: 'update',
								status: 'running',
								lastModifiedAt: Date.now() - 20_000,
							},
						]
					: [];
			return { content, total: content.length };
		}) as any;
		hawkbitTargets.getActionStatus = (async () => {
			const content = [{ type: 'download', reportedAt: Date.now() - 20_000 }];
			return { content, total: content.length };
		}) as any;
		await db.delete(devices).where(inArray(devices.hawkbitTargetId, Object.values(ids)));
		await db.insert(devices).values(
			Object.values(ids).map((id) => ({
				serialNumber: id,
				name: id,
				hawkbitTargetId: id,
				connectionStatus: 'connected',
			})),
		);
	});

	afterEach(() => {
		hawkbitTargets.list = originals.list;
		hawkbitTargets.getActions = originals.getActions;
		hawkbitTargets.getActionStatus = originals.getActionStatus;
		env.HAWKBIT_ENABLED = originals.enabled;
		__clearOfflineHolds();
	});

	afterAll(async () => {
		await db.delete(devices).where(inArray(devices.hawkbitTargetId, Object.values(ids)));
	});

	const statusOf = async (id: string) =>
		(
			await db
				.select({ s: devices.connectionStatus })
				.from(devices)
				.where(eq(devices.hawkbitTargetId, id))
		)[0]?.s;

	const overdueTarget = (controllerId: string, updateStatus = 'in_sync') => ({
		controllerId,
		updateStatus,
		pollStatus: {
			overdue: true,
			lastRequestAt: NOW - 200_000,
			nextExpectedRequestAt: NOW - 140_000,
		},
	});

	test('queries the deadline window and flips only confirmed-overdue devices', async () => {
		listed = [
			overdueTarget(ids.quiet),
			{ ...overdueTarget(ids.alive), pollStatus: { overdue: false, lastRequestAt: NOW - 1_000 } },
		];
		const span = ((await getEffectivePollingSec()) + getOverdueGraceSec()) * 1000;
		await runOfflineSweepTick(NOW);

		expect(queries).toEqual([
			`lastcontrollerrequestat=ge=${NOW - 2 * span};lastcontrollerrequestat=lt=${NOW - span}`,
		]);
		expect(await statusOf(ids.quiet)).toBe('disconnected');
		expect(await statusOf(ids.alive)).toBe('connected');
	});

	test('a device executing an OTA is held online instead of flipped', async () => {
		listed = [overdueTarget(ids.ota, 'pending')];
		await runOfflineSweepTick(NOW);

		expect(await statusOf(ids.ota)).toBe('connected');
		expect(isOfflineHeld(ids.ota)).toBe(true);
		// Hold runs to lastActivity + stale window (~15 min), not forever.
		expect(isOfflineHeld(ids.ota, Date.now() + DEFAULT_IN_FLIGHT_STALE_MS)).toBe(false);
	});

	test('next tick continues from the previous cutoff', async () => {
		await runOfflineSweepTick(NOW);
		await runOfflineSweepTick(NOW + 10_000);
		const cutoff = queries[0]!.split('lt=')[1];
		expect(queries[1]).toStartWith(`lastcontrollerrequestat=ge=${cutoff};`);
	});

	test('a failed fetch keeps the cutoff so the next tick widens and catches up', async () => {
		await runOfflineSweepTick(NOW);
		listFails = true;
		await runOfflineSweepTick(NOW + 10_000);
		listFails = false;
		await runOfflineSweepTick(NOW + 20_000);
		const cutoff = queries[0]!.split('lt=')[1];
		expect(queries[1]).toStartWith(`lastcontrollerrequestat=ge=${cutoff};`);
		expect(queries[2]).toStartWith(`lastcontrollerrequestat=ge=${cutoff};`);
	});

	test('disabled hawkBit → no query at all', async () => {
		env.HAWKBIT_ENABLED = false;
		await runOfflineSweepTick(NOW);
		expect(queries).toEqual([]);
	});
});
