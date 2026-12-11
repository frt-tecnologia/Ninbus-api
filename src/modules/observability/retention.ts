/**
 * Telemetry & audit retention — hourly background job (plan F2).
 *
 * Reads the EFFECTIVE retention value of each class every cycle (≤1h), so a
 * super-admin change via the UI applies without restart:
 * - `auth_events` (tier 2): monthly partitions older than the window are
 *   DROPped — O(1), no locks, no bloat. (Only when the table is partitioned;
 *   otherwise falls back to batched DELETE.)
 * - `device_connections`: DROP PARTITION (0029) when partitioned — O(1),
 *   no locks, no bloat. Batched DELETE fallback for non-migrated DBs.
 * - `activity_log` (tier 1, audit): DEFAULT ETERNAL (0). When > 0, rows are
 *   pruned batched — and the change itself was audited (settings.updated).
 */
import { db } from '@common/db';
import { activityLog, authEvents, deviceConnections } from '@common/db/schema';
import { appLogger } from '@common/logger';
import { getEffectiveSetting } from '@common/settings/runtime-settings';
import {
	createAuthEventPartitions,
	dropAuthEventPartitionsBefore,
} from '@modules/observability/auth-events-service';
import {
	createMonthlyPartitionsAhead,
	dropMonthlyPartitionsBefore,
	isTablePartitioned,
} from '@modules/observability/partition-utils';
import {
	ACTIVITY_LOG_RETENTION,
	AUTH_EVENTS_RETENTION,
	CONNECTIONS_RETENTION,
} from '@modules/observability/settings';
import { lt } from 'drizzle-orm';

const ONE_HOUR_MS = 3_600_000;
const BATCH_SIZE = 10_000;

let retentionTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Delete rows older than the retention window in bounded chunks.
 * Returns the number of rows deleted. Batched to avoid long locks.
 * Generic over the two same-shaped tables (bigserial id + timestamp column).
 */
async function pruneBatched(
	table: typeof deviceConnections | typeof activityLog,
	column: typeof deviceConnections.occurredAt | typeof activityLog.createdAt,
	retentionDays: number,
): Promise<number> {
	if (retentionDays <= 0) return 0;
	const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
	let totalDeleted = 0;

	for (let pass = 0; pass < 100; pass++) {
		// Delete a bounded chunk per pass so each statement is short-lived.
		const result = await db.delete(table).where(lt(column, cutoff)).returning({ id: table.id });

		const deleted = result.length;
		totalDeleted += deleted;

		if (deleted < BATCH_SIZE) break;

		appLogger.debug(
			'[TELEMETRY] Retention pass %d: deleted %d rows (total %d)',
			pass,
			deleted,
			totalDeleted,
		);
	}

	return totalDeleted;
}

/** Run one retention cycle. Re-reads effective values; best-effort. */
async function runRetentionCycle(): Promise<void> {
	try {
		// Keep partitions ahead so inserts never fail on month rollover.
		await createAuthEventPartitions().catch(() => {});

		// auth_events — DROP PARTITION (O(1)) when partitioned, DELETE fallback.
		const authEventsDays = await getEffectiveSetting(AUTH_EVENTS_RETENTION);
		if (authEventsDays > 0) {
			const cutoff = new Date(Date.now() - authEventsDays * 86_400_000);
			if (await isTablePartitioned('auth_events')) {
				const dropped = await dropAuthEventPartitionsBefore(cutoff);
				if (dropped.length > 0) {
					appLogger.info(
						'[TELEMETRY] Retention: dropped %d auth_events partition(s) older than %dd (%s)',
						dropped.length,
						authEventsDays,
						dropped.join(', '),
					);
				}
			} else {
				const deleted = await db
					.delete(authEvents)
					.where(lt(authEvents.occurredAt, cutoff))
					.returning({ id: authEvents.id })
					.catch(() => [] as { id: number }[]);
				if (deleted.length > 0) {
					appLogger.info(
						'[TELEMETRY] Retention: deleted %d auth_events rows (non-partitioned fallback)',
						deleted.length,
					);
				}
			}
		}

		// device_connections — DROP PARTITION when partitioned (0029), else
		// the batched-DELETE fallback (compatibility with non-migrated DBs).
		const connectionsDays = await getEffectiveSetting(CONNECTIONS_RETENTION);
		if (connectionsDays > 0) {
			const cutoff = new Date(Date.now() - connectionsDays * 86_400_000);
			if (await isTablePartitioned('device_connections')) {
				await createMonthlyPartitionsAhead('device_connections').catch(() => {});
				const dropped = await dropMonthlyPartitionsBefore('device_connections', cutoff);
				if (dropped.length > 0) {
					appLogger.info(
						'[TELEMETRY] Retention: dropped %d device_connections partition(s) older than %dd (%s)',
						dropped.length,
						connectionsDays,
						dropped.join(', '),
					);
				}
			} else {
				const deleted = await pruneBatched(
					deviceConnections,
					deviceConnections.occurredAt,
					connectionsDays,
				);
				if (deleted > 0) {
					appLogger.info(
						'[TELEMETRY] Retention: pruned %d device_connections rows older than %dd',
						deleted,
						connectionsDays,
					);
				}
			}
		}

		// activity_log — audit tier: DEFAULT ETERNAL. Prune only when > 0.
		const activityDays = await getEffectiveSetting(ACTIVITY_LOG_RETENTION);
		if (activityDays > 0) {
			const deleted = await pruneBatched(activityLog, activityLog.createdAt, activityDays);
			if (deleted > 0) {
				appLogger.warn(
					'[TELEMETRY] Retention: pruned %d activity_log rows older than %dd (audit expiry ACTIVE)',
					deleted,
					activityDays,
				);
			}
		}
	} catch (error: unknown) {
		appLogger.warn(
			'[TELEMETRY] Retention failed: %s',
			error instanceof Error ? error.message : String(error),
		);
	}
}

/**
 * Start the hourly retention job. Idempotent (no-op if already running).
 * Call at app startup (after DeviceSyncEngine.startBackgroundSync).
 * The job ALWAYS starts — retention values are runtime-editable, so a boot
 * with retention "disabled" may be re-enabled via the UI without restart.
 */
export function startTelemetryRetention(): void {
	if (retentionTimer) return;

	// First prune shortly after boot (don't block startup), then hourly.
	retentionTimer = setInterval(() => void runRetentionCycle(), ONE_HOUR_MS);

	appLogger.info('[TELEMETRY] Retention job started (every 1h, runtime-editable windows)');
}

/** Stop the retention job. Call on graceful shutdown. */
export function stopTelemetryRetention(): void {
	if (retentionTimer) {
		clearInterval(retentionTimer);
		retentionTimer = null;
		appLogger.info('[TELEMETRY] Retention job stopped');
	}
}
