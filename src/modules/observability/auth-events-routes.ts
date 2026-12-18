/**
 * Auth-events / presence routes (plan F5) — super admin only.
 *
 * Split from index.ts when it crossed the 250-line limit (project pattern:
 * CRUD/aggregate routes stay in index.ts, same-domain operations get a
 * dedicated file sharing the /api/admin prefix and the auth guard).
 */
import { withAuth } from '@common/middleware/auth-guard';
import { sseEmitter } from '@common/sse/emitter';
import { listAuthEvents } from '@modules/observability/auth-events-service';
import {
	AuthEventsQuerySchema,
	AuthEventsResponseSchema,
	ErrorResponseSchema,
	LiveSessionsResponseSchema,
	PresenceResponseSchema,
} from '@modules/observability/schemas';
import { listLiveSessions } from '@modules/observability/sessions-service';
import { Elysia, t } from 'elysia';

export const authEventsRoutes = withAuth(new Elysia({ prefix: '/api/admin' }))

	// GET /auth-events — Login/logout/SSE presence stream (tier 2)
	.get(
		'/auth-events',
		async ({ query }) => {
			const { rows, hasMore } = await listAuthEvents({
				userId: query.userId,
				event: query.event as any,
				from: query.from,
				to: query.to,
				limit: query.limit,
				before: query.before,
			});
			return { data: rows, total: rows.length, hasMore };
		},
		{
			auth: true,
			superAdmin: true,
			query: AuthEventsQuerySchema,
			detail: {
				tags: ['Observability'],
				summary: 'Auth events feed (super admin)',
				description:
					'Tier-2 audit stream: login, logout and SSE presence events with ' +
					'user email, IP and decoded user agent. Cursor-paginated via `before`. ' +
					'Newest-first. Retention is DROP-partition based (default 60d).',
			},
			response: {
				200: AuthEventsResponseSchema,
				403: ErrorResponseSchema,
			},
		},
	)

	// GET /users/:userId/sessions — LIVE sessions of one user (Better Auth)
	.get(
		'/users/:userId/sessions',
		async ({ params }) => {
			const rows = await listLiveSessions(params.userId);
			return { data: rows, total: rows.length };
		},
		{
			auth: true,
			superAdmin: true,
			params: t.Object({ userId: t.String() }),
			detail: {
				tags: ['Observability'],
				summary: 'Live sessions of a user (super admin)',
				description:
					'Active (not expired) Better Auth sessions of a user with IP, UA and ' +
					'expiry. Zero new storage — reads the session table as-is.',
			},
			response: {
				200: LiveSessionsResponseSchema,
				403: ErrorResponseSchema,
			},
		},
	)

	// GET /presence — Who is connected to SSE RIGHT NOW (in-memory)
	.get(
		'/presence',
		async () => {
			const data = sseEmitter.getPresenceSnapshot();
			return { data, total: data.length };
		},
		{
			auth: true,
			superAdmin: true,
			detail: {
				tags: ['Observability'],
				summary: 'Live SSE presence (super admin)',
				description:
					'Users with open SSE connections RIGHT NOW: companies being watched, ' +
					'connected since, connection count. Derived from the emitter in-memory ' +
					'map — zero storage. Historical trail: auth_events sse_open/sse_close.',
			},
			response: {
				200: PresenceResponseSchema,
				403: ErrorResponseSchema,
			},
		},
	);
