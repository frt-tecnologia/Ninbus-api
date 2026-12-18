/**
 * In-flight action guard — keeps a new deployment from force-closing an
 * action the device is executing RIGHT NOW.
 *
 * Why: deploySoftwareModuleToTargets() force-closes every active action
 * before assigning the new DS. When the device is mid-apply (e.g. writing an
 * NFX configuration to the controller over CAN, ~30 s) the action dies under
 * it: the device finishes, its `closed` feedback is rejected by hawkBit
 * (action no longer active) and the firmware keeps retrying instead of
 * polling — the new deployment sits "queued" for minutes.
 *
 * Rule (pure, see isActionInFlight):
 *  - only ACTIVE UPDATE actions matter;
 *  - the device must have PICKED IT UP: action status beyond
 *    running/scheduled/wait_for_confirmation, or any retrieved/download/
 *    downloaded entry in its status history. A `running` action the device
 *    never retrieved is just queued and may be replaced freely;
 *  - the device activity must be RECENT (DEPLOY_INFLIGHT_STALE_MS, default
 *    15 min). An action abandoned by a device that went offline mid-apply
 *    must not block new deployments forever;
 *  - a device that REPORTED it is waiting for its controller (firmware
 *    diagnostic `waiting for controller: …`, Ninbus-v4 ADR 0022) has nothing
 *    in flight: no CAN write was sent and that firmware re-checks the action
 *    before writing. It may be replaced at once. An INFERRED wait (older
 *    firmware, no such re-check) keeps the staleness rule above.
 *
 * Every verdict carries the OTA diagnostic so a 409 tells WHY a target is busy.
 *
 * Activity time uses server-side clocks only (status `reportedAt`, action
 * `lastModifiedAt`). The status `timestamp` is the DEVICE-provided time and
 * Ninbus sends uptime-relative values ("1970-01-01T00:MM:SSZ"), so it is
 * never used.
 */
import { hawkbitTargets } from '@common/hawkbit/client';
import type { HawkbitAction, HawkbitActionStatus } from '@common/hawkbit/types';
import { appLogger } from '@common/logger';
import { diagnoseOtaAction, type OtaDiagnostic } from '@common/types/ota-diagnostics';

export const DEFAULT_IN_FLIGHT_STALE_MS = 15 * 60 * 1000;

/** Targets inspected concurrently (keeps hawkBit load bounded on allDevices). */
const TARGET_CONCURRENCY = 5;
/** Status entries inspected per action — the newest ones are enough. */
const HISTORY_LIMIT = 20;

/** hawkBit statuses of an action the device has NOT picked up yet. */
const NOT_PICKED_UP: ReadonlySet<string> = new Set([
	'running',
	'scheduled',
	'wait_for_confirmation',
]);
/** Status-history entries that prove the device fetched the deployment. */
const DEVICE_ACTIVITY: ReadonlySet<string> = new Set(['retrieved', 'download', 'downloaded']);

export interface InFlightAction {
	targetId: string;
	actionId: number;
	status: string;
	/** Last server-side activity (ms epoch), null when hawkBit gave none. */
	lastActivityAt: number | null;
	/** What the device is doing/stuck on, when the history tells. */
	diagnostic?: OtaDiagnostic;
}

export function inFlightStaleMs(): number {
	const raw = Number(process.env.DEPLOY_INFLIGHT_STALE_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_IN_FLIGHT_STALE_MS;
}

/** True when the action can only be closed by interrupting the device. */
export function isActionInFlight(
	action: Pick<HawkbitAction, 'active' | 'type' | 'status' | 'lastModifiedAt'>,
	history: (Pick<HawkbitActionStatus, 'type' | 'reportedAt'> & { messages?: string[] })[],
	now: number,
	staleMs: number,
): { inFlight: boolean; lastActivityAt: number | null; diagnostic?: OtaDiagnostic } {
	// `canceling` = a cancel was already requested: closing it is cleanup.
	if (!action.active || action.type !== 'update' || action.status === 'canceling') {
		return { inFlight: false, lastActivityAt: null };
	}
	const pickedUp =
		!NOT_PICKED_UP.has(action.status) || history.some((h) => DEVICE_ACTIVITY.has(h.type));
	const times = [action.lastModifiedAt, ...history.map((h) => h.reportedAt)].filter(
		(t): t is number => typeof t === 'number' && t > 0,
	);
	const lastActivityAt = times.length > 0 ? Math.max(...times) : null;
	const diagnostic = diagnoseOtaAction(history) ?? undefined;
	const extra = diagnostic ? { diagnostic } : {};
	if (!pickedUp || lastActivityAt === null) {
		// No proof the device is working on it → never block on a guess.
		return { inFlight: false, lastActivityAt, ...extra };
	}
	if (diagnostic?.code === 'waiting_controller' && diagnostic.source === 'device') {
		return { inFlight: false, lastActivityAt, ...extra };
	}
	return { inFlight: now - lastActivityAt <= staleMs, lastActivityAt, ...extra };
}

async function inspectTarget(
	targetId: string,
	now: number,
	staleMs: number,
): Promise<InFlightAction[]> {
	const actions = await hawkbitTargets.getActions(targetId, { limit: 50, sort: 'id:DESC' });
	const candidates = actions.content.filter((a) => a.active && a.type === 'update');
	const found: InFlightAction[] = [];

	for (const action of candidates) {
		const history = await hawkbitTargets.getActionStatus(targetId, action.id, {
			limit: HISTORY_LIMIT,
		});
		const verdict = isActionInFlight(action, history.content, now, staleMs);
		if (verdict.inFlight) {
			found.push({
				targetId,
				actionId: action.id,
				status: action.status,
				lastActivityAt: verdict.lastActivityAt,
				...(verdict.diagnostic ? { diagnostic: verdict.diagnostic } : {}),
			});
		}
	}
	return found;
}

/**
 * Active update actions the devices are executing, across `targetIds`.
 *
 * Fails OPEN per target: if hawkBit cannot be queried for one target the
 * guard logs and lets the deployment proceed (pre-guard behaviour) instead
 * of blocking every deployment on a transient hawkBit error.
 */
export async function findInFlightActions(
	targetIds: string[],
	opts?: { now?: number; staleMs?: number },
): Promise<InFlightAction[]> {
	const now = opts?.now ?? Date.now();
	const staleMs = opts?.staleMs ?? inFlightStaleMs();
	const result: InFlightAction[] = [];

	for (let i = 0; i < targetIds.length; i += TARGET_CONCURRENCY) {
		const batch = targetIds.slice(i, i + TARGET_CONCURRENCY);
		const settled = await Promise.allSettled(
			batch.map((targetId) => inspectTarget(targetId, now, staleMs)),
		);
		settled.forEach((outcome, idx) => {
			if (outcome.status === 'fulfilled') {
				result.push(...outcome.value);
			} else {
				appLogger.warn(
					'[DEPLOY] in-flight check failed for %s (proceeding): %s',
					batch[idx],
					outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
				);
			}
		});
	}
	return result;
}
