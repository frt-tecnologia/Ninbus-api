/**
 * Device timing in ONE deployment — when the device started working on the
 * update and when it ended, read from the hawkBit status history.
 */
import { hawkbitTargets } from '@common/hawkbit/client';
import type { HawkbitActionStatus, HawkbitPagedResponse } from '@common/hawkbit/types';
import { enrichActionStatus } from '@common/types/deployment-status-helpers';

export interface ActionTiming {
	/** Epoch ms of the device's first report (server-side assignment excluded). */
	startedAt?: number;
	/** Epoch ms of the closing report (success or error). Absent while running. */
	finishedAt?: number;
}

const OLDEST_PAGE = 50;

/** Pure: timing from status entries in hawkBit order (newest → oldest). */
export function timingFromStatuses(entries: HawkbitActionStatus[]): ActionTiming {
	const oldestFirst = [...entries].reverse();
	const first = oldestFirst.find(
		(e) => !['assigned', 'canceled'].includes(enrichActionStatus(e).phase),
	);
	const latest = entries[0];
	const closing =
		oldestFirst.find((e) => e.type === 'finished') ??
		(latest?.type === 'error' ? latest : undefined);
	return {
		...(first?.reportedAt ? { startedAt: first.reportedAt } : {}),
		...(closing?.reportedAt ? { finishedAt: closing.reportedAt } : {}),
	};
}

/**
 * Timing for an action whose newest status page is already loaded. Long
 * histories (download retries) need one extra call for the oldest entries.
 */
export async function resolveActionTiming(
	controllerId: string,
	actionId: number,
	page: HawkbitPagedResponse<HawkbitActionStatus>,
): Promise<ActionTiming> {
	const loaded = page.content.length;
	const total = page.total ?? loaded;
	if (total <= loaded) return timingFromStatuses(page.content);
	try {
		const oldest = await hawkbitTargets.getActionStatus(controllerId, actionId, {
			offset: Math.max(loaded, total - OLDEST_PAGE),
			limit: OLDEST_PAGE,
		});
		return timingFromStatuses([...page.content, ...oldest.content]);
	} catch {
		// The true start is unknown: omit it rather than report a shorter time.
		const { finishedAt } = timingFromStatuses(page.content);
		return finishedAt ? { finishedAt } : {};
	}
}

/** Best effort: {} when hawkBit is unreachable or no longer has the action. */
export async function fetchActionTiming(
	controllerId: string,
	actionId: number | null | undefined,
): Promise<ActionTiming> {
	if (!actionId) return {};
	try {
		const page = await hawkbitTargets.getActionStatus(controllerId, actionId);
		return await resolveActionTiming(controllerId, actionId, page);
	} catch {
		return {};
	}
}
