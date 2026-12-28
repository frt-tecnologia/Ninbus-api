import { getAuditIp } from '@common/audit/ip';
import { withAuth } from '@common/middleware/auth-guard';
import {
	DeviceCreateResponseSchema,
	DeviceDeleteResponseSchema,
	DeviceListResponseSchema,
	DeviceResponseSchema,
	DeviceUpdateResponseSchema,
	ErrorResponseSchema,
	LinkDeviceResponseSchema,
	linkDeviceSchema,
	patchDeviceSchema,
	registerDeviceSchema,
	updateDeviceSchema,
} from '@modules/devices/schemas';
import {
	refreshFirmwareForDevice,
	refreshFirmwareForList,
} from '@modules/firmware/version-refresh';
import { logActivity } from '@modules/observability/activity-service';
import { Elysia, t } from 'elysia';
import { loadDevice } from './auth';
import * as service from './service';
import { DeviceSyncEngine } from './sync';

/** Params with companyId only */
const companyParams = t.Object({ companyId: t.String({ format: 'uuid' }) });
/** Params with companyId + deviceId */
const deviceParams = t.Object({
	companyId: t.String({ format: 'uuid' }),
	deviceId: t.String({ format: 'uuid' }),
});

/**
 * Devices Module — Ninbus device management with hawkBit integration.
 *
 * Architecture: Background sync worker keeps local DB fresh with hawkBit data.
 * List/detail read from the local DB after a bounded, best-effort refresh
 * (list: connection status + outdated firmware versions; detail: firmware version).
 *
 * Role requirements:
 * - GET /              → viewer (list devices)
 * - POST /             → operator (register/claim device)
 * - GET /:deviceId     → viewer (view details)
 * - PUT /:deviceId     → operator (update name, metadata)
 * - DELETE /:deviceId  → admin (remove device)
 * - PUT /:deviceId/link → operator (link to hawkBit)
 */
export const devicesModule = withAuth(new Elysia({ prefix: '/api/companies/:companyId/devices' }))
	// GET / — List company devices (synced before responding for freshness)
	.get(
		'/',
		async ({ params }) => {
			// Await the on-demand sync (bounded to 2s) so the FIRST GET returns fresh
			// lastSeenAt/connectionStatus instead of a stale DB snapshot. Previously
			// this was fire-and-forget, which caused the Flutter-reported 'status
			// flicker': GET 1 returned a 19-min-stale lastSeenAt, GET 2 (6s later)
			// returned the fresh value. Now both return fresh.
			const syncP = DeviceSyncEngine.syncCompanyDevices(params.companyId).catch(() => {});
			await Promise.race([syncP, new Promise((r) => setTimeout(r, 2000))]);

			const deviceList = await service.getCompanyDevices(params.companyId);
			// Pull the version the device reported after an update (bounded, rate-limited).
			await refreshFirmwareForList(deviceList);
			return { data: deviceList, total: deviceList.length };
		},
		{
			auth: true,
			companyRole: 'observer',
			params: companyParams,
			detail: { tags: ['Devices'], summary: 'List company devices' },
			response: {
				200: DeviceListResponseSchema,
				403: ErrorResponseSchema,
			},
		},
	)

	// POST / — Claim device for this company
	.post(
		'/',
		async ({ params, body, user, request, set }) => {
			const result = await service.registerDevice({
				companyId: params.companyId,
				name: body.name || body.serialNumber,
				serialNumber: body.serialNumber,
				userId: user.id,
			});
			if (!result.success) {
				if (result.error?.includes('not found')) {
					set.status = 404;
					return { error: 'Not Found', message: result.error };
				}
				if (result.error === 'Device already claimed by another company') {
					set.status = 409;
					return { error: 'Conflict', message: result.error };
				}
				if (result.error === 'Device already in this company') {
					set.status = 409;
					return { error: 'Conflict', message: result.error };
				}
			}
			set.status = 201;

			// Audit: device joined the company — change of ownership (plan F4).
			if (result.device) {
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'device.claimed',
					entityType: 'device',
					entityId: result.device.id,
					entityLabel: result.device.name,
					metadata: { serialNumber: result.device.serialNumber },
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}

			// SSE: notify connected clients that device was claimed
			try {
				const { sseEmitter } = await import('@common/sse');
				sseEmitter.emit(params.companyId, 'device.claimed', {
					deviceId: result.device?.id,
					action: 'claimed',
				});
			} catch {
				/* SSE emission failure is non-critical */
			}

			return {
				message: result.error || 'Device claimed successfully',
				data: result.device,
			};
		},
		{
			auth: true,
			requireCapability: 'devices.write',
			params: companyParams,
			body: registerDeviceSchema,
			detail: {
				tags: ['Devices'],
				summary: 'Register / claim a device for this company',
				description:
					'Claims a pre-provisioned device by serial number. Requires operator role or above. ' +
					'The device must already exist in hawkBit (provisioned at the factory).',
			},
			response: {
				201: DeviceCreateResponseSchema,
				400: ErrorResponseSchema,
				403: ErrorResponseSchema,
				409: ErrorResponseSchema,
			},
		},
	)

	// GET /:deviceId — Get device details (stale-while-revalidate from local DB)
	.get(
		'/:deviceId',
		async ({ params, set }) => {
			const result = await loadDevice(params.deviceId, params.companyId);
			if ('status' in result) {
				set.status = result.status;
				return result.body;
			}
			// Local DB row; only the firmware version is re-checked against hawkBit
			// (bounded to 2s, at most one call per device per minute).
			await refreshFirmwareForDevice(result.device);
			return { data: result.device };
		},
		{
			auth: true,
			companyRole: 'observer',
			params: deviceParams,
			detail: { tags: ['Devices'], summary: 'Get device details' },
			response: {
				200: DeviceResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
			},
		},
	)

	// PUT /:deviceId — Update device
	.put(
		'/:deviceId',
		async ({ params, body, user, request, set }) => {
			const result = await service.updateDevice(params.deviceId, params.companyId, body);
			if (!result) {
				set.status = 404;
				return { error: 'Not Found', message: 'Device not found' };
			}
			const { device, previousName } = result;
			// Audit: identification change {from,to} — only when the name really changed.
			if (body.name !== undefined && previousName !== null && previousName !== device.name) {
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'device.renamed',
					entityType: 'device',
					entityId: device.id,
					entityLabel: device.name,
					metadata: { from: previousName, to: device.name },
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}
			return { message: 'Device updated successfully', data: device };
		},
		{
			auth: true,
			requireCapability: 'devices.write',
			params: deviceParams,
			body: updateDeviceSchema,
			detail: {
				tags: ['Devices'],
				summary: 'Update device',
				description: 'Updates device metadata. Requires operator role or above.',
			},
			response: {
				200: DeviceUpdateResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
			},
		},
	)

	// PATCH /:deviceId — Partial update of editable metadata (name + description)
	.patch(
		'/:deviceId',
		async ({ params, body, user, request, set }) => {
			const result = await service.updateDevice(params.deviceId, params.companyId, body);
			if (!result) {
				set.status = 404;
				return { error: 'Not Found', message: 'Device not found' };
			}
			const { device, previousName } = result;
			// Audit: identification change {from,to} — only when the name really changed.
			if (body.name !== undefined && previousName !== null && previousName !== device.name) {
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'device.renamed',
					entityType: 'device',
					entityId: device.id,
					entityLabel: device.name,
					metadata: { from: previousName, to: device.name },
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}
			return { message: 'Device updated successfully', data: device };
		},
		{
			auth: true,
			requireCapability: 'devices.write',
			params: deviceParams,
			body: patchDeviceSchema,
			detail: {
				tags: ['Devices'],
				summary: 'Update device metadata (name and/or description)',
				description:
					'Partially updates editable device metadata. Only fields present in the body change. ' +
					'Send `description` as null or "" to clear it. Renaming triggers best-effort name-sync to hawkBit. ' +
					'Requires operator role or above.',
			},
			response: {
				200: DeviceUpdateResponseSchema,
				400: ErrorResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
			},
		},
	)

	// DELETE /:deviceId — Remove device
	.delete(
		'/:deviceId',
		async ({ params, user, request, set }) => {
			const result = await loadDevice(params.deviceId, params.companyId);
			if ('status' in result) {
				set.status = result.status;
				return result.body;
			}
			await service.deleteDevice(params.deviceId, params.companyId);

			// Audit: device left the company — undoes the claim (plan F4).
			await logActivity({
				actorUserId: user.id,
				actorEmail: user.email,
				companyId: params.companyId,
				action: 'device.unclaimed',
				entityType: 'device',
				entityId: params.deviceId,
				entityLabel: result.device.name,
				metadata: { serialNumber: result.device.serialNumber },
				ipAddress: getAuditIp(request) ?? undefined,
			});

			// SSE: notify connected clients that device was unclaimed
			try {
				const { sseEmitter } = await import('@common/sse');
				sseEmitter.emit(params.companyId, 'device.unclaimed', {
					deviceId: params.deviceId,
					action: 'unclaimed',
				});
			} catch {
				/* SSE emission failure is non-critical */
			}

			return { message: 'Device removed successfully' };
		},
		{
			auth: true,
			requireCapability: 'devices.delete',
			params: deviceParams,
			detail: {
				tags: ['Devices'],
				summary: 'Remove device',
				description:
					'Removes (unclaims) a device from the company. The device stays provisioned in hawkBit and reverts to "unclaimed" status, available for re-claim by any company. To permanently remove from hawkBit, use DELETE /api/devices/deprovision/:serialNumber (super admin only).',
			},
			response: {
				200: DeviceDeleteResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
			},
		},
	)

	// PUT /:deviceId/link — Link pending device to hawkBit (admin provides deviceKey)
	.put(
		'/:deviceId/link',
		async ({ params, body, user, request, set }) => {
			const result = await service.linkDevice(params.deviceId, params.companyId, body.deviceKey);
			if (!result.success) {
				if (result.error === 'Device not found') {
					set.status = 404;
					return { error: 'Not Found', message: result.error };
				}
				set.status = 409;
				return { error: 'Conflict', message: result.error };
			}
			// Audit: manual hawkBit link — communication infrastructure (plan F4).
			await logActivity({
				actorUserId: user.id,
				actorEmail: user.email,
				companyId: params.companyId,
				action: 'device.linked',
				entityType: 'device',
				entityId: params.deviceId,
				entityLabel: result.device?.name,
				metadata: { hawkbitTargetId: result.device?.hawkbitTargetId },
				ipAddress: getAuditIp(request) ?? undefined,
			});
			return { message: 'Device linked to hawkBit successfully', data: result.device };
		},
		{
			auth: true,
			requireCapability: 'devices.write',
			params: deviceParams,
			body: linkDeviceSchema,
			detail: {
				tags: ['Devices'],
				summary: 'Link pending device to hawkBit',
				description:
					'(Legacy) Links a pending device by providing its factory device key. ' +
					'For new deployments, use POST /api/devices/provision instead. Requires operator role or above.',
			},
			response: {
				200: LinkDeviceResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
				409: ErrorResponseSchema,
			},
		},
	);
