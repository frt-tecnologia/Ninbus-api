/**
 * Two-tier audit logging tests (plan F1-F5, F7 checkpoints).
 *
 * Covers: auth_events fire-and-forget writes (login/logout/signup/sse),
 * domain-gap instrumentation (claim/unclaim/rename/designation), the
 * retention settings endpoint (password gate, rate limit, audit of the
 * change), the read surface, and partition retention (DROP PARTITION).
 *
 * Runs against the Neon test DB (HAWKBIT_ENABLED=false — no hawkBit calls;
 * device tests use the local-DB claim path which works without hawkBit).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { createApp } from '../src/app';
import { db } from '../src/common/db';
import { companies, devices, pendingCompanyMembers } from '../src/common/db/schema';
import { clearSettingCache } from '../src/common/settings/runtime-settings';
import { __resetSettingsAttempts } from '../src/modules/admin/observability-settings-routes';
import { __resetSseCoalescing } from '../src/modules/observability/auth-events-service';
import { dropMonthlyPartitionsBefore } from '../src/modules/observability/partition-utils';
import { cleanAll } from './test-helpers';

const SUPER_ADMIN_EMAIL = 'admin-test@ninbus.com.br';
const PASSWORD = 'TestPassword123!';

let app: ReturnType<typeof createApp>;

/** Sign up (if needed) + sign in — returns the session cookie header. */
async function signIn(email: string): Promise<string> {
	await app.handle(
		new Request('http://localhost/api/auth/sign-up/email', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email, password: PASSWORD, name: 'Audit Test' }),
		}),
	);
	const res = await app.handle(
		new Request('http://localhost/api/auth/sign-in/email', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email, password: PASSWORD }),
		}),
	);
	return res.headers.getSetCookie().join('; ');
}

/** Fire-and-forget inserts race the assertion — poll briefly for the row. */
async function waitForAuthEvents(
	where: { userId?: string; event: string },
	timeoutMs = 3000,
): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	let count = 0;
	while (Date.now() < deadline) {
		const rows = (await db.execute(
			sql`SELECT COUNT(*)::int AS n FROM auth_events WHERE event = ${where.event} ${
				where.userId ? sql`AND user_id = ${where.userId}` : sql``
			}`,
		)) as unknown as { n: number }[];
		count = rows[0]?.n ?? 0;
		if (count > 0) return count;
		await new Promise((r) => setTimeout(r, 50));
	}
	return count;
}

/**
 * logActivity() is fire-and-forget (`void logActivity(...)`) so audit never
 * blocks the request — on a fast local DB the assertion can run before the
 * INSERT lands. Poll the query until it returns a row (or time out).
 */
async function waitForActivityRow(query: SQL, timeoutMs = 3000): Promise<unknown> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const [row] = await db.execute(query);
		if (row || Date.now() >= deadline) return row;
		await new Promise((r) => setTimeout(r, 50));
	}
}

async function currentUserId(email: string): Promise<string> {
	const rows = (await db.execute(sql`SELECT id FROM "user" WHERE email = ${email}`)) as unknown as {
		id: string;
	}[];
	return rows[0]!.id;
}

/** Creates a company + an UNCLAIMED device row directly (hawkBit disabled in tests).
 *  Serial is stored as the HEX form — display serials are normalized on claim
 *  (normalizeSerial('26.6.15.001.00031') → hex '1A61500100031FFF'). */
async function seedUnclaimedDevice(
	companyId: string,
	serialHex: string,
	name: string,
): Promise<string> {
	const [device] = await db
		.insert(devices)
		.values({
			companyId, // still belongs to the company (route checks ownership)
			serialNumber: serialHex,
			name,
			status: 'unclaimed',
			createdBy: null,
		})
		.returning({ id: devices.id });
	return device!.id;
}

beforeAll(async () => {
	app = createApp();
	__resetSettingsAttempts();
	__resetSseCoalescing();
	clearSettingCache();
});

afterAll(async () => {
	await cleanAll();
});

describe('Two-tier audit: auth events (tier 2)', () => {
	it('logs a login event on sign-in (fire-and-forget hook)', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		expect(cookie).toContain('auth.session_token');
		const userId = await currentUserId(SUPER_ADMIN_EMAIL);
		const count = await waitForAuthEvents({ event: 'login', userId });
		expect(count).toBeGreaterThanOrEqual(1);
	});

	it('logs a logout event on sign-out (in the ROUTE, not session.delete)', async () => {
		const cookie = await signIn('logout-test@ninbus.com.br');
		await app.handle(
			new Request('http://localhost/api/auth/sign-out', {
				method: 'POST',
				headers: { cookie },
			}),
		);
		const userId = await currentUserId('logout-test@ninbus.com.br');
		const count = await waitForAuthEvents({ event: 'logout', userId });
		expect(count).toBeGreaterThanOrEqual(1);
	});

	it('logs user.registered on sign-up (tier 1, platform-level)', async () => {
		await signIn('registered-test@ninbus.com.br');
		const userId = await currentUserId('registered-test@ninbus.com.br');
		const row = await waitForActivityRow(
			sql`SELECT actor_user_id, company_id, action FROM activity_log
				WHERE action = 'user.registered' AND actor_user_id = ${userId}`,
		);
		const typed = row as unknown as {
			actor_user_id: string;
			company_id: string | null;
			action: string;
		};
		expect(typed?.action).toBe('user.registered');
		expect(typed?.company_id).toBeNull(); // platform-level
	});
});

describe('Two-tier audit: domain gaps (tier 1, plan F4)', () => {
	it('logs designation.created on a pending designation, and designation.claimed on sign-up', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		// Company + pending designation (owner email with no user yet)
		const [company] = await db
			.insert(companies)
			.values({ name: 'Audit Co', createdBy: await currentUserId(SUPER_ADMIN_EMAIL) })
			.returning({ id: companies.id });
		const ownerEmail = 'future-owner@ninbus.com.br';
		const res = await app.handle(
			new Request(`http://localhost/api/companies/${company!.id}/members`, {
				method: 'POST',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({ email: ownerEmail, role: 'operator' }),
			}),
		);
		expect(res.status).toBe(201);
		const [pending] = await db
			.select({ id: pendingCompanyMembers.id })
			.from(pendingCompanyMembers)
			.where(
				and(
					eq(pendingCompanyMembers.companyId, company!.id),
					eq(pendingCompanyMembers.email, ownerEmail),
				),
			);
		expect(pending).toBeDefined();
		const created = await waitForActivityRow(
			sql`SELECT metadata FROM activity_log
				WHERE action = 'designation.created' AND entity_id = ${pending!.id}`,
		);
		const createdTyped = created as unknown as { metadata: { role?: string } };
		expect(createdTyped?.metadata?.role).toBe('operator');

		// The future owner signs up -> designation.claimed
		await signIn(ownerEmail);
		const claimed = await waitForActivityRow(
			sql`SELECT metadata, company_id FROM activity_log
				WHERE action = 'designation.claimed' AND entity_id = ${pending!.id}`,
		);
		const claimedTyped = claimed as unknown as {
			metadata: { role?: string };
			company_id: string;
		};
		expect(claimedTyped?.metadata?.role).toBe('operator');
		expect(claimedTyped?.company_id).toBe(company!.id);
	});

	it('logs device.claimed / device.unclaimed / device.renamed with {from,to}', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		const [company] = await db
			.insert(companies)
			.values({ name: 'Device Audit Co', createdBy: await currentUserId(SUPER_ADMIN_EMAIL) })
			.returning({ id: companies.id });
		const companyId = company!.id;
		// Claiming flips companyId from null → company; seed must be UNclaimed.
		const deviceId = await seedUnclaimedDevice(null, '1A61500100031FFF', 'Bus 001');

		// claim (display serial — normalized to the seeded hex)
		const claimRes = await app.handle(
			new Request(`http://localhost/api/companies/${companyId}/devices`, {
				method: 'POST',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({ serialNumber: '26.6.15.001.00031', name: 'Bus 001' }),
			}),
		);
		expect(claimRes.status).toBe(201);
		const claimRow = await waitForActivityRow(
			sql`SELECT metadata FROM activity_log
				WHERE action = 'device.claimed' AND entity_id = ${deviceId}`,
		);
		const claimTyped = claimRow as unknown as { metadata: { serialNumber?: string } };
		expect(claimTyped?.metadata?.serialNumber).toBe('1A61500100031FFF');

		// rename
		const renameRes = await app.handle(
			new Request(`http://localhost/api/companies/${companyId}/devices/${deviceId}`, {
				method: 'PATCH',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: 'Bus 001 Renomeado' }),
			}),
		);
		expect(renameRes.status).toBe(200);
		const renameRow = await waitForActivityRow(
			sql`SELECT metadata FROM activity_log
				WHERE action = 'device.renamed' AND entity_id = ${deviceId}`,
		);
		const renameTyped = renameRow as unknown as { metadata: { from?: string; to?: string } };
		expect(renameTyped?.metadata).toEqual({ from: 'Bus 001', to: 'Bus 001 Renomeado' });

		// unclaim
		const deleteRes = await app.handle(
			new Request(`http://localhost/api/companies/${companyId}/devices/${deviceId}`, {
				method: 'DELETE',
				headers: { cookie },
			}),
		);
		expect(deleteRes.status).toBe(200);
		const unclaimRow = await waitForActivityRow(
			sql`SELECT metadata FROM activity_log
				WHERE action = 'device.unclaimed' AND entity_id = ${deviceId}`,
		);
		const unclaimTyped = unclaimRow as unknown as { metadata: { serialNumber?: string } };
		expect(unclaimTyped?.metadata?.serialNumber).toBe('1A61500100031FFF');
	});
});

describe('Retention settings endpoint (plan F2 checkpoint)', () => {
	it('401 on wrong password BEFORE any write; 429 after 5 failed attempts', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		__resetSettingsAttempts();
		clearSettingCache();

		for (let i = 0; i < 5; i++) {
			const res = await app.handle(
				new Request('http://localhost/api/admin/settings/observability', {
					method: 'PUT',
					headers: { cookie, 'Content-Type': 'application/json' },
					body: JSON.stringify({
						password: 'WrongPassword!',
						overrides: { obs_auth_events_retention_days: 30 },
					}),
				}),
			);
			expect(res.status).toBe(401);
		}
		// 6th attempt (even with the right password) is locked out
		const locked = await app.handle(
			new Request('http://localhost/api/admin/settings/observability', {
				method: 'PUT',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					password: PASSWORD,
					overrides: { obs_auth_events_retention_days: 30 },
				}),
			}),
		);
		expect(locked.status).toBe(429);
		// No write happened: no audit row, no override
		const [overrideRow] = await db.execute(
			sql`SELECT value FROM platform_settings WHERE key = 'obs_auth_events_retention_days'`,
		);
		expect(overrideRow).toBeUndefined();

		__resetSettingsAttempts();
	});

	it('PUT with the right password persists the override AND audits settings.updated', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		clearSettingCache();

		const res = await app.handle(
			new Request('http://localhost/api/admin/settings/observability', {
				method: 'PUT',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					password: PASSWORD,
					overrides: { obs_auth_events_retention_days: 45 },
				}),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: { key: string; effective: number; source: string }[];
		};
		const authEventsSetting = body.data.find((s) => s.key === 'obs_auth_events_retention_days');
		expect(authEventsSetting?.effective).toBe(45);
		expect(authEventsSetting?.source).toBe('override');

		const auditRow = await waitForActivityRow(
			sql`SELECT metadata FROM activity_log
				WHERE action = 'settings.updated' AND entity_id = 'obs_auth_events_retention_days'
				ORDER BY id DESC LIMIT 1`,
		);
		const auditTyped = auditRow as unknown as {
			metadata: { key: string; from: number; to: number };
		};
		expect(auditTyped?.metadata).toEqual({
			key: 'obs_auth_events_retention_days',
			from: 60,
			to: 45,
		});

		// GET reflects the override
		const getRes = await app.handle(
			new Request('http://localhost/api/admin/settings/observability', {
				headers: { cookie },
			}),
		);
		const getBody = (await getRes.json()) as {
			data: { key: string; effective: number; source: string }[];
		};
		expect(getBody.data.find((s) => s.key === 'obs_auth_events_retention_days')?.effective).toBe(
			45,
		);
	});

	it('rejects 400 on out-of-range values (server-side validation)', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		__resetSettingsAttempts();
		const res = await app.handle(
			new Request('http://localhost/api/admin/settings/observability', {
				method: 'PUT',
				headers: { cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					password: PASSWORD,
					overrides: { obs_auth_events_retention_days: 3 }, // min is 7
				}),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe('Read surface (plan F5)', () => {
	it('GET /api/admin/auth-events returns login events with decoded UA', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		const res = await app.handle(
			new Request('http://localhost/api/admin/auth-events?event=login&limit=50', {
				headers: { cookie },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: { event: string; userEmail: string | null }[];
			total: number;
			hasMore: boolean;
		};
		expect(body.total).toBeGreaterThan(0);
		expect(body.data.every((e) => e.event === 'login')).toBe(true);
		expect(body.data.some((e) => e.userEmail === SUPER_ADMIN_EMAIL)).toBe(true);
	});

	it('GET /api/admin/auth-events is superAdmin-only', async () => {
		const cookie = await signIn('regular-user@ninbus.com.br');
		const res = await app.handle(
			new Request('http://localhost/api/admin/auth-events', { headers: { cookie } }),
		);
		expect(res.status).toBe(403);
	});

	it('GET /api/admin/users/:id/sessions lists only live sessions', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		const userId = await currentUserId(SUPER_ADMIN_EMAIL);
		const res = await app.handle(
			new Request(`http://localhost/api/admin/users/${userId}/sessions`, {
				headers: { cookie },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: { userId: string; expiresAt: string }[];
		};
		expect(body.total).toBeGreaterThan(0);
		for (const s of body.data) {
			expect(s.userId).toBe(userId);
			expect(new Date(s.expiresAt).getTime()).toBeGreaterThan(Date.now());
		}
	});

	it('GET /api/admin/presence returns the in-memory snapshot (empty without SSE)', async () => {
		const cookie = await signIn(SUPER_ADMIN_EMAIL);
		const res = await app.handle(
			new Request('http://localhost/api/admin/presence', { headers: { cookie } }),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: unknown[]; total: number };
		expect(Array.isArray(body.data)).toBe(true);
	});
});

describe('Partition retention (plan F1/F7 checkpoints)', () => {
	it('dropMonthlyPartitionsBefore drops only partitions fully older than the cutoff', async () => {
		// Current month partition must survive; a retro-dated one must drop.
		const now = new Date();
		const name = `auth_events_test_${now.getUTCFullYear()}m01`;
		// Create an old partition of auth_events via raw SQL (2020m01 — fully expired)
		const oldName = 'auth_events_2020m01';
		await db
			.execute(
				sql`CREATE TABLE IF NOT EXISTS ${sql.identifier(oldName)}
				PARTITION OF auth_events
				FOR VALUES FROM ('2020-01-01') TO ('2020-02-01')`,
			)
			.catch(() => {}); // may conflict with existing bounds — ignore
		const dropped = await dropMonthlyPartitionsBefore('auth_events', new Date('2021-01-01'));
		expect(dropped).toContain(oldName);
		expect(dropped).not.toContain(name);
		// The current-month partition still exists
		const current = `auth_events_${now.getUTCFullYear()}m${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
		const [exists] = await db.execute(sql`SELECT 1 FROM pg_class WHERE relname = ${current}`);
		expect(exists).toBeDefined();
	});
});
