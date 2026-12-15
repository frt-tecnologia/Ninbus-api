import { db } from '@common/db';
import { categories, deviceCategoryAssignments, devices } from '@common/db/schema';
import { type HawkbitTarget, hawkbitTargets } from '@common/hawkbit/client';
import { appLogger } from '@common/logger';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { syncDeviceNameToHawkbit } from './name-sync';
import { claimDevice } from './provisioning';

// ---------------------------------------------------------------------------
// Device CRUD (local DB)
// ---------------------------------------------------------------------------

export async function getCompanyDevices(companyId: string) {
	return await db
		.select()
		.from(devices)
		.where(eq(devices.companyId, companyId))
		.orderBy(desc(devices.createdAt));
}

export async function getDeviceById(deviceId: string, companyId: string) {
	const [device] = await db
		.select()
		.from(devices)
		.where(and(eq(devices.id, deviceId), eq(devices.companyId, companyId)));

	return device;
}

export async function registerDevice(data: {
	companyId: string;
	name: string;
	serialNumber: string;
	userId: string;
}) {
	return claimDevice({
		companyId: data.companyId,
		serialNumber: data.serialNumber,
		name: data.name,
		userId: data.userId,
	});
}

export async function updateDevice(
	deviceId: string,
	companyId: string,
	data: { name?: string; serialNumber?: string; description?: string | null },
): Promise<{ device: typeof devices.$inferSelect; previousName: string | null } | undefined> {
	// Snapshot the previous name BEFORE updating — device.renamed needs {from,to}.
	const [before] = await db
		.select({ name: devices.name })
		.from(devices)
		.where(and(eq(devices.id, deviceId), eq(devices.companyId, companyId)));
	if (!before) return undefined;

	const { description, ...rest } = data;
	const patch: Record<string, unknown> = { ...rest, updatedAt: new Date() };
	// PATCH semantics: null or empty string clears the description (stays NULL).
	if (description !== undefined) patch.description = description === '' ? null : description;

	const [device] = await db
		.update(devices)
		.set(patch)
		.where(and(eq(devices.id, deviceId), eq(devices.companyId, companyId)))
		.returning();

	// If the name changed, propagate to hawkBit so the deployment target list
	// stays in sync with the device list. Best-effort — never blocks the rename.
	if (data.name && device?.hawkbitTargetId) {
		await syncDeviceNameToHawkbit(device.hawkbitTargetId, data.name);
	}

	return device ? { device, previousName: before.name } : undefined;
}

export async function updateUnclaimedDevice(
	deviceId: string,
	data: { name: string },
): Promise<{ device: typeof devices.$inferSelect; previousName: string | null } | undefined> {
	const [before] = await db
		.select({ name: devices.name })
		.from(devices)
		.where(and(eq(devices.id, deviceId), isNull(devices.companyId)));
	if (!before) return undefined;

	const [device] = await db
		.update(devices)
		.set({ name: data.name, updatedAt: new Date() })
		.where(and(eq(devices.id, deviceId), isNull(devices.companyId)))
		.returning();

	if (device?.hawkbitTargetId) {
		await syncDeviceNameToHawkbit(device.hawkbitTargetId, data.name);
	}

	return device ? { device, previousName: before.name } : undefined;
}

/**
 * Remove device from company (unclaim).
 * The device stays provisioned in hawkBit — it reverts to "unclaimed" status.
 * Only a super admin can permanently deprovision via DELETE /api/devices/deprovision/:serialNumber.
 */
export async function deleteDevice(deviceId: string, companyId: string) {
	const [device] = await db
		.select()
		.from(devices)
		.where(and(eq(devices.id, deviceId), eq(devices.companyId, companyId)));

	if (!device) return;

	// Unclaim: set company to null, revert to unclaimed status
	// Device stays in local DB and hawkBit — can be re-claimed by another company
	await db
		.update(devices)
		.set({ companyId: null, status: 'unclaimed', updatedAt: new Date() })
		.where(eq(devices.id, deviceId));

	appLogger.info(
		`[DEVICES] Device ${deviceId} (${device.serialNumber}) unclaimed from company ${companyId}. ` +
			`hawkBit target ${device.hawkbitTargetId ?? 'none'} preserved.`,
	);
}

export async function updateDeviceStatus(deviceId: string, status: string) {
	await db
		.update(devices)
		.set({ status: status as any, updatedAt: new Date() })
		.where(eq(devices.id, deviceId));
}

export async function updateDeviceLastSeen(deviceId: string) {
	await db
		.update(devices)
		.set({ lastSeenAt: new Date(), updatedAt: new Date() })
		.where(eq(devices.id, deviceId));
}

// ---------------------------------------------------------------------------
// Device ↔ Category assignments (N:N)
// ---------------------------------------------------------------------------

export async function getDeviceCategories(deviceId: string) {
	return await db
		.select({
			id: categories.id,
			companyId: categories.companyId,
			name: categories.name,
			type: categories.type,
			description: categories.description,
			createdAt: categories.createdAt,
			updatedAt: categories.updatedAt,
			assignedAt: deviceCategoryAssignments.assignedAt,
		})
		.from(deviceCategoryAssignments)
		.innerJoin(categories, eq(deviceCategoryAssignments.categoryId, categories.id))
		.where(eq(deviceCategoryAssignments.deviceId, deviceId));
}

export async function assignCategories(deviceId: string, categoryIds: string[]) {
	await db
		.delete(deviceCategoryAssignments)
		.where(eq(deviceCategoryAssignments.deviceId, deviceId));

	if (categoryIds.length > 0) {
		await db.insert(deviceCategoryAssignments).values(
			categoryIds.map((categoryId) => ({
				deviceId,
				categoryId,
			})),
		);
	}
}

export async function getDeviceIdsByCategories(companyId: string, categoryIds: string[]) {
	const assignments = await db
		.select({ deviceId: deviceCategoryAssignments.deviceId })
		.from(deviceCategoryAssignments)
		.innerJoin(categories, eq(deviceCategoryAssignments.categoryId, categories.id))
		.where(
			and(
				inArray(deviceCategoryAssignments.categoryId, categoryIds),
				eq(categories.companyId, companyId),
			),
		);

	return [...new Set(assignments.map((a) => a.deviceId))];
}

export async function getHawkbitTargetIdsForCompany(companyId: string): Promise<string[]> {
	const companyDevices = await db
		.select({ hawkbitTargetId: devices.hawkbitTargetId })
		.from(devices)
		.where(and(eq(devices.companyId, companyId), eq(devices.status, 'accepted')));

	return companyDevices.map((d) => d.hawkbitTargetId).filter((id): id is string => id !== null);
}

// ---------------------------------------------------------------------------
// hawkBit integration
// ---------------------------------------------------------------------------

export async function getHawkbitTargetInfo(targetId: string): Promise<HawkbitTarget> {
	return hawkbitTargets.get(targetId);
}

export async function getHawkbitConnectionState(targetId: string) {
	try {
		const target = await hawkbitTargets.get(targetId);
		const isConnected = target.pollStatus ? !target.pollStatus.overdue : false;
		return {
			targetId: target.controllerId,
			connected: isConnected,
			lastRequestAt: target.pollStatus?.lastRequestAt ?? null,
			nextExpectedRequestAt: target.pollStatus?.nextExpectedRequestAt ?? null,
			ipAddress: target.ipAddress ?? null,
		};
	} catch (error: any) {
		if (error.status === 404) {
			return {
				targetId,
				connected: false,
				lastRequestAt: null,
				nextExpectedRequestAt: null,
				ipAddress: null,
			};
		}
		throw error;
	}
}

export async function getHawkbitTargetAttributes(targetId: string) {
	return hawkbitTargets.getAttributes(targetId);
}

export async function getHawkbitTargetActions(targetId: string) {
	const actions = await hawkbitTargets.getActions(targetId, { limit: 50, sort: 'id:DESC' });
	return actions.content;
}

export async function cancelHawkbitAction(targetId: string, actionId: number) {
	return hawkbitTargets.cancelAction(targetId, actionId, true);
}

export async function syncDeviceStatusFromHawkbit(targetId: string) {
	try {
		const target = await hawkbitTargets.get(targetId);
		const isConnected = target.pollStatus ? !target.pollStatus.overdue : false;

		return {
			updateStatus: target.updateStatus,
			connectionStatus: isConnected ? 'connected' : 'disconnected',
			lastSeen: target.pollStatus?.lastRequestAt
				? new Date(target.pollStatus.lastRequestAt).toISOString()
				: null,
		};
	} catch {
		return null;
	}
}

export { linkDevice, listUnclaimedDevices, provisionDevice } from './provisioning';
