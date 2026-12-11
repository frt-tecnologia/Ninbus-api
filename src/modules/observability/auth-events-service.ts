/**
 * Auth events service — tier-2 audit stream (login / logout / SSE presence).
 *
 * Mirrors `logActivity` (tier 1) with the differences the plan mandates:
 * - FIRE-AND-FORGET: `logAuthEvent()` returns void and swallows ALL errors —
 *   login/logout flows NEVER await (or feel) the log. Volume is the whole
 *   point of the cheap tier (~30k/day at 10k users), so the insert is thin
 *   (FK + enum + inet + 4B UA FK, ~90B/row).
 * - UA DICTIONARY: user agents are dictionary-encoded (`user_agents`) with an
 *   in-memory LRU — steady-state resolves with ZERO queries.
 * - MONTHLY PARTITIONS: the table is RANGE-partitioned on occurred_at; the
 *   retention job DROPs whole partitions (O(1)) instead of deleting rows.
 *   `createAuthEventPartitions()` keeps `PARTITIONS_AHEAD` months ready so an
 *   INSERT never fails on month rollover (boot + hourly cycle).
 */
import { db } from '@common/db';
import { authEvents, user, userAgents } from '@common/db/schema';
import type { AuthEventType } from '@common/db/schema/observability';
import { appLogger } from '@common/logger';
import { and, desc, eq, gte, lt, lte, type SQL, sql } from 'drizzle-orm';
import { LRUCache } from 'lru-cache';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LogAuthEventInput {
	userId: string | null;
	event: AuthEventType;
	/** Last hop of x-forwarded-for (same convention as activity_log). */
	ipAddress?: string | null;
	/** Raw User-Agent string — dictionary-encoded before insert. */
	userAgent?: string | null;
}

export interface AuthEventRow {
	id: number;
	userId: string | null;
	userEmail: string | null;
	event: AuthEventType;
	ipAddress: string | null;
	userAgent: string | null;
	occurredAt: Date;
}

export interface ListAuthEventsFilters {
	userId?: string;
	event?: AuthEventType;
	from?: Date;
	to?: Date;
	/** Cursor: return rows with id < before (pagination backwards in time). */
	before?: number;
	limit?: number;
}

export interface AuthEventHeatBucket {
	bucket: string;
	count: number;
}

// ---------------------------------------------------------------------------
// UA dictionary (LRU cache — zero queries in steady state)
// ---------------------------------------------------------------------------

const uaCache = new LRUCache<string, number>({ max: 512, ttl: 300_000 });

/**
 * Resolve a User-Agent string to its dictionary id. 1 SELECT on cache miss
 * (plus 1 INSERT for genuinely new agents); 0 queries in steady state.
 */
async function resolveUserAgentId(value: string): Promise<number | null> {
	const cached = uaCache.get(value);
	if (cached !== undefined) return cached;

	const inserted = await db
		.insert(userAgents)
		.values({ value })
		.onConflictDoNothing()
		.returning({ id: userAgents.id });

	if (inserted.length > 0) {
		uaCache.set(value, inserted[0]!.id);
		return inserted[0]!.id;
	}

	// Lost the insert race (or already existed) — read it back.
	const [existing] = await db
		.select({ id: userAgents.id })
		.from(userAgents)
		.where(eq(userAgents.value, value));
	if (existing) {
		uaCache.set(value, existing.id);
		return existing.id;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Write (fire-and-forget — the ONLY sanctioned insert path for tier 2)
// ---------------------------------------------------------------------------

/**
 * Append one auth/presence event. VOID + double catch: a logging failure
 * MUST NEVER break (or slow down) authentication. Callers simply invoke it.
 */
export function logAuthEvent(input: LogAuthEventInput): void {
	void (async () => {
		try {
			const userAgentId = input.userAgent ? await resolveUserAgentId(input.userAgent) : null;

			await db.insert(authEvents).values({
				userId: input.userId,
				event: input.event,
				ipAddress: input.ipAddress ?? null,
				userAgentId,
			});
		} catch (error: any) {
			// Non-fatal: auth logging must never break the primary auth flow.
			appLogger.warn(
				'[AUTH-EVENTS] Failed to log %s: %s',
				input.event,
				error?.message ?? 'unknown',
			);
		}
	})();
}

// ---------------------------------------------------------------------------
// SSE presence coalescing (5 min / user+event — reconnect storms stay quiet)
// ---------------------------------------------------------------------------

const SSE_COALESCE_MS = 5 * 60_000;
const sseLastLoggedAt = new Map<string, number>();

/**
 * Log an SSE open/close event with per-user coalescing: a network blip that
 * reconnects 10 tabs in 2 minutes produces ONE sse_open, not ten. The live
 * "who is connected" signal comes from the emitter's in-memory map —
 * auth_events only keeps the historical trail.
 */
export function logSsePresence(
	userId: string | null,
	event: 'sse_open' | 'sse_close',
	opts: { ipAddress?: string | null; userAgent?: string | null } = {},
): void {
	if (!userId) return;
	const key = `${event}:${userId}`;
	const last = sseLastLoggedAt.get(key) ?? 0;
	if (Date.now() - last < SSE_COALESCE_MS) return;
	sseLastLoggedAt.set(key, Date.now());
	logAuthEvent({ userId, event, ...opts });
}

/** Test hook — resets the SSE coalescing window. */
export function __resetSseCoalescing(): void {
	sseLastLoggedAt.clear();
}

// ---------------------------------------------------------------------------
// Partition maintenance (boot + hourly; PARTITIONS_AHEAD months ready)
// ---------------------------------------------------------------------------

export const PARTITIONS_AHEAD = 2;

/**
 * Ensure monthly partitions exist for the current month + PARTITIONS_AHEAD.
 * Idempotent (IF NOT EXISTS) — safe to call on every boot and every cycle.
 */
export async function createAuthEventPartitions(): Promise<void> {
	const now = new Date();
	for (let i = 0; i <= PARTITIONS_AHEAD; i++) {
		const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
		const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
		const name = `auth_events_${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
		await db.execute(sql`
			CREATE TABLE IF NOT EXISTS ${sql.identifier(name)}
			PARTITION OF auth_events
			FOR VALUES FROM (${month.toISOString()}) TO (${next.toISOString()})
		`);
	}
}

/**
 * Drop whole monthly partitions whose data is entirely older than the cutoff
 * (partition end <= cutoff). O(1) per partition, no table locks, no bloat.
 * Returns the list of dropped partition names.
 */
export async function dropAuthEventPartitionsBefore(cutoff: Date): Promise<string[]> {
	const rows = await db.execute<{ relname: string }>(sql`
		SELECT c.relname
		FROM pg_class c
		JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
		JOIN pg_inherits i ON i.inhparent = c.oid
		JOIN pg_class p ON p.oid = i.inhrelid
		WHERE c.relname = 'auth_events' AND p.relname LIKE 'auth_events_%'
	`);
	const dropped: string[] = [];
	for (const { relname } of rows) {
		// auth_events_YYYYmMM — parse the month, compare partition end vs cutoff.
		const match = /auth_events_(\d{4})m(\d{2})$/.exec(relname);
		if (!match) continue;
		const year = Number(match[1]);
		const monthIndex = Number(match[2]) - 1;
		const partitionEnd = new Date(Date.UTC(year, monthIndex + 1, 1));
		if (partitionEnd <= cutoff) {
			await db.execute(sql`DROP TABLE IF EXISTS ${sql.identifier(relname)}`);
			dropped.push(relname);
		}
	}
	return dropped;
}

// ---------------------------------------------------------------------------
// Read (super-admin endpoints)
// ---------------------------------------------------------------------------

const MAX_PAGE = 200;

/**
 * List auth events with optional filters and backwards cursor pagination.
 * Newest-first. Joins user (email snapshot) + user_agents (decoded UA).
 */
export async function listAuthEvents(
	filters: ListAuthEventsFilters,
): Promise<{ rows: AuthEventRow[]; hasMore: boolean }> {
	const limit = Math.min(Math.max(filters.limit ?? 50, 1), MAX_PAGE);
	const conditions: SQL[] = [];

	if (filters.userId) conditions.push(eq(authEvents.userId, filters.userId));
	if (filters.event) conditions.push(eq(authEvents.event, filters.event));
	if (filters.from) conditions.push(gte(authEvents.occurredAt, filters.from));
	if (filters.to) conditions.push(lte(authEvents.occurredAt, filters.to));
	if (filters.before) conditions.push(lt(authEvents.id, filters.before));

	const rows = await db
		.select({
			id: authEvents.id,
			userId: authEvents.userId,
			userEmail: user.email,
			event: authEvents.event,
			ipAddress: authEvents.ipAddress,
			userAgent: userAgents.value,
			occurredAt: authEvents.occurredAt,
		})
		.from(authEvents)
		.leftJoin(user, eq(authEvents.userId, user.id))
		.leftJoin(userAgents, eq(authEvents.userAgentId, userAgents.id))
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.orderBy(desc(authEvents.occurredAt), desc(authEvents.id))
		.limit(limit + 1);

	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;
	return { rows: page as AuthEventRow[], hasMore };
}

/** Auth event volume per calendar day (Sao Paulo) — server-side GROUP BY. */
export async function heatAuthEvents(opts: {
	from: Date;
	to: Date;
}): Promise<AuthEventHeatBucket[]> {
	const rows = await db.execute(sql`
		SELECT to_char(occurred_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS bucket,
			COUNT(*)::int AS count
		FROM auth_events
		WHERE occurred_at >= ${opts.from} AND occurred_at <= ${opts.to}
		GROUP BY bucket
		ORDER BY bucket ASC
	`);
	return rows as unknown as AuthEventHeatBucket[];
}
