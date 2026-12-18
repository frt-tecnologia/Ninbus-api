/**
 * Trail helpers — shared utilities for deployment status trail resolution.
 *
 * Extracted from trail.ts to keep it under the 250-line limit. Pure logic with
 * no DB access — receives the action descriptor and fetches enriched status.
 */
import { hawkbitTargets } from '@common/hawkbit/client';
import { enrichActionStatus, getLatestProgress } from '@common/types/deployment-status-helpers';

/** Shape of the per-target action block returned by the trail endpoints. */
export interface TargetActionInfo {
	id: number;
	type: string;
	active: boolean;
	status: string;
	createdAt?: number;
	phase: string;
	progress: number | null;
	message: string;
}

/**
 * Resolve the enriched status for a single action.
 * Fetches action status history and computes phase + progress.
 *
 * Falls back to a sensible default when hawkBit has no status entries yet
 * (action just created, device hasn't polled).
 */
export async function resolveActionStatus(
	controllerId: string,
	action: { id: number; type: string; active: boolean; status: string; createdAt?: number },
): Promise<TargetActionInfo> {
	try {
		const statusList = await hawkbitTargets.getActionStatus(controllerId, action.id);
		const latest = statusList.content[0];
		if (latest) {
			const enriched = enrichActionStatus(latest);
			const progress = getLatestProgress(statusList.content);
			return {
				id: action.id,
				type: action.type,
				active: action.active,
				status: action.status,
				createdAt: action.createdAt,
				phase: enriched.phase,
				progress,
				message: enriched.displayMessage,
			};
		}
	} catch {
		// Status not available yet — fall through
	}

	return {
		id: action.id,
		type: action.type,
		active: action.active,
		status: action.status,
		createdAt: action.createdAt,
		phase: action.active ? 'assigned' : 'unknown',
		progress: null,
		message: action.status,
	};
}

// ---------------------------------------------------------------------------
// Per-device outcome of ONE deployment
// ---------------------------------------------------------------------------

/**
 * What happened to a device in this deployment. Unlike `updateStatus` (the
 * device's CURRENT overall hawkBit state, e.g. "in_sync" for any device with
 * nothing pending), this answers "did THIS deployment reach the device":
 *   installed   — the device reported success for this deployment
 *   failed      — the device reported an error
 *   canceled    — cancelled before the device installed it
 *   in_progress — the device is downloading / installing
 *   pending     — assigned, the device has not picked it up yet
 *   unknown     — no record left (e.g. hawkBit data removed, no snapshot)
 */
export type DeploymentOutcome =
	| 'installed'
	| 'failed'
	| 'canceled'
	| 'in_progress'
	| 'pending'
	| 'unknown';

interface OutcomeAction {
	id: number;
	type: string;
	active: boolean;
	status: string;
	createdAt?: number;
	phase: string;
	progress: number | null;
	message: string;
}

/** Outcome from the per-device action (snapshot or hawkBit), before cancellation. */
export function outcomeOfAction(action: OutcomeAction | null): DeploymentOutcome {
	if (!action) return 'unknown';
	switch (action.phase) {
		case 'installed':
			return 'installed';
		case 'error':
			return 'failed';
		case 'canceled':
			return 'canceled';
		case 'downloading':
		case 'downloaded':
		case 'installing':
		case 'rebooting':
			return 'in_progress';
		case 'assigned':
		case 'pending':
			return 'pending';
	}
	if (/^cancel/i.test(action.status) || action.type === 'cancel') return 'canceled';
	if (/^(error|warning)$/i.test(action.status)) return 'failed';
	return action.active ? 'pending' : 'unknown';
}

/**
 * Final outcome + the action to return, given whether the WHOLE deployment was
 * cancelled. A cancelled deployment never reports a device as anything but
 * installed, failed or canceled: devices that had not finished are canceled,
 * and when hawkBit no longer has their action (DS deleted, cleaned up) a
 * canceled action is synthesized so every client shows "canceled" rather than
 * falling back to the device's current state.
 */
export function resolveDeviceOutcome<A extends OutcomeAction>(
	action: A | null,
	deploymentCanceled: boolean,
): { outcome: DeploymentOutcome; action: A | OutcomeAction | null } {
	const outcome = outcomeOfAction(action);
	if (!deploymentCanceled || outcome === 'installed' || outcome === 'failed') {
		return { outcome, action };
	}
	return {
		outcome: 'canceled',
		action: {
			id: action?.id ?? 0,
			type: 'cancel',
			active: false,
			status: 'canceled',
			createdAt: action?.createdAt,
			phase: 'canceled',
			progress: null,
			message: 'canceled',
		},
	};
}
