/**
 * Runtime settings engine — registry-driven, DB-backed platform settings.
 *
 * Hierarchy: a row in `platform_settings` (super-admin override, editable via
 * UI) ALWAYS wins; the definition's `envDefault` is the bootstrap fallback
 * only. Same pattern as `hawkbit/system-config.ts` (hawkbit_polling_time,
 * approved in production) but generic: a new setting = ONE registry entry,
 * zero migrations, the UI renders from the registry.
 *
 * Reads are cached (TTL 30s) so hot paths cost zero queries; the retention
 * job re-reads the effective value every cycle (≤1h) so a UI change takes
 * effect without restart.
 */
import { db } from '@common/db';
import { platformSettings } from '@common/db/schema';
import { eq } from 'drizzle-orm';

const CACHE_TTL_MS = 30_000;

export interface RuntimeSettingDefinition {
	/** platform_settings key — stable, snake_case, prefixed by domain. */
	key: string;
	/** Bootstrap default from env (validated by env.ts — never process.env). */
	envDefault: number;
	min: number;
	max: number;
	/** 0 allowed? (e.g. activity_log: 0 = eternal). */
	allowZero: boolean;
	label: string;
	description: string;
}

export interface RuntimeSettingState {
	key: string;
	effective: number;
	source: 'override' | 'env-default';
	updatedBy: string | null;
	updatedAt: Date | null;
}

interface CacheEntry {
	effective: number;
	source: 'override' | 'env-default';
	expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

export function isValidSettingValue(def: RuntimeSettingDefinition, value: number): boolean {
	if (!Number.isInteger(value)) return false;
	if (def.allowZero ? value < 0 : value < def.min) return false;
	return value <= def.max;
}

/** Validation error message with the accepted range (used verbatim in 400s). */
export function settingRangeMessage(def: RuntimeSettingDefinition): string {
	const low = def.allowZero ? 0 : def.min;
	return `${def.key} must be an integer between ${low} and ${def.max}${def.allowZero ? ' (0 = disabled/eternal)' : ''}`;
}

/**
 * Effective value for a setting (override row wins, env default as bootstrap).
 * Cached for 30s — hot paths cost zero queries.
 */
export async function getSettingState(def: RuntimeSettingDefinition): Promise<RuntimeSettingState> {
	const cached = cache.get(def.key);
	if (cached && cached.expiresAt > Date.now()) {
		return {
			key: def.key,
			effective: cached.effective,
			source: cached.source,
			// Cache carries no row metadata — callers needing it bypass via fresh().
			updatedBy: null,
			updatedAt: null,
		};
	}

	const state = await getSettingStateFresh(def);
	cache.set(def.key, {
		effective: state.effective,
		source: state.source,
		expiresAt: Date.now() + CACHE_TTL_MS,
	});
	return state;
}

/** Uncached read — includes override row metadata (who/when). */
export async function getSettingStateFresh(
	def: RuntimeSettingDefinition,
): Promise<RuntimeSettingState> {
	const [row] = await db
		.select({
			value: platformSettings.value,
			updatedBy: platformSettings.updatedBy,
			updatedAt: platformSettings.updatedAt,
		})
		.from(platformSettings)
		.where(eq(platformSettings.key, def.key))
		.catch(() => []);

	if (row) {
		const value = Number(row.value);
		if (isValidSettingValue(def, value)) {
			return {
				key: def.key,
				effective: value,
				source: 'override',
				updatedBy: row.updatedBy,
				updatedAt: row.updatedAt,
			};
		}
	}

	return {
		key: def.key,
		effective: def.envDefault,
		source: 'env-default',
		updatedBy: null,
		updatedAt: null,
	};
}

/** Effective value only — convenience for jobs and hot paths. */
export async function getEffectiveSetting(def: RuntimeSettingDefinition): Promise<number> {
	return (await getSettingState(def)).effective;
}

/** Persist a super-admin override (upsert with updated_by). Invalidates cache. */
export async function setSettingOverride(
	def: RuntimeSettingDefinition,
	value: number,
	updatedBy: string,
): Promise<void> {
	await db
		.insert(platformSettings)
		.values({ key: def.key, value: String(value), updatedBy })
		.onConflictDoUpdate({
			target: platformSettings.key,
			set: { value: String(value), updatedBy, updatedAt: new Date() },
		});
	cache.delete(def.key);
}

/** Drop a cached entry. Test hook + post-upsert safety. */
export function clearSettingCache(key?: string): void {
	if (key) cache.delete(key);
	else cache.clear();
}
