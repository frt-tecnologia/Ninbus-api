import {
	activityActionEnum,
	activityEntityEnum,
	authEventEnum,
} from '@common/db/schema/observability';
/**
 * Observability module schemas (super-admin endpoints).
 *
 * All timestamp fields use t.Date() — Drizzle returns JS Date objects and
 * t.Date() accepts both Date and ISO strings (per project convention).
 */
import { dateTimeString, ErrorResponseSchema } from '@common/schemas';
import { t } from 'elysia';

// Build literal unions from the Drizzle enum values (single source of truth) so
// invalid action/entityType filters return a clean 400 instead of a Postgres
// enum-cast 500. Auto-stays in sync with the schema — no hardcoded literals.
const ActionLiterals = activityActionEnum.enumValues.map((v) => t.Literal(v));
const EntityLiterals = activityEntityEnum.enumValues.map((v) => t.Literal(v));

// ── Activity log ────────────────────────────────────────────────────────

export const ActivityLogEntrySchema = t.Object({
	id: t.Number(),
	actorUserId: t.Union([t.String(), t.Null()]),
	actorEmail: t.Union([t.String(), t.Null()]),
	companyId: t.Union([t.String({ format: 'uuid' }), t.Null()]),
	action: t.String(),
	entityType: t.String(),
	entityId: t.String(),
	entityLabel: t.Union([t.String(), t.Null()]),
	metadata: t.Record(t.String(), t.Unknown()),
	ipAddress: t.Union([t.String(), t.Null()]),
	createdAt: dateTimeString,
});

export const ActivityListResponseSchema = t.Object({
	data: t.Array(ActivityLogEntrySchema),
	total: t.Number(),
	hasMore: t.Boolean(),
});

export const ActivityQuerySchema = t.Object({
	companyId: t.Optional(t.String({ format: 'uuid' })),
	entityType: t.Optional(t.Union(EntityLiterals)),
	action: t.Optional(t.Union(ActionLiterals)),
	actorUserId: t.Optional(t.String()),
	from: t.Optional(t.Date()),
	to: t.Optional(t.Date()),
	limit: t.Optional(t.Number({ minimum: 1, maximum: 200 })),
	before: t.Optional(t.Number()),
});

// ── Device connections (sessions / aggregate) ──────────────────────────

export const SessionBandSchema = t.Object({
	deviceId: t.String({ format: 'uuid' }),
	hawkbitTargetId: t.Union([t.String(), t.Null()]),
	deviceName: t.Union([t.String(), t.Null()]),
	start: dateTimeString,
	end: dateTimeString,
	ipAddress: t.Union([t.String(), t.Null()]),
});

export const AggregateBucketSchema = t.Object({
	bucket: dateTimeString,
	onlineCount: t.Number(),
});

export const ConnectionsQuerySchema = t.Object({
	companyId: t.Optional(t.String({ format: 'uuid' })),
	deviceId: t.Optional(t.String({ format: 'uuid' })),
	from: t.Date(),
	to: t.Date(),
	view: t.Optional(t.Union([t.Literal('session'), t.Literal('aggregate'), t.Literal('auto')])),
});

/**
 * Company-scoped device connection timeline (member-facing device reports).
 * `from`/`to` are optional (default: last 24h). Capped at OBS_CONNECTIONS_RETENTION_DAYS.
 */
export const CompanyConnectionsQuerySchema = t.Object({
	from: t.Optional(t.Date({ description: 'ISO 8601. Defaults to now - 24h.' })),
	to: t.Optional(t.Date({ description: 'ISO 8601. Defaults to now.' })),
	deviceId: t.Optional(t.String({ format: 'uuid', description: 'Filter a single device.' })),
	limit: t.Optional(
		t.Integer({
			minimum: 1,
			maximum: 10000,
			default: 2000,
			description: 'Page size (events or bands). Iterate ?offset while hasMore.',
		}),
	),
	offset: t.Optional(t.Integer({ minimum: 0, default: 0, description: 'Page offset.' })),
	view: t.Optional(
		t.Union([t.Literal('events'), t.Literal('bands')], {
			description:
				'events = raw transitions (client draws bands); bands = server-computed online sessions (start→end).',
		}),
	),
});

export const ConnectionEventSchema = t.Object({
	deviceId: t.String({ format: 'uuid' }),
	deviceName: t.Union([t.String(), t.Null()]),
	hawkbitTargetId: t.Union([t.String(), t.Null()]),
	event: t.Union([t.Literal('online'), t.Literal('offline')]),
	occurredAt: dateTimeString,
	ipAddress: t.Union([t.String(), t.Null()]),
});

export const DeviceStateAtFromSchema = t.Object({
	deviceId: t.String({ format: 'uuid' }),
	/** State carried INTO the window (last event before `from`; null = no prior event). */
	stateAtFrom: t.Union([t.Literal('online'), t.Literal('offline'), t.Null()]),
	/** When that prior event occurred (null when stateAtFrom is null). */
	since: t.Union([dateTimeString, t.Null()]),
});

export const CompanyConnectionsResponseSchema = t.Object({
	range: t.Object({ from: dateTimeString, to: dateTimeString }),
	/** Page of events (view=events) or online bands (view=bands). */
	data: t.Array(t.Union([ConnectionEventSchema, SessionBandSchema])),
	/** Total rows in the window (full set — not just the page). */
	total: t.Number(),
	/** Per-device state at window start — anchor for the first band. */
	states: t.Array(DeviceStateAtFromSchema),
	/** true when more pages exist beyond the returned slice. */
	hasMore: t.Boolean(),
});

export const SessionsResponseSchema = t.Object({
	view: t.String(),
	range: t.Object({ from: dateTimeString, to: dateTimeString }),
	data: t.Array(t.Union([SessionBandSchema, AggregateBucketSchema])),
	total: t.Number(),
});

// ── Aggregated categories ──────────────────────────────────────────────

export const AggregatedCategorySchema = t.Object({
	id: t.String({ format: 'uuid' }),
	companyId: t.String({ format: 'uuid' }),
	companyName: t.Union([t.String(), t.Null()]),
	name: t.String(),
	type: t.String(),
	description: t.Union([t.String(), t.Null()]),
	deviceCount: t.Number(),
	createdAt: dateTimeString,
});

export const AggregatedCategoryListResponseSchema = t.Object({
	data: t.Array(AggregatedCategorySchema),
	total: t.Number(),
});

export const CategoryAggregateQuerySchema = t.Object({
	companyId: t.Optional(t.String({ format: 'uuid' })),
	type: t.Optional(
		t.Union(
			[
				t.Literal('bus_line'),
				t.Literal('garage'),
				t.Literal('yard'),
				t.Literal('region'),
				t.Literal('custom'),
			],
			{
				description:
					'Category type filter. Must be one of: bus_line, garage, yard, region, custom. ' +
					'An invalid value returns 400 (avoids a Postgres enum cast error).',
			},
		),
	),
});

export { ErrorResponseSchema };

// ── Platform stats (overview) ─────────────────────────────────────────

export const PlatformStatsResponseSchema = t.Object({
	range: t.Object({ from: dateTimeString, to: dateTimeString }),
	onlineHistogram: t.Array(t.Object({ date: t.String(), online: t.Number() })),
	deploymentCreated: t.Number(),
	deploymentDeleted: t.Number(),
	artifactUploaded: t.Number(),
	topCompanies: t.Array(
		t.Object({
			companyId: t.String(),
			companyName: t.Union([t.String(), t.Null()]),
			actions: t.Number(),
		}),
	),
	updateHourDistribution: t.Array(t.Object({ hour: t.Number(), count: t.Number() })),
	newUserDesignations: t.Number(),
	onlineDevices: t.Number(),
});

export const StatsQuerySchema = t.Object({
	from: t.Optional(t.Date()),
	to: t.Optional(t.Date()),
});

// ── Activity heat map (per-day counts) ─────────────────────────────────

export const ActivityHeatResponseSchema = t.Object({
	from: t.Date(),
	to: t.Date(),
	data: t.Array(
		t.Object({
			bucket: t.String(),
			count: t.Number(),
		}),
	),
});

export const ActivityHeatQuerySchema = t.Object({
	from: t.Optional(t.Date()),
	to: t.Optional(t.Date()),
});

// ── Auth events (tier 2 — login/logout/sse presence) ────────────────────

const AuthEventLiterals = authEventEnum.enumValues.map((v) => t.Literal(v));

export const AuthEventEntrySchema = t.Object({
	id: t.Number(),
	userId: t.Union([t.String(), t.Null()]),
	userEmail: t.Union([t.String(), t.Null()]),
	event: t.Union(AuthEventLiterals),
	ipAddress: t.Union([t.String(), t.Null()]),
	/** Decoded from the user_agents dictionary on read (FK stored, 4B/row). */
	userAgent: t.Union([t.String(), t.Null()]),
	occurredAt: t.Date(),
});

export const AuthEventsResponseSchema = t.Object({
	data: t.Array(AuthEventEntrySchema),
	total: t.Number(),
	hasMore: t.Boolean(),
});

export const AuthEventsQuerySchema = t.Object({
	userId: t.Optional(t.String()),
	event: t.Optional(t.Union(AuthEventLiterals)),
	from: t.Optional(t.Date()),
	to: t.Optional(t.Date()),
	limit: t.Optional(t.Number({ minimum: 1, maximum: 200 })),
	/** Cursor: rows with id < before (pagination backwards in time). */
	before: t.Optional(t.Number()),
});

// ── Live sessions (Better Auth session table, not expired) ─────────────

export const LiveSessionSchema = t.Object({
	id: t.String(),
	userId: t.String(),
	userEmail: t.Union([t.String(), t.Null()]),
	ipAddress: t.Union([t.String(), t.Null()]),
	userAgent: t.Union([t.String(), t.Null()]),
	createdAt: t.Date(),
	expiresAt: t.Date(),
});

export const LiveSessionsResponseSchema = t.Object({
	data: t.Array(LiveSessionSchema),
	total: t.Number(),
});

// ── Presence (in-memory snapshot of SSE connections) ───────────────────

export const PresenceEntrySchema = t.Object({
	userId: t.String(),
	email: t.Union([t.String(), t.Null()]),
	companies: t.Array(t.String()),
	since: t.Date(),
	connections: t.Number(),
});

export const PresenceResponseSchema = t.Object({
	data: t.Array(PresenceEntrySchema),
	total: t.Number(),
});
