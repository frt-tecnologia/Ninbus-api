import { getAuditIp } from '@common/audit/ip';
import { withAuth } from '@common/middleware/auth-guard';
import { assignCategoriesSchema } from '@modules/devices/schemas';
import { logActivity } from '@modules/observability/activity-service';
import { Elysia, t } from 'elysia';
import * as service from './service';

const deviceParams = t.Object({
	companyId: t.String({ format: 'uuid' }),
	deviceId: t.String({ format: 'uuid' }),
});

/**
 * Device category assignment routes — N:N relationship.
 *
 * Role requirements:
 * - GET /:deviceId/categories  → viewer (read)
 * - PUT /:deviceId/categories  → operator (assign)
 */
export const deviceCategoryRoutes = withAuth(
	new Elysia({ prefix: '/api/companies/:companyId/devices' }),
)
	// GET /:deviceId/categories — List device categories
	.get(
		'/:deviceId/categories',
		async ({ params }: any) => {
			const cats = await service.getDeviceCategories(params.deviceId);
			return { data: cats, total: cats.length };
		},
		{
			auth: true,
			companyRole: 'observer',
			params: deviceParams,
			detail: { tags: ['Devices'], summary: 'List device categories' },
		},
	)

	// PUT /:deviceId/categories — Assign categories to device
	.put(
		'/:deviceId/categories',
		async ({ params, body, user, request }: any) => {
			const [device, previous] = await Promise.all([
				service.getDeviceById(params.deviceId, params.companyId),
				service.getDeviceCategories(params.deviceId),
			]);

			await service.assignCategories(params.deviceId, body.categoryIds);

			const current = await service.getDeviceCategories(params.deviceId);
			const fromIds = previous
				.map((c) => c.id)
				.sort()
				.join();
			const toIds = current
				.map((c) => c.id)
				.sort()
				.join();
			if (fromIds !== toIds) {
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'device.category_changed',
					entityType: 'device',
					entityId: params.deviceId,
					entityLabel: device?.name,
					metadata: {
						from: previous.map((c) => c.name).sort(),
						to: current.map((c) => c.name).sort(),
					},
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}
			return { message: 'Categories assigned successfully' };
		},
		{
			auth: true,
			requireCapability: 'devices.write',
			params: deviceParams,
			body: assignCategoriesSchema,
			detail: {
				tags: ['Devices'],
				summary: 'Assign categories to device',
				description:
					'Replaces all category assignments for a device (N:N). Requires operator role or above.',
			},
		},
	);
