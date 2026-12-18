/**
 * Offline Deadline Sweep — IO wrapper.
 *
 * Fast path for offline detection. Every HAWKBIT_OFFLINE_SWEEP_SEC one FIQL
 * query asks hawkBit only for the targets whose last poll just crossed the
 * overdue deadline (see offline-sweep-core.ts), confirms hawkBit's own overdue
 * verdict and records the transition through the SAME chokepoint as the
 * rotating Connection Pass (write lock + diff + telemetry/SSE). Cost scales
 * with devices that went silent, not with fleet size.
 *
 * The rotating pass stays as the safety net (online transitions, orphans, and
 * anything a failed sweep window missed); on a fetch failure the cutoff does
 * not advance, so the next tick widens the window and catches up.
 */
import { hawkbitConfig } from '@common/config/hawkbit';
import { hawkbitTargets } from '@common/hawkbit/client';
import { getEffectivePollingSec, getOverdueGraceSec } from '@common/hawkbit/system-config';
import { appLogger } from '@common/logger';
import { applyConnectionChanges, refreshOtaHolds, selectRowsByTargetIds } from './connection-pass';
import { computeConnectionChanges, PAGE_SIZE } from './connection-pass-core';
import { confirmedOverdue, overdueQuery, overdueWindow } from './offline-sweep-core';
import { withConnectionWriteLock } from './sync-core';

/** Upper bound of the previous successful window (ms epoch). */
let prevCutoff: number | null = null;
let running = false;

/** Test helper: forget the window state. */
export function __resetOfflineSweep(): void {
	prevCutoff = null;
	running = false;
}

/** Hard cap on pages per tick (a mass outage is still drained, over a few ticks). */
const MAX_PAGES_PER_TICK = 20;

export interface SweepTickResult {
	scanned: number;
	transitions: number;
}

/** One sweep tick. Never throws — a failure keeps the cutoff for the next tick. */
export async function runOfflineSweepTick(now = Date.now()): Promise<SweepTickResult> {
	const result: SweepTickResult = { scanned: 0, transitions: 0 };
	if (!hawkbitConfig.enabled || running) return result;
	running = true;
	try {
		const pollingSec = await getEffectivePollingSec();
		const window = overdueWindow(now, pollingSec, getOverdueGraceSec(), prevCutoff);
		if (!window) return result;

		const q = overdueQuery(window);
		const found: any[] = [];
		let complete = false;
		for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
			const res = await hawkbitTargets.list({ q, offset: found.length, limit: PAGE_SIZE });
			found.push(...res.content);
			if (res.content.length < PAGE_SIZE || found.length >= (res.total ?? 0)) {
				complete = true;
				break;
			}
		}
		result.scanned = found.length;

		const targetMap = new Map<string, any>();
		for (const target of confirmedOverdue(found)) targetMap.set(target.controllerId, target);

		if (targetMap.size > 0) {
			result.transitions = await withConnectionWriteLock(async () => {
				const rows = await selectRowsByTargetIds([...targetMap.keys()]);
				await refreshOtaHolds(rows, targetMap);
				return applyConnectionChanges(computeConnectionChanges(rows, targetMap));
			});
		}

		// Advance only past a fully drained window; a truncated one is retried
		// (rows already flipped are diff no-ops on the retry).
		if (complete) prevCutoff = window.to;

		if (result.transitions > 0) {
			appLogger.info(
				'[OFFLINE-SWEEP] %d device(s) went offline (window %s → %s, %d scanned)',
				result.transitions,
				new Date(window.from).toISOString(),
				new Date(window.to).toISOString(),
				result.scanned,
			);
		}
	} catch (error: any) {
		appLogger.debug('[OFFLINE-SWEEP] tick failed (cutoff kept): %s', error?.message);
	} finally {
		running = false;
	}
	return result;
}
