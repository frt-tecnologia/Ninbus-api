/**
 * Native monthly-partition maintenance (RANGE on a timestamp column).
 *
 * Partition naming convention: `{table}_YYYYmMM` (e.g. auth_events_2026m12),
 * created by migrations 0028/0029 and kept 2 months ahead by this module so
 * an INSERT never fails on month rollover.
 *
 * Retention = DROP PARTITION (O(1), no locks, no bloat) for rows entirely
 * older than a cutoff: a partition whose END is <= cutoff holds no row that
 * must survive.
 */
import { db } from '@common/db';
import { sql } from 'drizzle-orm';

/** Months kept ready ahead of the current one (boot + hourly refresh). */
export const PARTITIONS_AHEAD = 2;

/** Whether a table is natively partitioned (registered in pg_partitioned_table). */
export async function isTablePartitioned(tableName: string): Promise<boolean> {
	try {
		const rows = (await db.execute(
			sql`SELECT c.relname FROM pg_class c
				JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
				WHERE c.relname = ${tableName}`,
		)) as unknown as { relname: string }[];
		return rows.length > 0;
	} catch {
		return false;
	}
}

/** Partition name for a month (UTC) — the single naming convention. */
export function monthlyPartitionName(tableName: string, month: Date): string {
	return `${tableName}_${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Ensure monthly partitions exist for the current month + PARTITIONS_AHEAD.
 * Idempotent (IF NOT EXISTS) — safe on every boot and every retention cycle.
 */
export async function createMonthlyPartitionsAhead(tableName: string): Promise<void> {
	const now = new Date();
	for (let i = 0; i <= PARTITIONS_AHEAD; i++) {
		const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
		const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
		const name = monthlyPartitionName(tableName, month);
		await db.execute(sql`
			CREATE TABLE IF NOT EXISTS ${sql.identifier(name)}
			PARTITION OF ${sql.identifier(tableName)}
			FOR VALUES FROM (${month.toISOString()}) TO (${next.toISOString()})
		`);
	}
}

/**
 * Drop whole monthly partitions whose data is entirely older than the cutoff
 * (partition end <= cutoff). Returns the dropped partition names.
 */
export async function dropMonthlyPartitionsBefore(
	tableName: string,
	cutoff: Date,
): Promise<string[]> {
	const rows = (await db.execute(
		sql`SELECT p.relname AS partition_name
			FROM pg_class c
			JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
			JOIN pg_inherits i ON i.inhparent = c.oid
			JOIN pg_class p ON p.oid = i.inhrelid
			WHERE c.relname = ${tableName}`,
	)) as unknown as { partition_name: string }[];

	const prefix = `${tableName}_`;
	const dropped: string[] = [];
	for (const { partition_name } of rows) {
		const match = new RegExp(`^${prefix}(\\d{4})m(\\d{2})$`).exec(partition_name);
		if (!match) continue;
		const year = Number(match[1]);
		const monthIndex = Number(match[2]) - 1;
		const partitionEnd = new Date(Date.UTC(year, monthIndex + 1, 1));
		if (partitionEnd <= cutoff) {
			await db.execute(sql`DROP TABLE IF EXISTS ${sql.identifier(partition_name)}`);
			dropped.push(partition_name);
		}
	}
	return dropped;
}
