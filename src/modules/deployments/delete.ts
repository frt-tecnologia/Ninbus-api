/**
 * Deployment deletion — force-close actions, delete DS, cleanup local records + SSE.
 * Extracted from service.ts to keep file under 250 lines.
 */
import { db } from '@common/db';
import { deployments, devices } from '@common/db/schema';
import { hawkbitDistributionSets, hawkbitTargets } from '@common/hawkbit/client';
import { appLogger } from '@common/logger';
import { invalidateLockIndex } from '@modules/artifacts/lock-index';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { forceCloseActiveActionsForDS } from './actions';
import { DeploymentNotFoundError } from './errors';
import { freezeTargetAsCanceledIfNotInstalled, freezeTargetAsInstalled } from './snapshot';
import { fetchActionTiming } from './timing';

/** Verify that a hawkBit Distribution Set belongs to the given company. */
export async function requireDeploymentOwnership(
	companyId: string,
	hawkbitDsId: number,
): Promise<void> {
	const [local] = await db
		.select({ companyId: deployments.companyId })
		.from(deployments)
		.where(eq(deployments.hawkbitDsId, hawkbitDsId));

	if (!local || local.companyId !== companyId) {
		throw new DeploymentNotFoundError(`Deployment #${hawkbitDsId} not found in this company`);
	}
}

export interface CancelResult {
	/** False when the deployment had already been cancelled (idempotent call). */
	canceled: boolean;
	/** Devices whose open action for this deployment was closed. */
	stoppedTargets: string[];
}

/**
 * Cancel a deployment WITHOUT deleting it (DELETE /deployments/:id default).
 *
 * Closes only this Distribution Set's open actions, freezes each device's
 * outcome in the snapshot (installed stays installed), and stamps
 * `canceled_at`. The local record, the Distribution Set and its artifact are
 * kept, so the deployment stays in every list as "canceled" with its history.
 *
 * A device that already downloaded the payload may still apply it: closing the
 * action stops hawkBit from offering it, but the firmware decides whether to
 * abort an install in progress.
 */
export async function cancelDeployment(
	dsId: number,
	companyId: string,
	actorUserId?: string,
): Promise<CancelResult> {
	await requireDeploymentOwnership(companyId, dsId);

	const [local] = await db
		.select({ canceledAt: deployments.canceledAt })
		.from(deployments)
		.where(eq(deployments.hawkbitDsId, dsId));
	if (local?.canceledAt) return { canceled: false, stoppedTargets: [] };

	appLogger.info('[DEPLOY] Cancelling deployment DS #%d (kept in history)...', dsId);

	const stoppedTargets: string[] = [];
	const pageSize = 500;
	for (let offset = 0; ; offset += pageSize) {
		const page = await hawkbitDistributionSets.getAssignedTargets(dsId, {
			offset,
			limit: pageSize,
		});
		for (const target of page.content) {
			if (await closeTargetActionsForDs(target.controllerId, dsId)) {
				stoppedTargets.push(target.controllerId);
			}
		}
		if (page.content.length < pageSize) break;
	}

	// Only now mark it: if hawkBit failed above, the call can be retried.
	await db
		.update(deployments)
		.set({ canceledAt: new Date(), canceledBy: actorUserId ?? null, updatedAt: new Date() })
		.where(and(eq(deployments.hawkbitDsId, dsId), isNull(deployments.canceledAt)));
	invalidateLockIndex(companyId);

	if (stoppedTargets.length > 0) {
		try {
			await db
				.update(devices)
				.set({ hawkbitUpdateStatus: 'in_sync', updatedAt: new Date() })
				.where(inArray(devices.hawkbitTargetId, stoppedTargets));
			const { protectTargetStatuses } = await import('@modules/devices/sync-helpers');
			protectTargetStatuses(stoppedTargets, 'in_sync');
		} catch (e) {
			appLogger.warn('[DEPLOY] Could not clear local device status: %s', e);
		}
	}

	// Same event the sync engine emits when a deployment's state changes, so
	// existing clients (dashboard, mobile) update the row in place.
	try {
		const { sseEmitter, statusCoalescer } = await import('@common/sse');
		const { getDeploymentStatistics } = await import('./service');
		const stats = await getDeploymentStatistics(dsId);
		sseEmitter.emit(companyId, 'deployment.stats', {
			deploymentId: dsId,
			summary: stats.summary,
			status: stats.status,
		});
		if (stoppedTargets.length > 0) {
			// Keep the real connection state: cancelling does not take a device offline.
			const localDevices = await db
				.select({ id: devices.id, connectionStatus: devices.connectionStatus })
				.from(devices)
				.where(inArray(devices.hawkbitTargetId, stoppedTargets));
			for (const d of localDevices) {
				statusCoalescer.record(companyId, {
					id: d.id,
					s: d.connectionStatus ?? 'unknown',
					u: 'in_sync',
				});
			}
		}
	} catch {
		/* SSE failure is non-critical */
	}

	appLogger.info(
		'[DEPLOY] DS #%d cancelled; %d device action(s) closed',
		dsId,
		stoppedTargets.length,
	);
	return { canceled: true, stoppedTargets };
}

/**
 * Close this DS's open actions on one device and freeze its outcome.
 * Other deployments' actions on the same device are left untouched.
 * Returns true when an open action was closed.
 */
async function closeTargetActionsForDs(controllerId: string, dsId: number): Promise<boolean> {
	let closedAny = false;
	try {
		const actions = await hawkbitTargets.getActions(controllerId, {
			limit: 100,
			q: `distributionSet.id==${dsId}`,
		});
		for (const action of actions.content) {
			if (!action.active) continue;
			let installed = false;
			try {
				const status = await hawkbitTargets.getActionStatus(controllerId, action.id, { limit: 5 });
				installed = status.content[0]?.type === 'finished';
			} catch {
				/* best-effort: treat as not installed */
			}
			if (installed) {
				const timing = await fetchActionTiming(controllerId, action.id);
				await freezeTargetAsInstalled(dsId, controllerId, action.id, timing);
			}
			if (action.type === 'cancel') {
				await hawkbitTargets.forceQuitAction(controllerId, action.id);
			} else {
				await hawkbitTargets.cancelAction(controllerId, action.id, true);
			}
			if (!installed) {
				await freezeTargetAsCanceledIfNotInstalled(dsId, controllerId, action.id);
			}
			closedAny = true;
		}
	} catch (e) {
		appLogger.warn(
			'[DEPLOY] Could not cancel DS #%d action for target %s: %s',
			dsId,
			controllerId,
			e instanceof Error ? e.message : String(e),
		);
		throw e;
	}
	return closedAny;
}

/**
 * Permanently delete a deployment (DELETE /deployments/:id?purge=true):
 * verify ownership, then stop + delete the DS + delete the local record.
 */
export async function deleteDeployment(dsId: number, companyId: string): Promise<void> {
	await requireDeploymentOwnership(companyId, dsId);

	appLogger.info('[DEPLOY] Deleting deployment DS #%d...', dsId);

	// Step 1: Collect target IDs before force-closing
	let targetControllerIds: string[] = [];
	try {
		const targets = await hawkbitDistributionSets.getAssignedTargets(dsId, { limit: 500 });
		targetControllerIds = targets.content.map((t) => t.controllerId);
		appLogger.info('[DEPLOY] DS #%d has %d assigned targets', dsId, targetControllerIds.length);
	} catch (e) {
		appLogger.warn('[DEPLOY] Could not list targets for DS #%d: %s', dsId, e);
	}

	// Step 2: Force-close ALL active actions for every target in this DS
	if (targetControllerIds.length > 0) {
		await forceCloseActiveActionsForDS(dsId);
	}

	// Step 3: Delete the DS from hawkBit
	await hawkbitDistributionSets.delete(dsId);
	appLogger.info('[DEPLOY] DS #%d deleted from hawkBit', dsId);

	// Step 4: Delete local record
	await db.delete(deployments).where(eq(deployments.hawkbitDsId, dsId));
	invalidateLockIndex(companyId);

	// Step 5: Clear local device status for affected targets
	if (targetControllerIds.length > 0) {
		try {
			await db
				.update(devices)
				.set({ hawkbitUpdateStatus: 'in_sync', updatedAt: new Date() })
				.where(inArray(devices.hawkbitTargetId, targetControllerIds));
			appLogger.info(
				'[DEPLOY] Cleared pending status for %d local devices',
				targetControllerIds.length,
			);

			const { protectTargetStatuses } = await import('@modules/devices/sync-helpers');
			protectTargetStatuses(targetControllerIds, 'in_sync');
		} catch (e) {
			appLogger.warn('[DEPLOY] Could not clear local device status: %s', e);
		}
	}

	// Step 6: Emit SSE events so frontend updates immediately
	if (targetControllerIds.length > 0) {
		try {
			const { sseEmitter, statusCoalescer } = await import('@common/sse');
			sseEmitter.emit(companyId, 'deployment.deleted', {
				deploymentId: dsId,
				timestamp: new Date().toISOString(),
			});
			const localDevices = await db
				.select({ id: devices.id, hawkbitTargetId: devices.hawkbitTargetId })
				.from(devices)
				.where(inArray(devices.hawkbitTargetId, targetControllerIds));
			for (const d of localDevices) {
				statusCoalescer.record(companyId, {
					id: d.id,
					s: 'disconnected',
					u: 'in_sync',
					t: null,
				});
			}
		} catch {
			/* SSE failure is non-critical */
		}
	}

	appLogger.info('[DEPLOY] Deployment DS #%d fully deleted and cleaned up', dsId);
}
