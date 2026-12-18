/**
 * Deployment error classes.
 *
 * Lives in a neutral module so BOTH `service.ts` and `delete.ts` can import it
 * without creating a circular dependency (service imports from delete, so
 * delete cannot import from service).
 *
 * CRITICAL: ownership checks (`requireDeploymentOwnership`) MUST throw this
 * typed error — NOT a plain `Error`. Route handlers test
 * `instanceof DeploymentNotFoundError` to return a correct 404. A plain Error
 * is not recognized and falls through to the catch-all → misleading 503
 * "Service Unavailable" instead of an honest 404 "not found".
 */
import { HawkbitApiError } from '@common/hawkbit/http';
import { describeOtaDiagnostic, type OtaDiagnostic } from '@common/types/ota-diagnostics';

export class DeploymentNotFoundError extends Error {
	constructor(message = 'Deployment not found') {
		super(message);
		this.name = 'DeploymentNotFoundError';
	}
}

/** A target the device is executing (see ./in-flight). */
export interface BusyTarget {
	targetId: string;
	/** Nominal serial to show people; targetId is the hawkBit HEX. */
	serialDisplay?: string;
	actionId: number;
	status: string;
	/** Why the target is busy (stable code; clients localize it). */
	diagnostic?: OtaDiagnostic;
}

/**
 * Thrown when a new deployment would force-close an action a device is
 * executing. Routes answer 409 with `busyTargets`; the client may retry
 * with `supersede: true` after the user confirms.
 */
export class DeploymentTargetBusyError extends Error {
	readonly code = 'TARGET_BUSY';
	constructor(public readonly busyTargets: BusyTarget[]) {
		super(
			busyTargets.length === 1
				? `O dispositivo ${busyTargets[0]!.serialDisplay ?? busyTargets[0]!.targetId} está aplicando uma atualização (ação #${busyTargets[0]!.actionId}${busyTargets[0]!.diagnostic ? `: ${describeOtaDiagnostic(busyTargets[0]!.diagnostic)}` : ''}). Aguarde terminar ou reenvie com supersede=true para substituí-la.`
				: `${busyTargets.length} dispositivos estão aplicando uma atualização. Aguarde terminar ou reenvie com supersede=true para substituí-las.`,
		);
		this.name = 'DeploymentTargetBusyError';
	}
}

/** HTTP status text for a status code (for ErrorResponse bodies). */
function statusText(status: number): string {
	switch (status) {
		case 404:
			return 'Not Found';
		case 502:
			return 'Bad Gateway';
		default:
			return 'Service Unavailable';
	}
}

/**
 * Map a deployment-route error to an HTTP response shape `{ status, error, message }`.
 *
 * Replaces the old catch-all that returned 503 for EVERYTHING. That masked a
 * clear 404 ("Deployment #N not found in this company", thrown by
 * `requireDeploymentOwnership`) as a misleading "hawkBit is currently
 * unavailable" — making a local-DB ownership miss look like a hawkBit outage.
 *
 * Classification:
 *  - DeploymentNotFoundError         → 404 (not registered for this company)
 *  - HawkbitApiError .status === 404 → 404 (DS orphaned / gone in hawkBit)
 *  - HawkbitApiError .status === 401 → 502 (hawkBit auth misconfigured)
 *  - HawkbitApiError .status 408/503 → 503 (hawkBit down / unreachable / timeout)
 *  - HawkbitApiError other           → 502 (surfaced with the real status)
 *  - anything else                   → 503 (safe fallback, message preserved)
 */
export function classifyDeploymentError(error: unknown): {
	status: number;
	error: string;
	message: string;
} {
	if (error instanceof DeploymentNotFoundError) {
		return { status: 404, error: 'Not Found', message: error.message };
	}
	if (error instanceof HawkbitApiError) {
		if (error.status === 404) {
			return { status: 404, error: 'Not Found', message: 'Deployment not found in hawkBit' };
		}
		if (error.status === 401) {
			return { status: 502, error: 'Bad Gateway', message: 'hawkBit authentication failed' };
		}
		if (error.status === 408 || error.status === 503) {
			return {
				status: 503,
				error: 'Service Unavailable',
				message: 'hawkBit is currently unavailable',
			};
		}
		return { status: 502, error: 'Bad Gateway', message: `hawkBit error (${error.status})` };
	}
	const msg = error instanceof Error ? error.message : String(error);
	return { status: 503, error: statusText(503), message: msg || 'Deployment service unavailable' };
}
