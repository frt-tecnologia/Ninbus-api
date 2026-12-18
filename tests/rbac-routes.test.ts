/**
 * RBAC v2 enforcement on company write routes: the capability matrix (role
 * defaults + company overrides edited in the console) decides, and every
 * denial is a standard 403 with a machine-readable code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createApp } from '../src/app';
import { cleanAll } from './test-helpers';

afterAll(async () => {
	await cleanAll();
});

const app = createApp();
const stamp = Date.now();
const password = 'TestPassword123!';
const emails = {
	superAdmin: 'admin-test@ninbus.com.br',
	owner: `rbac-owner-${stamp}@example.com`,
	operator: `rbac-operator-${stamp}@example.com`,
	observer: `rbac-observer-${stamp}@example.com`,
	outsider: `rbac-outsider-${stamp}@example.com`,
};
const cookies: Record<keyof typeof emails, string> = {
	superAdmin: '',
	owner: '',
	operator: '',
	observer: '',
	outsider: '',
};
let companyId = '';
const randomUuid = () => crypto.randomUUID();

async function signUpAndIn(email: string): Promise<string> {
	await app.handle(
		new Request('http://localhost/api/auth/sign-up/email', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email, password, name: email.split('@')[0] }),
		}),
	);
	const signIn = await app.handle(
		new Request('http://localhost/api/auth/sign-in/email', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email, password }),
		}),
	);
	return signIn.headers.get('set-cookie') || '';
}

function call(method: string, path: string, cookie: string, body?: unknown) {
	return app.handle(
		new Request(`http://localhost${path}`, {
			method,
			headers: { 'Content-Type': 'application/json', Cookie: cookie },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
}

const setPolicy = (role: string, overrides: Record<string, boolean>) =>
	call('PUT', `/api/admin/companies/${companyId}/role-policies`, cookies.superAdmin, {
		role,
		overrides,
	});

beforeAll(async () => {
	for (const key of Object.keys(emails) as (keyof typeof emails)[]) {
		cookies[key] = await signUpAndIn(emails[key]);
	}
	const created = await call('POST', '/api/companies', cookies.superAdmin, {
		name: `RBAC Co ${stamp}`,
		ownerEmail: emails.owner,
	});
	expect(created.status).toBe(201);
	companyId = (await created.json()).data.id;
	for (const role of ['operator', 'observer'] as const) {
		const added = await call('POST', `/api/companies/${companyId}/members/`, cookies.owner, {
			email: emails[role],
			role,
		});
		expect([200, 201]).toContain(added.status);
	}
});

describe('cancel deployment (rollouts.abort, operator by default)', () => {
	it('operator passes the permission check', async () => {
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999`,
			cookies.operator,
		);
		expect(res.status).not.toBe(403);
	});

	it('observer gets 403 MISSING_CAPABILITY with a readable message', async () => {
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999`,
			cookies.observer,
		);
		expect(res.status).toBe(403);
		const body = await res.json();
		expect(body).toMatchObject({
			error: 'Forbidden',
			code: 'MISSING_CAPABILITY',
			capability: 'rollouts.abort',
			role: 'observer',
			requiredRole: 'operator',
		});
		expect(body.message).toContain('Observador');
		expect(body.message).toContain('cancelar atualizações');
	});

	it('?purge=true also needs rollouts.delete (manager by default)', async () => {
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999?purge=true`,
			cookies.operator,
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			code: 'MISSING_CAPABILITY',
			capability: 'rollouts.delete',
		});
	});

	it('owner may purge', async () => {
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999?purge=true`,
			cookies.owner,
		);
		expect(res.status).not.toBe(403);
	});
});

describe('company overrides are enforced', () => {
	it('deny override blocks the operator', async () => {
		expect((await setPolicy('operator', { 'rollouts.abort': false })).status).toBe(200);
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999`,
			cookies.operator,
		);
		expect(res.status).toBe(403);
		expect((await res.json()).capability).toBe('rollouts.abort');
	});

	it('allow override grants what the role lacks', async () => {
		const before = await call(
			'DELETE',
			`/api/companies/${companyId}/devices/${randomUuid()}`,
			cookies.operator,
		);
		expect(before.status).toBe(403);
		await setPolicy('operator', { 'rollouts.abort': false, 'devices.delete': true });
		const after = await call(
			'DELETE',
			`/api/companies/${companyId}/devices/${randomUuid()}`,
			cookies.operator,
		);
		expect(after.status).not.toBe(403);
	});

	it('me/permissions reflects the overrides', async () => {
		const res = await call('GET', `/api/companies/${companyId}/me/permissions`, cookies.operator);
		expect(res.status).toBe(200);
		const { data } = await res.json();
		expect(data.role).toBe('operator');
		expect(data.roleLabel).toBe('Operador');
		expect(data.permissions).toContain('devices.delete');
		expect(data.permissions).not.toContain('rollouts.abort');
		expect(data.capabilities).toHaveLength(13);
		await setPolicy('operator', {});
	});
});

describe('other denials', () => {
	it('non-member gets 403 NOT_MEMBER', async () => {
		const res = await call(
			'DELETE',
			`/api/companies/${companyId}/deployments/999999`,
			cookies.outsider,
		);
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe('NOT_MEMBER');
		const perms = await call('GET', `/api/companies/${companyId}/me/permissions`, cookies.outsider);
		expect(perms.status).toBe(403);
	});

	it('role-only routes (reads) answer 403 NOT_MEMBER too', async () => {
		const res = await call('GET', `/api/companies/${companyId}/deployments`, cookies.outsider);
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe('NOT_MEMBER');
	});

	it('operator manages groups (groups.manage), observer cannot', async () => {
		const op = await call(
			'DELETE',
			`/api/companies/${companyId}/categories/${randomUuid()}`,
			cookies.operator,
		);
		expect(op.status).not.toBe(403);
		const ob = await call(
			'DELETE',
			`/api/companies/${companyId}/categories/${randomUuid()}`,
			cookies.observer,
		);
		expect(ob.status).toBe(403);
		expect((await ob.json()).capability).toBe('groups.manage');
	});

	it('members.manage stays with manager/owner', async () => {
		const res = await call('POST', `/api/companies/${companyId}/members/`, cookies.operator, {
			email: `nobody-${stamp}@example.com`,
			role: 'observer',
		});
		expect(res.status).toBe(403);
		expect((await res.json()).capability).toBe('members.manage');
	});

	it('super admin bypasses and sees every capability', async () => {
		const res = await call('GET', `/api/companies/${companyId}/me/permissions`, cookies.superAdmin);
		const { data } = await res.json();
		expect(data.superAdmin).toBe(true);
		expect(data.permissions).toHaveLength(13);
	});
});
