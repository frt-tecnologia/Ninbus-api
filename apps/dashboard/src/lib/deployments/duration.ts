/** How long a deployment took: per device and as a whole. */
import type { EnrichedDeployment, TargetDeploymentStatus } from '@/types/domain';

const seconds = (from?: number | null, to?: number | null): number | undefined =>
	from && to ? Math.max(0, Math.round((to - from) / 1000)) : undefined;

/** 45 → "45s", 272 → "4min 32s", 18272 → "5h 04min", 183600 → "2d 3h". */
export function formatDuration(total: number | null | undefined): string {
	if (total == null) return '—';
	if (total < 60) return `${total}s`;
	const two = (n: number) => String(n).padStart(2, '0');
	if (total < 3600) return `${Math.floor(total / 60)}min ${two(total % 60)}s`;
	const hours = Math.floor(total / 3600);
	if (hours < 24) return `${hours}h ${two(Math.floor((total % 3600) / 60))}min`;
	return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const closed = (t: TargetDeploymentStatus) => t.outcome === 'installed' || t.outcome === 'failed';

/** Only devices that installed or failed have a duration. */
export function deviceTiming(
	t: TargetDeploymentStatus,
	sentAt?: number,
): { updateSeconds?: number; sinceSentSeconds?: number } {
	if (!closed(t)) return {};
	return {
		updateSeconds: seconds(t.action?.startedAt, t.action?.finishedAt),
		sinceSentSeconds: seconds(sentAt, t.action?.finishedAt),
	};
}

/**
 * From sending until the last device ended (or until the cancellation).
 * null when any device's end is unknown: a partial total would be wrong.
 */
export function deploymentTiming(
	deployment: Pick<EnrichedDeployment, 'createdAt' | 'canceledAt'>,
	targets: TargetDeploymentStatus[],
	now = Date.now(),
): { seconds: number; running: boolean } | null {
	const { createdAt, canceledAt } = deployment;
	if (!createdAt || targets.length === 0) return null;
	const result = (end: number, running: boolean) => ({
		seconds: seconds(createdAt, end) ?? 0,
		running,
	});
	if (canceledAt) return result(canceledAt, false);
	if (targets.some((t) => t.outcome === 'pending' || t.outcome === 'in_progress'))
		return result(now, true);
	const ends = targets.filter((t) => t.outcome !== 'canceled').map((t) => t.action?.finishedAt);
	if (ends.length === 0 || ends.some((end) => !end)) return null;
	return result(Math.max(...(ends as number[])), false);
}
