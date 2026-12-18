/**
 * Deployment analytics — pure helpers behind the Atualizações KPIs and charts.
 * Every number is derived from the SAME filtered rows the table shows.
 */
import { TZ } from '@/lib/time/period';

export interface DeploymentLike {
	status?: string;
	createdAt?: number | string | null;
	statistics?: { totalTargets?: number; finished?: number; failed?: number } | null;
}

export interface DeploymentSummary {
	count: number;
	targets: number;
	done: number;
	failed: number;
	/** Deployments still waiting on devices (pending or in progress). */
	active: number;
	/** Finished share of reached devices, 0–100 (0 when nothing was targeted). */
	successRate: number;
}

export function summarize(rows: DeploymentLike[]): DeploymentSummary {
	let targets = 0;
	let done = 0;
	let failed = 0;
	let active = 0;
	for (const r of rows) {
		targets += r.statistics?.totalTargets ?? 0;
		done += r.statistics?.finished ?? 0;
		failed += r.statistics?.failed ?? 0;
		if (r.status === 'pending' || r.status === 'in_progress') active++;
	}
	return {
		count: rows.length,
		targets,
		done,
		failed,
		active,
		successRate: targets ? Math.round((done / targets) * 100) : 0,
	};
}

const DAY_MS = 86_400_000;

/** Calendar day (YYYY-MM-DD) in the platform time zone. */
export function dayKey(at: number | string | Date, tz = TZ): string {
	return new Date(at).toLocaleDateString('en-CA', { timeZone: tz });
}

function toTime(at: number | string | null | undefined): number | null {
	if (at === null || at === undefined || at === '') return null;
	const t = typeof at === 'number' ? at : Date.parse(at);
	return Number.isFinite(t) ? t : null;
}

export interface CreationBucket {
	key: string;
	label: string;
	axisLabel: string;
	value: number;
}

/**
 * Deployments created per calendar day between `from` and `to` (platform time
 * zone). Spans over 62 days switch to weekly buckets so the chart stays legible.
 */
export function creationBuckets(
	rows: DeploymentLike[],
	from: number,
	to: number,
	tz = TZ,
): CreationBucket[] {
	const days: string[] = [];
	for (let t = from; dayKey(t, tz) <= dayKey(to, tz); t += DAY_MS) {
		const k = dayKey(t, tz);
		if (days[days.length - 1] !== k) days.push(k);
		if (days.length > 400) break;
	}
	const weekly = days.length > 62;
	const fmt = (key: string, opts: Intl.DateTimeFormatOptions) =>
		new Date(`${key}T12:00:00Z`).toLocaleDateString('pt-BR', { timeZone: 'UTC', ...opts });

	const buckets: CreationBucket[] = [];
	const index = new Map<string, number>();
	for (let i = 0; i < days.length; i += weekly ? 7 : 1) {
		const start = days[i] as string;
		const end = weekly ? (days[Math.min(i + 6, days.length - 1)] as string) : start;
		const pos = buckets.length;
		for (let j = i; j < Math.min(i + (weekly ? 7 : 1), days.length); j++) {
			index.set(days[j] as string, pos);
		}
		buckets.push({
			key: start,
			label: weekly
				? `${fmt(start, { day: '2-digit', month: 'short' })} a ${fmt(end, { day: '2-digit', month: 'short' })}`
				: fmt(start, { day: '2-digit', month: 'long' }),
			axisLabel: fmt(start, { day: '2-digit', month: '2-digit' }),
			value: 0,
		});
	}
	for (const r of rows) {
		const t = toTime(r.createdAt);
		if (t === null || t < from || t > to) continue;
		const pos = index.get(dayKey(t, tz));
		if (pos !== undefined) (buckets[pos] as CreationBucket).value++;
	}
	return buckets;
}
