/**
 * Artifact lock index — which of a company's deployments hold each artifact
 * (Software Module), and whether they are still active.
 *
 * Built ONCE per company and reused for every artifact of a listing. The old
 * path resolved each locked artifact separately and fetched every company
 * deployment from hawkBit one by one, so a listing cost
 * (locked artifacts × company deployments) hawkBit calls. Here it costs one
 * DB query, one batched DS fetch per 100 deployments, and one statistics call
 * per deployment that actually holds an artifact (cancelled ones need none).
 *
 * A short TTL cache absorbs app start-up bursts; every write that can change a
 * lock (deploy create / cancel / delete, artifact upload / delete) calls
 * `invalidateLockIndex`.
 */
import { db } from '@common/db';
import { deployments } from '@common/db/schema';
import { type HawkbitDistributionSet, hawkbitDistributionSets } from '@common/hawkbit/client';
import { eq } from 'drizzle-orm';

export interface LockingDeployment {
	id: number;
	name: string;
	status: 'active' | 'completed';
}

export interface LockIndex {
	/** Deployments (DS) still in hawkBit that contain this artifact. */
	blockingFor(smId: number): HawkbitDistributionSet[];
	/** Lock status for the artifact listing / detail. */
	lockStatusFor(
		smId: number,
		smLocked: boolean,
	): { lockedByDistributionSets: LockingDeployment[]; deletable: boolean };
	/** Active vs completed, with counts (for the delete flow). */
	classify(dsId: number): { isActive: boolean; total: number; done: number };
}

const TTL_MS = 15_000;
/** Max concurrent statistics calls against hawkBit while building an index. */
const STATS_CONCURRENCY = 8;

const cache = new Map<string, { at: number; index: Promise<LockIndex> }>();

/** Drop the cached index of a company (call after any lock-changing write). */
export function invalidateLockIndex(companyId: string): void {
	cache.delete(companyId);
}

/** Classify hawkBit action statistics: active (still running) vs completed. */
export function classifyDSStats(actions: Record<string, number>): {
	total: number;
	done: number;
	isActive: boolean;
} {
	const total = actions['total'] ?? 0;
	const finished = actions['FINISHED'] ?? 0;
	const error = (actions['ERROR'] ?? 0) + (actions['WARNING'] ?? 0);
	const canceled = (actions['CANCELED'] ?? 0) + (actions['CANCELING'] ?? 0);
	const done = finished + error + canceled;
	return { total, done, isActive: total > 0 && done < total };
}

async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

type LocalDeployment = { dsId: number; canceledAt: Date | null };

const loadFromDb = (companyId: string): Promise<LocalDeployment[]> =>
	db
		.select({ dsId: deployments.hawkbitDsId, canceledAt: deployments.canceledAt })
		.from(deployments)
		.where(eq(deployments.companyId, companyId));

let loadLocal = loadFromDb;

/** Test seam: replace the local deployments query (pass nothing to restore). */
export function setLockIndexLoaderForTests(
	loader?: (companyId: string) => Promise<LocalDeployment[]>,
) {
	loadLocal = loader ?? loadFromDb;
	cache.clear();
}

async function build(companyId: string): Promise<LockIndex> {
	const local = await loadLocal(companyId);
	const canceled = new Set(local.filter((r) => r.canceledAt).map((r) => r.dsId));

	const all = local.length ? await hawkbitDistributionSets.listByIds(local.map((r) => r.dsId)) : [];
	const live = all.filter((ds) => !ds.deleted && (ds.modules?.length ?? 0) > 0);

	const bySm = new Map<number, HawkbitDistributionSet[]>();
	for (const ds of live) {
		for (const m of ds.modules ?? []) {
			const list = bySm.get(m.id) ?? [];
			list.push(ds);
			bySm.set(m.id, list);
		}
	}

	// Statistics only for deployments that hold an artifact and are not known
	// to be over. A failed lookup counts as active (fail-safe: never auto-clean
	// or offer delete on a deployment whose state is unknown).
	const stats = new Map<number, { isActive: boolean; total: number; done: number }>();
	const needStats = live.filter((ds) => !canceled.has(ds.id));
	for (const ds of live) {
		if (canceled.has(ds.id)) stats.set(ds.id, { isActive: false, total: 0, done: 0 });
	}
	await mapLimit(needStats, STATS_CONCURRENCY, async (ds) => {
		try {
			const s = await hawkbitDistributionSets.getStatistics(ds.id);
			stats.set(ds.id, classifyDSStats(s.actions ?? {}));
		} catch {
			stats.set(ds.id, { isActive: true, total: 0, done: 0 });
		}
	});

	const classify = (dsId: number) => stats.get(dsId) ?? { isActive: true, total: 0, done: 0 };

	return {
		blockingFor: (smId) => bySm.get(smId) ?? [],
		classify,
		lockStatusFor(smId, smLocked) {
			if (!smLocked) return { lockedByDistributionSets: [], deletable: true };
			const holders = bySm.get(smId) ?? [];
			const lockedByDistributionSets = holders.map((ds) => ({
				id: ds.id,
				name: ds.name,
				status: classify(ds.id).isActive ? ('active' as const) : ('completed' as const),
			}));
			return {
				lockedByDistributionSets,
				deletable: !lockedByDistributionSets.some((d) => d.status === 'active'),
			};
		},
	};
}

/**
 * The company's lock index, from cache when fresh. `fresh: true` bypasses the
 * cache (the delete flow must decide on current hawkBit state).
 */
export function getLockIndex(companyId: string, opts?: { fresh?: boolean }): Promise<LockIndex> {
	const hit = cache.get(companyId);
	if (!opts?.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.index;
	const index = build(companyId);
	cache.set(companyId, { at: Date.now(), index });
	// A failed build must not stay cached.
	index.catch(() => {
		if (cache.get(companyId)?.index === index) cache.delete(companyId);
	});
	return index;
}
