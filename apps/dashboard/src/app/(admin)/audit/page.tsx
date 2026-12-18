'use client';
/**
 * Atividade — platform-wide audit trail.
 *
 * Top: the year heat map (server-side per-day GROUP BY, /admin/activity/heat)
 * with a summary beside it for the year or the selected day, including the
 * most active companies (/admin/stats). Below: the event list, newest first,
 * 100 per page, loaded page by page from the cursor-paginated feed with the
 * company, activity type, period and selected day applied SERVER-side (the
 * whole history is reachable, not only the newest page).
 */
import { SlidersHorizontal } from 'lucide-react';
import { useRouter } from 'next/navigation';
import * as React from 'react';
import { ActivityHeatmap } from '@/components/arc/activity-heatmap/activity-heatmap';
import type { FilterChip } from '@/components/arc/filter-toolbar/filter-toolbar';
import s from '@/components/arc-app/app.module.css';
import { ArcPageHead } from '@/components/arc-app/arc-page-head';
import { ConnectionHistorySection } from '@/components/arc-app/connection-history-section';
import { Guard } from '@/components/arc-app/page-head';
import { PollingMenu } from '@/components/arc-app/polling-menu';
import {
	type AnyRow,
	Button,
	Collection,
	type ListSource,
	type PageQuery,
	Panel,
	type Period,
	Surface,
	stamp,
} from '@/components/arc-app/primitives';
import { RetentionSettingsMenu } from '@/components/arc-app/retention-settings-menu';
import {
	type ActivityLogEntry,
	companyService,
	deviceService,
	observabilityService,
} from '@/lib/api';
import { AUDIT_ACTION_LABELS, auditActionLabel, describeAuditEvent } from '@/lib/audit-labels';
import { qk } from '@/lib/cache/keys';
import { useQuery } from '@/lib/cache/use-query';
import { resolvePeriod } from '@/lib/time/period';

const PAGE_SIZE = 100;
const HEAT_WINDOW_MS = 365 * 86_400_000;

/** Bounds of a calendar day (YYYY-MM-DD) in Brasília time (UTC−3, no DST). */
function dayBounds(day: string): { from: Date; to: Date } {
	const from = new Date(`${day}T00:00:00-03:00`);
	return { from, to: new Date(from.getTime() + 86_400_000 - 1) };
}

/** Intersect the period filter with the selected heat-map day. */
function windowFor(period: Period | null, day: string | null): { from?: Date; to?: Date } {
	const p = period ? resolvePeriod(period) : null;
	const d = day ? dayBounds(day) : null;
	if (!p && !d) return {};
	if (!p) return { from: d?.from, to: d?.to };
	if (!d) return { from: p.from, to: p.to };
	return {
		from: new Date(Math.max(p.from.getTime(), d.from.getTime())),
		to: new Date(Math.min(p.to.getTime(), d.to.getTime())),
	};
}

const dayLabel = (day: string) =>
	new Date(`${day}T12:00:00Z`).toLocaleDateString('pt-BR', {
		timeZone: 'UTC',
		day: '2-digit',
		month: 'long',
		year: 'numeric',
	});

export default function AuditPage() {
	const router = useRouter();
	const heat = useQuery(
		'activity:heat:1y',
		React.useCallback(
			() =>
				observabilityService.activityHeat({
					from: new Date(Date.now() - HEAT_WINDOW_MS),
					to: new Date(),
				}),
			[],
		),
	);
	const companies = useQuery(
		qk.adminCompanies,
		React.useCallback(() => companyService.list(), []),
		{ sync: false },
	);
	const devices = useQuery(
		qk.adminDevices,
		React.useCallback(() => deviceService.listAll(), []),
		{ sync: false },
	);

	const [period, setPeriod] = React.useState<Period | null>(null);
	const [filters, setFilters] = React.useState<FilterChip[]>([]);
	const [heatDay, setHeatDay] = React.useState<string | null>(null);
	const [settingsOpen, setSettingsOpen] = React.useState(false);

	const companyList = companies.data?.data ?? [];
	const deviceList = devices.data?.data ?? [];
	const companyName = React.useCallback(
		(id: string | null) => companyList.find((c) => c.id === id)?.name ?? '',
		[companyList],
	);

	const days = React.useMemo(
		() => (heat.data?.data ?? []).map((b) => ({ date: b.bucket, count: b.count })),
		[heat.data],
	);

	// Summary beside the heat map: the selected day, or the whole year.
	const summary = React.useMemo(() => {
		const scope = heatDay ? days.filter((d) => d.date === heatDay) : days;
		const total = scope.reduce((n, d) => n + d.count, 0);
		const active = scope.filter((d) => d.count > 0);
		const busiest = active.reduce<{ date: string; count: number } | null>(
			(best, d) => (!best || d.count > best.count ? d : best),
			null,
		);
		return {
			total,
			activeDays: active.length,
			average: active.length ? Math.round(total / active.length) : 0,
			busiest,
		};
	}, [days, heatDay]);

	const stats = useQuery(
		`activity:stats:${heatDay ?? '1y'}`,
		React.useCallback(
			() =>
				observabilityService.stats(
					heatDay
						? dayBounds(heatDay)
						: { from: new Date(Date.now() - HEAT_WINDOW_MS), to: new Date() },
				),
			[heatDay],
		),
		{ sync: false },
	);
	const topCompanies = (stats.data?.topCompanies ?? []).slice(0, 5);

	// Cursor-paginated feed: page n starts before the last id of page n−1.
	// Cursors are kept per filter signature; a filter change starts over.
	const cursors = React.useRef<{ sig: string; byPage: Map<number, number | undefined> }>({
		sig: '',
		byPage: new Map([[1, undefined]]),
	});
	const source = React.useMemo<ListSource<AnyRow>>(
		() => ({
			key: `activity:feed:${heatDay ?? ''}`,
			mode: 'server',
			pageSize: PAGE_SIZE,
			load: () => Promise.resolve([]),
			loadPaged: async (query: PageQuery) => {
				const companyId = query.filters?.find((f) => f.id === 'companyId')?.value;
				const action = query.filters?.find((f) => f.id === 'action')?.value;
				const win = windowFor(query.period ?? null, heatDay);
				const sig = JSON.stringify({ companyId, action, win, heatDay });
				if (cursors.current.sig !== sig) {
					cursors.current = { sig, byPage: new Map([[1, undefined]]) };
				}
				const fetchPage = (before: number | undefined) =>
					observabilityService.activity({
						companyId,
						action,
						from: win.from,
						to: win.to,
						limit: PAGE_SIZE,
						before,
					});
				// Walk forward from the last known cursor when jumping ahead.
				let known = Math.max(...[...cursors.current.byPage.keys()].filter((p) => p <= query.page));
				let res = await fetchPage(cursors.current.byPage.get(known));
				while (known < query.page && res.hasMore && res.data.length) {
					cursors.current.byPage.set(known + 1, res.data[res.data.length - 1]?.id);
					known++;
					res = await fetchPage(cursors.current.byPage.get(known));
				}
				const last = res.data[res.data.length - 1];
				if (res.hasMore && last) cursors.current.byPage.set(known + 1, last.id);
				return {
					data: res.data.map((e: ActivityLogEntry) => ({
						...e,
						company: companyName(e.companyId),
					})),
					total: res.data.length,
					hasMore: res.hasMore,
				};
			},
		}),
		[heatDay, companyName],
	);

	return (
		<ArcPageHead
			title="Atividade"
			description="Quem alterou o quê, quando e em qual empresa."
			actions={
				<Button variant="secondary" onClick={() => setSettingsOpen(true)}>
					<SlidersHorizontal size={17} />
					Configurações
				</Button>
			}
		>
			<Surface
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				title="Configurações da plataforma"
				description="Polling e retenção de dados de toda a frota."
			>
				<div className={s.formStack}>
					<PollingMenu />
					<RetentionSettingsMenu />
				</div>
			</Surface>

			<Guard loading={heat.loading} error={heat.error} onRetry={heat.refetch}>
				<Panel title="Atividade por dia">
					<div className={s.heatLayout}>
						<div className={s.heatMain}>
							<ActivityHeatmap
								days={days}
								label="Eventos por dia"
								period="no último ano"
								unit={{ one: 'evento', other: 'eventos' }}
								selectedDate={heatDay}
								onSelectDate={(v) => setHeatDay(v === heatDay ? null : v)}
								locale="pt-BR"
							/>
						</div>
						<aside className={s.heatSide} aria-label="Resumo da atividade">
							<div className={s.heatSideHead}>
								<span>{heatDay ? dayLabel(heatDay) : 'Últimos 12 meses'}</span>
								{heatDay && (
									<Button variant="ghost" onClick={() => setHeatDay(null)}>
										Ver o ano todo
									</Button>
								)}
							</div>
							<dl className={s.heatStats}>
								<div>
									<dt>Eventos</dt>
									<dd className={s.tabular}>{summary.total}</dd>
								</div>
								{!heatDay && (
									<>
										<div>
											<dt>Dias com atividade</dt>
											<dd className={s.tabular}>{summary.activeDays}</dd>
										</div>
										<div>
											<dt>Média por dia ativo</dt>
											<dd className={s.tabular}>{summary.average}</dd>
										</div>
										<div>
											<dt>Dia mais movimentado</dt>
											<dd>
												{summary.busiest ? (
													<button
														type="button"
														className={s.link}
														onClick={() => setHeatDay(summary.busiest?.date ?? null)}
													>
														{dayLabel(summary.busiest.date)}
													</button>
												) : (
													'Sem eventos'
												)}
											</dd>
										</div>
									</>
								)}
							</dl>
							<div className={s.heatTop}>
								<span>Empresas mais ativas</span>
								{topCompanies.length ? (
									<ol>
										{topCompanies.map((c) => (
											<li key={c.companyId}>
												<span>{c.companyName || companyName(c.companyId) || 'Empresa'}</span>
												<span className={s.tabular}>{c.actions}</span>
											</li>
										))}
									</ol>
								) : (
									<p className={s.muted}>{stats.loading ? 'Carregando…' : 'Sem eventos'}</p>
								)}
							</div>
						</aside>
					</div>
				</Panel>
			</Guard>

			<Collection
				label="Eventos"
				source={source}
				dateKey="createdAt"
				dateMeaning="Eventos"
				period={period}
				onPeriodChange={setPeriod}
				filters={filters}
				onFiltersChange={setFilters}
				defaultSortKey="createdAt"
				defaultSortDir="desc"
				initialPageSize={PAGE_SIZE}
				fields={[
					{
						id: 'companyId',
						label: 'Empresa',
						options: companyList.map((c) => ({ value: c.id, label: c.name })),
					},
					{
						id: 'action',
						label: 'Tipo de atividade',
						options: Object.keys(AUDIT_ACTION_LABELS).map((a) => ({
							value: a,
							label: auditActionLabel(a),
						})),
					},
				]}
				columns={[
					{
						key: 'createdAt',
						label: 'Quando',
						render: (v) => stamp(v as string | number | null | undefined),
					},
					{ key: 'actorEmail', label: 'Quem', render: (v) => String(v ?? 'Sistema') },
					{
						key: 'action',
						label: 'O que',
						render: (_, r) => {
							const { title, detail } = describeAuditEvent(r as ActivityLogEntry);
							const sub = [r.entityLabel ?? r.entityType, detail ?? undefined]
								.filter(Boolean)
								.join(' · ');
							return (
								<span>
									{title}
									{sub && <span className={s.cellSub}>{sub}</span>}
								</span>
							);
						},
					},
					{ key: 'company', label: 'Empresa', render: (v) => String(v || 'Plataforma') },
				]}
			/>

			<ConnectionHistorySection
				companies={companyList}
				devices={deviceList}
				initialPeriod={period}
				onManageDevice={(device) => router.push(`/devices?detail=${device.id}`)}
			/>
		</ArcPageHead>
	);
}
