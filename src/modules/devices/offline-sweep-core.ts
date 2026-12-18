/**
 * Offline Deadline Sweep — PURE CORE (no IO).
 *
 * hawkBit flags a target overdue when now > lastRequestAt + pollingTime +
 * pollingOverdueTime. Instead of waiting for the rotating pass to reach a
 * target, each sweep tick asks hawkBit (FIQL on lastcontrollerrequestat) for
 * ONLY the targets whose last poll fell inside the window that just crossed
 * that deadline: [previous cutoff, now − polling − grace). The result size is
 * the number of devices that actually went silent in one tick — independent
 * of fleet size.
 */

export interface OverdueWindow {
	/** Inclusive lower bound (ms epoch) on lastcontrollerrequestat. */
	from: number;
	/** Exclusive upper bound (ms epoch): now − (polling + grace). */
	to: number;
}

/**
 * Window of last-poll timestamps that became overdue since the previous tick.
 * First tick (no previous cutoff) looks back one deadline span; older silent
 * devices were already judged by the rotating pass. Null when empty.
 */
export function overdueWindow(
	now: number,
	pollingSec: number,
	graceSec: number,
	prevCutoff: number | null,
): OverdueWindow | null {
	const span = (pollingSec + graceSec) * 1000;
	const to = now - span;
	const from = prevCutoff ?? to - span;
	return from < to ? { from, to } : null;
}

/** hawkBit FIQL for the window (`;` = AND). */
export function overdueQuery(window: OverdueWindow): string {
	return `lastcontrollerrequestat=ge=${window.from};lastcontrollerrequestat=lt=${window.to}`;
}

/**
 * Keep only targets hawkBit itself reports overdue: its verdict stays the single
 * source of truth (if the pushed grace and ours ever disagree, the rotating pass
 * settles it later instead of the sweep inventing an offline).
 */
export function confirmedOverdue<T extends { controllerId?: string; pollStatus?: any }>(
	targets: T[],
): T[] {
	return targets.filter((t) => !!t.controllerId && t.pollStatus?.overdue === true);
}
