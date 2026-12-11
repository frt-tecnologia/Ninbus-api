/**
 * Observability retention settings — super-admin endpoints (plan F2).
 *
 *   GET /api/admin/settings/observability — effective state of the 3 keys
 *   PUT /api/admin/settings/observability — password re-confirmation required
 *
 * The PUT is guarded like a destructive action: verifyPassword (Better Auth
 * hash check, NO new session), 5 failed attempts / 15 min per user (429),
 * 401 BEFORE any write, range validation, upsert with updated_by, and the
 * change itself is audited (settings.updated) — without that, log deletion
 * would be invisible. The password is never logged nor persisted.
 */
import { getAuditIp } from '@common/audit/ip';
import { db } from '@common/db';
import { account } from '@common/db/schema';
import { withAuth } from '@common/middleware/auth-guard';
import { ErrorResponseSchema } from '@common/schemas';
import {
	getSettingStateFresh,
	isValidSettingValue,
	setSettingOverride,
	settingRangeMessage,
} from '@common/settings/runtime-settings';
import { logActivity } from '@modules/observability/activity-service';
import {
	OBSERVABILITY_SETTINGS,
	type ObservabilitySettingView,
} from '@modules/observability/settings';
import { verifyPassword } from 'better-auth/crypto';
import { and, eq } from 'drizzle-orm';
import { Elysia } from 'elysia';
import {
	ObservabilitySettingsResponseSchema,
	UpdateObservabilitySettingsBodySchema,
} from './schemas';

// ---------------------------------------------------------------------------
// Password re-confirmation (no new session — hash check only)
// ---------------------------------------------------------------------------

/**
 * Verifies the caller's password against the Better Auth `account` hash.
 * Returns false on any mismatch/failure — never throws (route returns 401).
 */
async function verifyUserPassword(userId: string, password: string): Promise<boolean> {
	const [row] = await db
		.select({ password: account.password })
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, 'credential')))
		.catch(() => []);

	if (!row?.password) return false;
	try {
		return await verifyPassword({ hash: row.password, password });
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Brute-force guard: 5 failed attempts / 15 min per user (in-memory)
// ---------------------------------------------------------------------------

const ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const failedAttempts = new Map<string, { count: number; windowStart: number }>();

function isLockedOut(userId: string): boolean {
	const entry = failedAttempts.get(userId);
	if (!entry) return false;
	if (Date.now() - entry.windowStart > ATTEMPT_WINDOW_MS) {
		failedAttempts.delete(userId);
		return false;
	}
	return entry.count >= MAX_FAILED_ATTEMPTS;
}

function registerFailedAttempt(userId: string): void {
	const now = Date.now();
	const entry = failedAttempts.get(userId);
	if (!entry || now - entry.windowStart > ATTEMPT_WINDOW_MS) {
		failedAttempts.set(userId, { count: 1, windowStart: now });
		return;
	}
	entry.count++;
}

function clearAttempts(userId: string): void {
	failedAttempts.delete(userId);
}

/** Test hook — resets the brute-force window. */
export function __resetSettingsAttempts(): void {
	failedAttempts.clear();
}

// ---------------------------------------------------------------------------

async function buildSettingsView(): Promise<ObservabilitySettingView[]> {
	const views: ObservabilitySettingView[] = [];
	for (const def of OBSERVABILITY_SETTINGS) {
		const state = await getSettingStateFresh(def);
		views.push({
			...state,
			label: def.label,
			description: def.description,
			min: def.min,
			max: def.max,
			allowZero: def.allowZero,
		});
	}
	return views;
}

export const adminObservabilitySettingsModule = withAuth(
	new Elysia({ prefix: '/api/admin/settings/observability' }),
)

	// GET / — effective state of all retention settings
	.get('/', async () => ({ data: await buildSettingsView() }), {
		auth: true,
		superAdmin: true,
		response: {
			200: ObservabilitySettingsResponseSchema,
			403: ErrorResponseSchema,
		},
		detail: {
			tags: ['Admin'],
			summary: 'Observability retention settings (super admin)',
			description:
				'Effective retention (days) for auth_events, device_connections and activity_log ' +
				'with the source of each value: a super-admin override (platform_settings) or the ' +
				'env bootstrap default. The hourly retention job re-reads these every cycle (≤1h).',
		},
	})

	// PUT / — reconfirm password, validate ranges, upsert, audit the change
	.put(
		'/',
		async ({ body, user, request, set }) => {
			if (isLockedOut(user.id)) {
				set.status = 429;
				return {
					error: 'Too Many Requests',
					message: 'Too many failed password attempts. Try again in 15 minutes.',
				};
			}

			// 401 BEFORE any write — password is the gate for a destructive action.
			const valid = await verifyUserPassword(user.id, body.password);
			if (!valid) {
				registerFailedAttempt(user.id);
				set.status = 401;
				return { error: 'Unauthorized', message: 'Senha incorreta.' };
			}
			clearAttempts(user.id);

			const updates: { def: (typeof OBSERVABILITY_SETTINGS)[number]; value: number }[] = [];
			for (const def of OBSERVABILITY_SETTINGS) {
				const value = body.overrides[def.key];
				if (value === undefined) continue;
				if (!isValidSettingValue(def, value)) {
					set.status = 400;
					return { error: 'Bad Request', message: settingRangeMessage(def) };
				}
				updates.push({ def, value });
			}
			if (updates.length === 0) {
				set.status = 400;
				return {
					error: 'Bad Request',
					message: 'Nenhum valor fornecido. Envie ao menos uma chave para atualizar.',
				};
			}

			const before = await buildSettingsView();
			const beforeByKey = new Map(before.map((v) => [v.key, v.effective]));

			for (const { def, value } of updates) {
				await setSettingOverride(def, value, user.id);
			}

			// The audit system auditing itself — otherwise log deletion is invisible.
			for (const { def, value } of updates) {
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: null,
					action: 'settings.updated',
					entityType: 'settings',
					entityId: def.key,
					entityLabel: def.label,
					metadata: { key: def.key, from: beforeByKey.get(def.key), to: value },
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}

			return { data: await buildSettingsView() };
		},
		{
			auth: true,
			superAdmin: true,
			body: UpdateObservabilitySettingsBodySchema,
			response: {
				200: ObservabilitySettingsResponseSchema,
				400: ErrorResponseSchema,
				401: ErrorResponseSchema,
				403: ErrorResponseSchema,
				429: ErrorResponseSchema,
			},
			detail: {
				tags: ['Admin'],
				summary: 'Update retention settings (password re-confirmation)',
				description:
					'Requires the caller password (verified against the Better Auth hash — no new ' +
					'session). 5 failed attempts / 15 min → 429. Range validation per key. Every change ' +
					'is audited (settings.updated) and takes effect in the next retention cycle (≤1h).\n' +
					'Body: `{"password":"...","overrides":{"obs_auth_events_retention_days":30}}`',
			},
		},
	);
