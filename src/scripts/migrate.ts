import fs from 'node:fs';
import { appLogger } from '@common/logger';
import postgres from 'postgres';

/**
 * Database Migration
 *
 * Applies pending migrations directly via SQL (bypassing Drizzle's migrator).
 * Drizzle's migrate() doesn't work well when previous migrations were applied
 * manually (creates tracking table in wrong schema, etc).
 *
 * Each migration uses IF NOT EXISTS so it's safe to re-run.
 */

export async function runStartupMigrations(databaseUrl?: string) {
	const url = databaseUrl || process.env['DATABASE_URL']!;
	if (!url) {
		throw new Error('[MIGRATION] DATABASE_URL is not set');
	}

	appLogger.info('[MIGRATION] Running database migrations...');

	const client = postgres(url, { max: 1 });

	try {
		// Read all migration SQL files from drizzle folder in order
		const migrationsDir = './drizzle';
		const journal = JSON.parse(fs.readFileSync(`${migrationsDir}/meta/_journal.json`, 'utf8'));

		// Get list of existing tables to skip already-applied migrations
		const existingTables = await client`
			SELECT tablename FROM pg_tables WHERE schemaname = 'public'
		`;
		const tableSet = new Set(existingTables.map((r: any) => r.tablename));

		for (const entry of journal.entries) {
			const sqlFile = `${migrationsDir}/${entry.tag}.sql`;

			if (!fs.existsSync(sqlFile)) {
				// PR #35 squash once shipped a journal entry without its SQL file —
				// silently skipping left the column missing and every query 500'd.
				// Fail FAST instead: a journal entry without its file is a broken tree.
				throw new Error(
					`[MIGRATION] Journal entry ${entry.tag} has no SQL file on disk (${sqlFile}). Broken deploy tree — refusing to boot.`,
				);
			}

			// Check if this migration's tables already exist
			if (entry.tag === '0000_easy_venom' && tableSet.has('user')) {
				appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
				continue;
			}
			if (entry.tag === '0002_striped_robin_chapel' && tableSet.has('companies')) {
				appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
				continue;
			}
			if (entry.tag === '0003_mender_to_hawkbit_migration') {
				// Column-rename check. Re-running RENAME throws 42703 (old column is
				// gone) AND waits for an exclusive lock on live tables first. Skip when
				// the renamed column is present.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'devices'
					AND column_name = 'hawkbit_target_id'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0004_unclaimed_devices') {
				// Nullability check — ALTER TYPE / DROP NOT NULL re-runs are idempotent
				// but still take locks on live tables. Skip when already nullable.
				const cols = await client`SELECT is_nullable FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'devices'
					AND column_name = 'company_id'`;
				if (cols.length > 0 && cols[0].is_nullable === 'YES') {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0005_serial_display') {
				// Column check — ADD COLUMN IF NOT EXISTS is idempotent, but the
				// backfill UPDATE scans devices on every boot. Skip when present.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'devices'
					AND column_name = 'serial_display'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0006_created_by_nullable') {
				// Nullability check — same lock-avoidance as 0004.
				const cols = await client`SELECT is_nullable FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'devices'
					AND column_name = 'created_by'`;
				if (cols.length > 0 && cols[0].is_nullable === 'YES') {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0007_hawkbit_sync_columns') {
				// Column check — a re-run would rely on ignored 42710/42701 errors,
				// each still taking exclusive locks on live tables. Skip when present.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'devices'
					AND column_name = 'connection_status'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0009_deployment_audit_trail') {
				// Column check — same ignored-error/lock-avoidance as 0007.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'deployments'
					AND column_name = 'artifact_name'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (
				entry.tag === '0008_artifacts_deployments_isolation' &&
				tableSet.has('artifacts') &&
				tableSet.has('deployments')
			) {
				appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
				continue;
			}
			if (entry.tag === '0010_pending_company_members' && tableSet.has('pending_company_members')) {
				appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
				continue;
			}
			if (entry.tag === '0011_deployment_target_snapshot' && tableSet.has('deployments')) {
				// Column-level check — re-run ALTER is safe (IF NOT EXISTS), but skip if
				// the column is already present to avoid an unnecessary round-trip.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema='public' AND table_name='deployments'
					AND column_name='target_status_snapshot'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (
				entry.tag === '0012_observability' &&
				tableSet.has('activity_log') &&
				tableSet.has('device_connections')
			) {
				appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
				continue;
			}
			if (entry.tag === '0013_device_description') {
				// Column-level check — ALTER ADD COLUMN is not idempotent, skip if present.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema='public' AND table_name='devices'
					AND column_name='description'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0014_description_length_check') {
				// Constraint-level check — ADD CONSTRAINT is not idempotent, skip if present.
				const constraints =
					await client`SELECT conname FROM pg_constraint WHERE conname = 'devices_description_length_check'`;
				if (constraints.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0015_artifact_category_assignments') {
				// Table-level check — CREATE TABLE is not idempotent, skip if present.
				const tables =
					await client`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename='artifact_category_assignments'`;
				if (tables.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0016_timestamps_to_timestamptz') {
				// Column-type check on a LATE-converted column. Checking deployments.created_at
				// (near the end of the SQL) detects partial application: if the migration
				// stopped midway (e.g. a comment-blocked statement), early columns like
				// devices.last_poll_at would be timestamptz but late ones would still be
				// naive. Checking a late column guarantees the WHOLE migration ran.
				const cols = await client`SELECT data_type FROM information_schema.columns
					WHERE table_schema='public' AND table_name='deployments' AND column_name='created_at'`;
				if (cols.length > 0 && cols[0].data_type === 'timestamp with time zone') {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0016_firmware_releases') {
				// Table+column-level check — CREATE TABLE / ALTER ADD COLUMN are not
				// idempotent. Table exists AND devices.firmware_version present means
				// the migration was fully applied (e.g. manually on cloud databases).
				const fwTable =
					await client`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename='firmware_releases'`;
				const fwCol = await client`SELECT column_name FROM information_schema.columns
					WHERE table_schema='public' AND table_name='devices'
					AND column_name='firmware_version'`;
				if (fwTable.length > 0 && fwCol.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (entry.tag === '0017_firmware_activity_enums') {
				// Enum-value check — ALTER TYPE ADD VALUE is not idempotent.
				const enumVals = await client`SELECT e.enumlabel FROM pg_enum e
					JOIN pg_type t ON t.oid = e.enumtypid
					WHERE t.typname = 'activity_action' AND e.enumlabel = 'firmware.published'`;
				if (enumVals.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (/^0018_/.test(entry.tag)) {
				// Enum-value check — ALTER TYPE ADD VALUE is not idempotent.
				const enumVals = await client`SELECT e.enumlabel FROM pg_enum e
					JOIN pg_type t ON t.oid = e.enumtypid
					WHERE t.typname = 'activity_action' AND e.enumlabel = 'firmware.deploy_forced'`;
				if (enumVals.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (/^0019_/.test(entry.tag)) {
				// Column check — CREATE TYPE/ADD COLUMN would fail if re-run.
				const cols = await client`SELECT column_name FROM information_schema.columns
					WHERE table_name = 'firmware_releases' AND column_name = 'status'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (/^0021_/.test(entry.tag)) {
				// Column-level check — ADD COLUMN counter (anti-downgrade). Plain ALTER
				// (no IF NOT EXISTS), so skip when present to keep re-runs idempotent.
				const cols = await client`SELECT column_name FROM information_schema.columns
				WHERE table_name = 'firmware_releases' AND column_name = 'counter'`;
				if (cols.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}
			if (/^0020_/.test(entry.tag)) {
				// Enum-value check — ALTER TYPE ADD VALUE is not idempotent.
				const enumVals = await client`SELECT e.enumlabel FROM pg_enum e
					JOIN pg_type t ON t.oid = e.enumtypid
					WHERE t.typname = 'activity_action' AND e.enumlabel = 'firmware.unpublished'`;
				if (enumVals.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0023_/.test(entry.tag)) {
				// Index-level check — drizzle-kit generated; the file also re-states the
				// 0022 columns/enum (tolerated via ignored 42701/42710, needed on fresh
				// CI DBs). Skip when the index is present to avoid re-execution locks.
				const idx = await client`SELECT indexname FROM pg_indexes
					WHERE schemaname = 'public' AND tablename = 'devices' AND indexname = 'devices_company_id_idx'`;
				if (idx.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0025_/.test(entry.tag)) {
				const managerRole = await client`SELECT e.enumlabel FROM pg_enum e
					JOIN pg_type t ON t.oid = e.enumtypid
					WHERE t.typname = 'company_role' AND e.enumlabel = 'manager'`;
				if (managerRole.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0026_/.test(entry.tag)) {
				const platformSettingsTable = await client`SELECT tablename FROM pg_tables
					WHERE schemaname = 'public' AND tablename = 'platform_settings'`;
				if (platformSettingsTable.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0027_/.test(entry.tag)) {
				// Table-level check — auth_events is the tier-2 table this migration
				// creates. Guards the enum ADD VALUEs (not idempotent without IF NOT
				// EXISTS) and the platform_settings re-statement (snapshot gap from
				// the hand-made 0026 — tolerated via ignored 42P07/42710).
				const authEventsTable = await client`SELECT tablename FROM pg_tables
					WHERE schemaname = 'public' AND tablename = 'auth_events'`;
				if (authEventsTable.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0028_/.test(entry.tag)) {
				// Partition check — the custom migration converts auth_events from
				// plain (created by 0027) to monthly RANGE partitions. Skips when the
				// parent is already registered in pg_partitioned_table.
				const partitioned = await client`SELECT tbl.relname FROM pg_class tbl
					JOIN pg_partitioned_table pt ON pt.partrelid = tbl.oid
					WHERE tbl.relname = 'auth_events'`;
				if (partitioned.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0029_/.test(entry.tag)) {
				// Partition check — same conversion for device_connections (0029).
				const partitioned = await client`SELECT tbl.relname FROM pg_class tbl
					JOIN pg_partitioned_table pt ON pt.partrelid = tbl.oid
					WHERE tbl.relname = 'device_connections'`;
				if (partitioned.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			if (/^0031_/.test(entry.tag)) {
				// Index check — the index is the LAST statement, so its presence means
				// the whole migration ran.
				const idx = await client`SELECT indexname FROM pg_indexes
					WHERE schemaname = 'public' AND indexname = 'idx_category_artifacts_category'`;
				if (idx.length > 0) {
					appLogger.info('[MIGRATION] ✓ Already applied: %s', entry.tag);
					continue;
				}
			}

			// Apply the migration
			appLogger.info('[MIGRATION] Applying: %s', entry.tag);
			const sql = fs.readFileSync(sqlFile, 'utf8');

			// Split by statement breakpoint and execute each. Strip comment LINES
			// (not whole chunks): 0021 ships leading comments + one ALTER with NO
			// breakpoint — dropping chunks starting with '--' silently skipped the
			// ALTER while still logging '✓ Applied', leaving the column missing and
			// every firmware_releases query 500-ing in production.
			const statements = sql
				.split('--> statement-breakpoint')
				.map((chunk: string) =>
					chunk
						.split('\n')
						.filter((line: string) => !line.trim().startsWith('--'))
						.join('\n'),
				)
				.map((s: string) => s.trim())
				.filter((s: string) => s.length > 0);

			for (const stmt of statements) {
				try {
					await client.unsafe(stmt);
				} catch (err: any) {
					// Ignore "already exists" errors (42P07 duplicate table, 42710 duplicate
					// object/constraint, 42P06 duplicate schema, 42701 duplicate column)
					if (
						err?.code === '42P07' ||
						err?.code === '42710' ||
						err?.code === '42P06' ||
						err?.code === '42701'
					) {
						// already exists — fine
					} else {
						throw err;
					}
				}
			}

			appLogger.info('[MIGRATION] ✓ Applied: %s', entry.tag);
		}

		appLogger.info('[MIGRATION] Migrations completed successfully');
	} catch (error: any) {
		appLogger.error('[MIGRATION] Migration failed: %s', error?.message ?? 'unknown');
		// Don't throw — allow server to start, defensive queries handle missing tables
	} finally {
		await client.end();
	}
}

// Allow standalone execution
const isDirectRun = import.meta.main || process.argv[1]?.endsWith('migrate.ts');
if (isDirectRun) {
	runStartupMigrations()
		.then(() => {
			appLogger.info('[MIGRATION] Migration script finished');
			process.exit(0);
		})
		.catch((error) => {
			console.error('[MIGRATION] Critical error:', error);
			process.exit(1);
		});
}
