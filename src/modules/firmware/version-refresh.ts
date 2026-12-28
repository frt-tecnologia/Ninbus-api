/**
 * On-demand firmware version refresh — pulls DDI-reported versions from
 * hawkBit target attributes for devices whose local version is stale
 * relative to the latest factory release (or never reported).
 *
 * Why on-demand: the background sync (devices/firmware-sync.ts) only pulls
 * attributes for devices with `hawkbitUpdateStatus='pending'`, inside the
 * short post-deploy settle window, or with a NULL version. A report that
 * arrives later than that (device offline after the install, API restarted)
 * has no background path to catch up — reads must refresh it.
 *
 * Cost control: rate-limited to one pull per device per minute (in-memory),
 * CAPPED at REFRESH_MAX_PER_CALL pulls per request (50k-fleet bench: the
 * uncapped first call after a publish with the whole fleet outdated would
 * pull attributes for every device — minutes of hawkBit fan-out), and
 * self-limiting — a device stops being eligible as soon as its reported
 * version reaches the latest release. Steady-state fleets (all up to date)
 * generate ZERO hawkBit calls; non-refreshed devices converge on subsequent
 * calls (per-device TTL) plus the background sync.
 */
import { hawkbitConfig } from '@common/config/hawkbit';
import { db } from '@common/db';
import { devices } from '@common/db/schema';
import { hawkbitTargets } from '@common/hawkbit/client';
import { extractFirmwareVersions } from '@modules/devices/firmware-sync';
import { eq } from 'drizzle-orm';
import { getLatestRelease } from './catalog';
import { compareVersions } from './versioning';

/** Per-device rate limit for on-demand attribute pulls (ms). */
const REFRESH_TTL_MS = 60_000;
const REFRESH_CONCURRENCY = 10;
/** Max attribute pulls per request (see header comment). */
export const REFRESH_MAX_PER_CALL = 100;
const lastAttributePullAt = new Map<string, number>();

export interface RefreshCandidate {
	id?: string | null;
	hawkbitTargetId?: string | null;
	firmwareVersion: string | null;
	controllerFirmwareVersion?: string | null;
}

/**
 * Pure candidate selection (exported for unit tests): linked devices whose
 * version is below the latest release, TTL-expired, capped at maxPerCall.
 */
export function selectRefreshCandidates<T extends RefreshCandidate>(
	rows: T[],
	latestVersion: string | null,
	nowMs: number,
	lastPullAt: Map<string, number>,
	maxPerCall: number = REFRESH_MAX_PER_CALL,
): T[] {
	const eligible: T[] = [];
	for (const r of rows) {
		if (eligible.length >= maxPerCall) break;
		if (!r.id || !r.hawkbitTargetId) continue;
		if (
			latestVersion &&
			r.firmwareVersion &&
			compareVersions(r.firmwareVersion, latestVersion) >= 0
		) {
			continue;
		}
		if (nowMs - (lastPullAt.get(r.id) ?? 0) < REFRESH_TTL_MS) continue;
		eligible.push(r);
	}
	return eligible;
}

/** Max time a read endpoint waits for the refresh before answering (ms). */
const READ_REFRESH_BUDGET_MS = 2_000;

/**
 * Refresh for the company device LIST: stale rows only, waiting at most
 * READ_REFRESH_BUDGET_MS. A slow hawkBit never blocks the response — pending
 * pulls finish in background and land in the DB for the next read.
 */
export async function refreshFirmwareForList<T extends RefreshCandidate>(rows: T[]): Promise<void> {
	if (!hawkbitConfig.enabled || rows.length === 0) return;
	await withinBudget(
		getLatestRelease('firmware-ninbus').then((latest) =>
			refreshStaleFirmwareVersions(rows, latest?.version ?? null),
		),
	);
}

/**
 * Refresh for the device DETAIL: a single device, so it is always checked
 * (per-device TTL still applies) — also covers what the catalog comparison
 * cannot see: downgrades, unpublished releases and controller-only updates.
 */
export async function refreshFirmwareForDevice<T extends RefreshCandidate>(
	device: T,
): Promise<void> {
	if (!hawkbitConfig.enabled) return;
	await withinBudget(refreshStaleFirmwareVersions([device], null));
}

async function withinBudget(work: Promise<void>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const budget = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, READ_REFRESH_BUDGET_MS);
	});
	// Best-effort: a failed refresh keeps the last known version.
	await Promise.race([work.catch(() => {}), budget]);
	clearTimeout(timer);
}

/** Mutates rows in place so callers classify with the fresh values. */
export async function refreshStaleFirmwareVersions<T extends RefreshCandidate>(
	rows: T[],
	latestVersion: string | null,
): Promise<void> {
	if (!hawkbitConfig.enabled || rows.length === 0) return;

	const eligible = selectRefreshCandidates(rows, latestVersion, Date.now(), lastAttributePullAt);

	for (let i = 0; i < eligible.length; i += REFRESH_CONCURRENCY) {
		const batch = eligible.slice(i, i + REFRESH_CONCURRENCY);
		await Promise.all(
			batch.map(async (device) => {
				// Mark BEFORE fetching so a slow/failed fetch does not retry-storm.
				lastAttributePullAt.set(device.id!, Date.now());
				try {
					const attributes = await hawkbitTargets.getAttributes(device.hawkbitTargetId!);
					const versions = extractFirmwareVersions(attributes);
					if (!versions) return;
					if (
						versions.firmwareVersion === device.firmwareVersion &&
						versions.controllerFirmwareVersion === (device.controllerFirmwareVersion ?? null)
					) {
						return;
					}
					await db
						.update(devices)
						.set({ ...versions, updatedAt: new Date() })
						.where(eq(devices.id, device.id!));
					device.firmwareVersion = versions.firmwareVersion;
					device.controllerFirmwareVersion = versions.controllerFirmwareVersion;
				} catch {
					// Best-effort: a failed pull keeps the last known version.
				}
			}),
		);
	}
}
