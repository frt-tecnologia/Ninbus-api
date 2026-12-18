import {
	CAPABILITIES,
	type Capability,
	MINIMUM_ROLE_FOR,
	normalizeRole,
	ROLE_LABELS,
} from '@common/auth/capabilities';
import { CAPABILITY_ACTIONS } from '@common/auth/forbidden';
import { isSuperAdmin, resolveCompanyPermissions, withAuth } from '@common/middleware/auth-guard';
import { ErrorResponseSchema } from '@common/schemas';
import { Elysia, t } from 'elysia';

/**
 * GET /api/companies/:companyId/me/permissions — what the caller may do here.
 *
 * Role defaults merged with the company's override policy, the same
 * resolution the write routes use. Clients hide or disable actions with it
 * instead of hardcoding roles; the server still enforces every call.
 */
export const permissionsRoutes = withAuth(
	new Elysia({ prefix: '/api/companies/:companyId/me' }),
).get(
	'/permissions',
	async ({ params, user, set }: any) => {
		let role: string;
		let granted: Set<Capability>;
		if (isSuperAdmin(user.email)) {
			role = 'owner';
			granted = new Set(CAPABILITIES);
		} else {
			const resolved = await resolveCompanyPermissions(user.id, params.companyId);
			if (!resolved) {
				set.status = 403;
				return {
					error: 'Forbidden',
					code: 'NOT_MEMBER',
					message: 'Você não é membro desta empresa.',
				};
			}
			role = resolved.role;
			granted = resolved.granted;
		}
		const normalized = normalizeRole(role);
		return {
			data: {
				role,
				roleLabel: normalized ? ROLE_LABELS[normalized] : role,
				superAdmin: isSuperAdmin(user.email),
				permissions: CAPABILITIES.filter((c) => granted.has(c)),
				capabilities: CAPABILITIES.map((capability) => ({
					capability,
					allowed: granted.has(capability),
					action: CAPABILITY_ACTIONS[capability],
					defaultMinimumRole: MINIMUM_ROLE_FOR[capability],
				})),
			},
		};
	},
	{
		auth: true,
		params: t.Object({ companyId: t.String({ format: 'uuid' }) }),
		detail: {
			tags: ['Companies'],
			summary: "Caller's effective permissions in the company",
			description:
				"Role defaults merged with the company's override policy (RBAC v2). " +
				'Use it to hide actions the user cannot perform; every write route still ' +
				'enforces the same capability and answers 403 MISSING_CAPABILITY when denied.',
		},
		response: {
			200: t.Object({
				data: t.Object({
					role: t.String(),
					roleLabel: t.String(),
					superAdmin: t.Boolean(),
					permissions: t.Array(t.String()),
					capabilities: t.Array(
						t.Object({
							capability: t.String(),
							allowed: t.Boolean(),
							action: t.String(),
							defaultMinimumRole: t.String(),
						}),
					),
				}),
			}),
			403: ErrorResponseSchema,
		},
	},
);
