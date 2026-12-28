/**
 * Category files — PATCH /categories/:id/artifacts and `categoryId` on GET /artifacts.
 * Groups are app-side only: hawkBit is faked for the GETs and must never be called by PATCH.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { env } from '@common/config/env';
import { hawkbitSoftwareModules } from '@common/hawkbit/client';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app';
import { db } from '../src/common/db';
import {
	artifacts,
	categories,
	categoryArtifacts,
	companies,
	companyMembers,
	companyRolePolicies,
	user,
} from '../src/common/db/schema';
import { cleanAll } from './test-helpers';

const app = createApp();
const stamp = Date.now();
const FREE = 881001;
const SECOND = 881002;
const THIRD = 881003;
const FOREIGN = 881900;
const OWN = [FREE, SECOND, THIRD];

let companyId: string;
let otherCompanyId: string;
let catA: string;
let catB: string;
let foreignCat: string;
let operator: string;
let observer: string;
let outsider: string;

const realHawkbit = { ...hawkbitSoftwareModules };
const realFetch = globalThis.fetch;
const realEnabled = env.HAWKBIT_ENABLED;
let hawkbitCalls = 0;

const fakeModule = (id: number) => ({ id, name: `sm-${id}`, version: '1.0', type: 'os' });

async function signUp(name: string): Promise<{ cookie: string; id: string }> {
	const email = `catart-${name}-${stamp}@example.com`;
	const post = (path: string, body: unknown) =>
		app.handle(
			new Request(`http://localhost/api/auth/${path}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			}),
		);
	const password = 'TestPassword123!';
	await post('sign-up/email', { email, password, name });
	const res = await post('sign-in/email', { email, password });
	const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
	return { cookie: res.headers.get('set-cookie') || '', id: row!.id };
}

async function call(method: string, path: string, body?: unknown, cookie = operator) {
	const res = await app.handle(
		new Request(`http://localhost/api/companies/${path}`, {
			method,
			headers: { 'Content-Type': 'application/json', Cookie: cookie },
			body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
		}),
	);
	return { status: res.status, body: (await res.json()) as any };
}

const patch = (cat: string, body: unknown, cookie = operator, company = companyId) =>
	call('PATCH', `${company}/categories/${cat}/artifacts`, body, cookie);

/** `{ artifactId: categoryId }` as the app sees it in GET /artifacts/. */
async function groups(cookie = operator): Promise<Record<number, string | null>> {
	const res = await call('GET', `${companyId}/artifacts/`, undefined, cookie);
	expect(res.status).toBe(200);
	return Object.fromEntries(res.body.data.map((a: any) => [a.id, a.categoryId]));
}

const rowsOf = (artifactId: number) =>
	db.select().from(categoryArtifacts).where(eq(categoryArtifacts.artifactId, artifactId));

beforeAll(async () => {
	const [op, obs, out] = [await signUp('op'), await signUp('obs'), await signUp('out')];
	operator = op.cookie;
	observer = obs.cookie;
	outsider = out.cookie;
	const created = await db
		.insert(companies)
		.values([
			{ name: 'Cat Files', slug: `cat-files-${stamp}` },
			{ name: 'Cat Other', slug: `cat-other-${stamp}` },
		] as any)
		.returning();
	companyId = created[0]!.id;
	otherCompanyId = created[1]!.id;
	await db.insert(companyMembers).values([
		{ companyId, userId: op.id, role: 'operator' },
		{ companyId, userId: obs.id, role: 'observer' },
	] as any);

	env.HAWKBIT_ENABLED = true;
	Object.assign(hawkbitSoftwareModules, {
		listByIds: async (ids: number[]) => ids.map(fakeModule),
		get: async (id: number) => fakeModule(id),
		listArtifacts: async () => [],
		delete: async () => undefined,
	});
	globalThis.fetch = (async () => {
		hawkbitCalls++;
		throw new Error('unexpected network call');
	}) as any;
}, 30000);

beforeEach(async () => {
	await db.delete(categories);
	await db.delete(artifacts);
	await db.update(companies).set({ status: 'active' }).where(eq(companies.id, companyId));
	await db.delete(companyRolePolicies);
	const artifact = (company: string, id: number) => ({
		companyId: company,
		hawkbitSmId: id,
		name: `Linha ${id}`,
		artifactType: 'configuration-nfx',
	});
	await db
		.insert(artifacts)
		.values([...OWN.map((id) => artifact(companyId, id)), artifact(otherCompanyId, FOREIGN)]);
	const cats = await db
		.insert(categories)
		.values([
			{ companyId, name: 'A', type: 'custom' },
			{ companyId, name: 'B', type: 'custom' },
			{ companyId: otherCompanyId, name: 'X', type: 'custom' },
		])
		.returning();
	[catA, catB, foreignCat] = cats.map((c) => c.id) as [string, string, string];
	hawkbitCalls = 0;
}, 15000);

afterAll(async () => {
	Object.assign(hawkbitSoftwareModules, realHawkbit);
	globalThis.fetch = realFetch;
	env.HAWKBIT_ENABLED = realEnabled;
	await cleanAll();
});

describe('Category files', () => {
	it('artifacts start with categoryId null, in the list and in the detail', async () => {
		expect(await groups()).toEqual({ [FREE]: null, [SECOND]: null, [THIRD]: null });
		const detail = await call('GET', `${companyId}/artifacts/${FREE}`);
		expect(detail.body.data.categoryId).toBeNull();
	});

	it('1-2. adds two files, and repeating the call changes nothing', async () => {
		expect((await patch(catA, { add: [FREE, SECOND] })).status).toBe(200);
		expect(await groups()).toEqual({ [FREE]: catA, [SECOND]: catA, [THIRD]: null });
		expect((await call('GET', `${companyId}/artifacts/${FREE}`)).body.data.categoryId).toBe(catA);

		const before = await rowsOf(FREE);
		const again = await patch(catA, { add: [FREE, SECOND] });
		expect(again.status).toBe(200);
		expect(again.body.data).toEqual({ added: 0, removed: 0, moved: 0 });
		expect(await rowsOf(FREE)).toEqual(before);
	});

	it('3-4. file of another group without confirmation → 409 and nothing is applied', async () => {
		await patch(catA, { add: [FREE] });
		const res = await patch(catB, { add: [SECOND, FREE] });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe('ARTIFACT_IN_OTHER_CATEGORY');
		expect(await groups()).toEqual({ [FREE]: catA, [SECOND]: null, [THIRD]: null });
	});

	it('5. moveFromOtherGroups moves the file', async () => {
		await patch(catA, { add: [FREE] });
		const res = await patch(catB, { add: [SECOND, FREE], moveFromOtherGroups: true });
		expect(res.body.data).toEqual({ added: 2, removed: 0, moved: 1 });
		expect(await groups()).toEqual({ [FREE]: catB, [SECOND]: catB, [THIRD]: null });
	});

	it('6. remove ignores a file that is in another group', async () => {
		await patch(catA, { add: [FREE] });
		expect((await patch(catB, { remove: [FREE, 999999] })).status).toBe(200);
		expect((await groups())[FREE]).toBe(catA);
	});

	it('7. add and remove apply together, or not at all', async () => {
		await patch(catA, { add: [FREE] });
		expect((await patch(catA, { add: [999999], remove: [FREE] })).status).toBe(404);
		expect((await groups())[FREE]).toBe(catA);
		expect((await patch(catA, { add: [SECOND], remove: [FREE] })).status).toBe(200);
		expect(await groups()).toEqual({ [FREE]: null, [SECOND]: catA, [THIRD]: null });
	});

	it('8. deleting the group keeps the files, without group', async () => {
		await patch(catB, { add: [FREE] });
		await db.delete(categories).where(eq(categories.id, catB));
		expect(await groups()).toEqual({ [FREE]: null, [SECOND]: null, [THIRD]: null });
	});

	it('9. deleting a file clears its group link', async () => {
		const { deleteArtifact } = await import('../src/modules/artifacts/service');
		await patch(catA, { add: [FREE] });
		await deleteArtifact(companyId, FREE);
		expect(await rowsOf(FREE)).toEqual([]);
	});

	it('10. file or group of another company → 404 with its code', async () => {
		const file = await patch(catA, { add: [FREE, FOREIGN] });
		expect([file.status, file.body.code]).toEqual([404, 'ARTIFACT_NOT_FOUND']);
		const group = await patch(foreignCat, { add: [FREE] });
		expect([group.status, group.body.code]).toEqual([404, 'CATEGORY_NOT_FOUND']);
		expect((await groups())[FREE]).toBeNull();
	});

	it('11. without groups.manage → 403, but categoryId is still visible', async () => {
		await patch(catA, { add: [FREE] });
		const res = await patch(catA, { remove: [FREE] }, observer);
		expect([res.status, res.body.code]).toEqual([403, 'MISSING_CAPABILITY']);
		expect((await groups(observer))[FREE]).toBe(catA);
	});

	it('honors company overrides of groups.manage', async () => {
		await db.insert(companyRolePolicies).values([
			{ companyId, role: 'observer', overrides: { 'groups.manage': true } },
			{ companyId, role: 'operator', overrides: { 'groups.manage': false } },
		] as any);
		expect((await patch(catA, { add: [FREE] }, observer)).status).toBe(200);
		expect((await patch(catA, { add: [SECOND] }, operator)).status).toBe(403);
	});

	it('blocks non-members, no session and suspended companies', async () => {
		expect((await patch(catA, { add: [FREE] }, outsider)).status).toBe(403);
		expect((await patch(catA, { add: [FREE] }, '')).status).toBe(401);
		await db.update(companies).set({ status: 'suspended' }).where(eq(companies.id, companyId));
		expect((await patch(catA, { add: [FREE] })).status).toBe(403);
		expect(await rowsOf(FREE)).toEqual([]);
	});

	it('12. concurrent moves end in exactly one group, without 500', async () => {
		for (let i = 0; i < 10; i++) {
			const results = await Promise.all([
				patch(catA, { add: [FREE, SECOND], remove: [THIRD], moveFromOtherGroups: true }),
				patch(catB, { add: [THIRD, SECOND, FREE], moveFromOtherGroups: true }),
				patch(catA, { add: [THIRD], remove: [FREE], moveFromOtherGroups: true }),
			]);
			expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
			for (const id of OWN) expect((await rowsOf(id)).length).toBeLessThanOrEqual(1);
		}
	}, 20000);

	it('12b. concurrent unconfirmed adds: one wins, the other gets 409', async () => {
		const results = await Promise.all([patch(catA, { add: [FREE] }), patch(catB, { add: [FREE] })]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
	});

	it('13. renaming a file keeps its group and returns it', async () => {
		await patch(catA, { add: [FREE] });
		const res = await call('PATCH', `${companyId}/artifacts/${FREE}`, { name: 'Novo nome' });
		expect(res.status).toBe(200);
		expect(res.body.data.categoryId).toBe(catA);
		expect((await groups())[FREE]).toBe(catA);
	});

	it('invalid requests → 400 VALIDATION_ERROR', async () => {
		const bodies: unknown[] = [
			{},
			{ add: [], remove: [] },
			{ add: [FREE], remove: [FREE] },
			{ add: ['abc'] },
			{ add: [0] },
			{ add: [1.5] },
			{ add: [2147483648] },
			'{broken',
		];
		for (const body of bodies) {
			const res = await patch(catA, body);
			expect([res.status, res.body.code]).toEqual([400, 'VALIDATION_ERROR']);
		}
		const badPath = await patch('not-a-uuid', { add: [FREE] });
		expect([badPath.status, badPath.body.code]).toEqual([400, 'VALIDATION_ERROR']);
	});

	it('accepts 500 ids in one call', async () => {
		const ids = Array.from({ length: 500 }, (_, i) => 890000 + i);
		await db.insert(artifacts).values(
			ids.map((id) => ({
				companyId,
				hawkbitSmId: id,
				name: `Bulk ${id}`,
				artifactType: 'configuration-nfx',
			})),
		);
		const res = await patch(catA, { add: ids });
		expect([res.status, res.body.data?.added]).toEqual([200, 500]);
	});

	it('never calls hawkBit: groups exist only on the app side', async () => {
		const touched: string[] = [];
		const faked = { ...hawkbitSoftwareModules };
		for (const key of Object.keys(faked)) {
			(hawkbitSoftwareModules as any)[key] = async () => {
				touched.push(key);
				throw new Error('hawkBit must not be called');
			};
		}
		try {
			expect((await patch(catA, { add: [FREE] })).status).toBe(200);
			expect((await patch(catB, { add: [FREE], moveFromOtherGroups: true })).status).toBe(200);
			expect((await patch(catB, { remove: [FREE] })).status).toBe(200);
		} finally {
			Object.assign(hawkbitSoftwareModules, faked);
		}
		expect(touched).toEqual([]);
		expect(hawkbitCalls).toBe(0);
	});
});
