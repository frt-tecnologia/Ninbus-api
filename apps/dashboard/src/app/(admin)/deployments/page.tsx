'use client';
/**
 * Deployments — one screen, two tabs: Atualizações (charts + collection + the
 * per-device detail Surface, deep-linked by ?detail=&company=) and Firmware
 * (release catalog + publish drawer). Merging keeps a single domain context
 * (Eixo D) and lets both tabs share the cached companies/devices/releases
 * reads. Old routes `/deployments/…` and `/deployments/firmware` redirect
 * here with the same params.
 */

import { Plus, Upload } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import * as React from 'react';
import { BarChart } from '@/components/arc/bar-chart/bar-chart';
import { DonutChart } from '@/components/arc/donut-chart/donut-chart';
import type { FilterChip } from '@/components/arc/filter-toolbar/filter-toolbar';
import { MetricCard } from '@/components/arc/metric-card/metric-card';
import { Progress } from '@/components/arc/progress/progress';
import type { DataColumn } from '@/components/arc/sortable-data-table/sortable-data-table';
import { TabsContent } from '@/components/arc/tabs/tabs';
import s from '@/components/arc-app/app.module.css';
import { ArcPageHead, type HeadTab } from '@/components/arc-app/arc-page-head';
import { ReleaseDetails, RolloutDetails } from '@/components/arc-app/details';
import { ReleaseForm, RolloutForm } from '@/components/arc-app/forms';
import { Guard } from '@/components/arc-app/page-head';
import {
	type AnyRow,
	Button,
	Collection,
	filterRows,
	kindLabel,
	kindOptions,
	Panel,
	type Period,
	Status,
	Surface,
	stamp,
	statusInfo,
} from '@/components/arc-app/primitives';
import { useAllDeployments } from '@/hooks/use-all-deployments';
import { companyService, deviceService, firmwareService } from '@/lib/api';
import { qk } from '@/lib/cache/keys';
import { useQuery } from '@/lib/cache/use-query';
import { creationBuckets, summarize } from '@/lib/deployments/analytics';
import { resolvePeriod } from '@/lib/time/period';

const STATES = ['completed', 'in_progress', 'pending', 'failed', 'canceled', 'no_targets'] as const;
const STATE_LABEL: Record<string, string> = {
	completed: 'Concluído',
	in_progress: 'Em andamento',
	pending: 'Pendente',
	failed: 'Falha',
	canceled: 'Cancelado',
	no_targets: 'Sem alvos',
};
const STATE_COLOR: Record<string, string> = {
	completed: 'var(--success)',
	in_progress: 'var(--accent)',
	pending: 'var(--text-muted)',
	failed: 'var(--danger)',
	canceled: 'var(--text-secondary)',
	no_targets: 'var(--border-strong, var(--text-muted))',
};
const DAY_MS = 86_400_000;

/** Payload size in KB below 1 MB, MB above (empty when unknown). */
const formatSize = (bytes: number) =>
	!bytes
		? ''
		: bytes < 1024 * 1024
			? `${(bytes / 1024).toFixed(1)} KB`
			: `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Human type of a deployment: API label first, then the release kind. */
const typeLabel = (r: { typeName?: string; type?: string }) =>
	r.typeName || (r.type ? kindLabel(r.type.replace(/^ninbus-/, '')) : '');

export default function DeploymentsPage() {
	const router = useRouter();
	const search = useSearchParams();
	const tab = search.get('tab') === 'firmware' ? 'firmware' : 'atualizações';

	const companies = useQuery(
		qk.adminCompanies,
		React.useCallback(() => companyService.list(), []),
	);
	const devices = useQuery(
		qk.adminDevices,
		React.useCallback(() => deviceService.listAll(), []),
		{ sync: false },
	);
	const releases = useQuery(
		qk.firmwareReleases,
		React.useCallback(() => firmwareService.list(), []),
	);
	const companyList = companies.data?.data ?? [];
	const { deployments, loading, error } = useAllDeployments(companyList);

	// Detail surfaces — deep-linked (?detail= + ?company= for atualizações).
	const [rolloutForm, setRolloutForm] = React.useState(false);
	const [upload, setUpload] = React.useState(search.get('upload') === '1');
	const [releaseDetail, setReleaseDetail] = React.useState<string | null>(search.get('detail'));
	const [deployFor, setDeployFor] = React.useState<string | null>(null);
	const [rolloutDetail, setRolloutDetail] = React.useState<{
		companyId: string;
		id: string;
	} | null>(
		search.get('detail') && search.get('company') && tab === 'atualizações'
			? { companyId: search.get('company') as string, id: search.get('detail') as string }
			: null,
	);

	const openRollout = (companyId: string | undefined, id: string) =>
		setRolloutDetail({ companyId: companyId ?? '', id: String(id) });
	const deployment = rolloutDetail
		? (deployments.find(
				(d) => String(d.id) === rolloutDetail.id && d.companyId === rolloutDetail.companyId,
			) ?? null)
		: null;
	const releaseList = releases.data?.data ?? [];
	const release = releaseList.find((r) => r.id === releaseDetail) ?? null;

	// ── Atualizações tab ───────────────────────────────────────────────────

	// One filter state drives KPIs, charts and the table (same rows everywhere).
	const [filters, setFilters] = React.useState<FilterChip[]>([]);
	const [period, setPeriod] = React.useState<Period | null>(null);
	const statusFilter = filters.find((f) => f.id === 'status')?.value ?? null;
	const setStatusFilter = (value: string | null) =>
		setFilters((prev) => [
			...prev.filter((f) => f.id !== 'status'),
			...(value ? [{ id: 'status', value, label: STATE_LABEL[value] ?? value }] : []),
		]);

	const rows: AnyRow[] = deployments.map((r) => ({
		...r,
		id: String(r.id),
		kind: typeLabel(r),
		company: companyList.find((c) => c.id === r.companyId)?.name ?? '',
		done: r.statistics?.finished ?? 0,
		targets: r.statistics?.totalTargets ?? 0,
		failed: r.statistics?.failed ?? 0,
	}));

	// Window: the chosen period, else the last 30 days (charts need a range).
	const resolved = period ? resolvePeriod(period) : null;
	const end = resolved ? resolved.to.getTime() : Date.now();
	const start = resolved ? resolved.from.getTime() : end - 30 * DAY_MS;
	const windowLabel = period ? 'No período escolhido' : 'Últimos 30 dias';
	const filtered = filterRows(rows, { filters, dateKey: 'createdAt', period });
	// The donut ignores its own status filter so every state stays clickable.
	const forStatus = filterRows(rows, {
		filters: filters.filter((f) => f.id !== 'status'),
		dateKey: 'createdAt',
		period,
	});
	const summary = summarize(filtered);
	const chart = creationBuckets(filtered, start, end);

	const columns: DataColumn<AnyRow>[] = [
		{
			key: 'name',
			label: 'Atualização',
			render: (_, r) => (
				<button
					type="button"
					className={s.link}
					onClick={() => openRollout(r.companyId, String(r.id))}
				>
					{String(r.displayName ?? r.name)}
				</button>
			),
		},
		{ key: 'kind', label: 'Tipo' },
		{ key: 'company', label: 'Empresa' },
		{ key: 'status', label: 'Estado', render: (v) => <Status value={String(v)} /> },
		{
			key: 'done',
			label: 'Progresso',
			render: (_, r) => (
				<div className={s.progressCell}>
					<span className={s.tabular}>
						{String(r.done)} / {String(r.targets)}
					</span>
					<Progress
						value={Number(r.done)}
						max={Number(r.targets)}
						aria-label="Progresso da atualização"
					/>
				</div>
			),
		},
		{
			key: 'failed',
			label: 'Falhas',
			render: (v) => (
				<span className={`${s.tabular} ${Number(v) ? s.bad : s.muted}`}>{String(v)}</span>
			),
		},
		{
			// createdAt é epoch ms opcional (EnrichedDeployment): passe o valor CRU —
			// String(1731942347000) não é parseável pelo Date (Invalid time value).
			// stamp() agora é total: null/undefined → '—'.
			key: 'createdAt',
			label: 'Criada em',
			clearable: true,
			render: (v) => stamp(v as string | number | null | undefined),
		},
	];

	// ── Firmware tab ───────────────────────────────────────────────────

	const releaseColumns: DataColumn<AnyRow>[] = [
		{
			key: 'name',
			label: 'Release',
			render: (_, r) => (
				<button type="button" className={s.link} onClick={() => setReleaseDetail(String(r.id))}>
					{String(r.name)}
					{r.originalFilename ? (
						<span className={s.cellSub}>{String(r.originalFilename)}</span>
					) : null}
				</button>
			),
		},
		{
			key: 'version',
			label: 'Versão',
			render: (v) => <span className={s.mono}>{String(v ?? '')}</span>,
		},
		{ key: 'artifactType', label: 'Tipo', render: (v) => kindLabel(String(v)) },
		{ key: 'status', label: 'Estado', render: (v) => <Status value={String(v)} /> },
		{
			key: 'payloadSize',
			label: 'Tamanho',
			render: (v) => <span className={s.tabular}>{formatSize(Number(v))}</span>,
		},
		{
			key: 'createdAt',
			label: 'Publicada em',
			render: (v) => stamp(v as string | number | null | undefined),
		},
	];

	const deploymentTabs: HeadTab[] = [
		{ value: 'atualizações', label: 'Atualizações' },
		{ value: 'firmware', label: 'Firmware' },
	];

	return (
		<ArcPageHead
			title="Atualizações"
			description="Atualizações enviadas aos dispositivos e o catálogo de firmware."
			actions={
				<>
					<Button onClick={() => setRolloutForm(true)}>
						<Plus size={17} />
						Nova atualização
					</Button>
					<Button variant="secondary" onClick={() => setUpload(true)}>
						<Upload size={17} />
						Publicar release
					</Button>
				</>
			}
			tabs={deploymentTabs}
			tabValue={tab}
			onTabChange={(value) => {
				// Sync the active tab to the URL so `tab` (read from search params)
				// follows the UI; the firmware release drawer depends on it.
				const params = new URLSearchParams(search.toString());
				params.set('tab', value);
				router.replace(`/deployments?${params.toString()}`);
			}}
		>
			<TabsContent value="atualizações">
				<Guard loading={loading || companies.loading} error={companies.error ?? error}>
					<div className={s.metrics}>
						<MetricCard label="Atualizações" value={summary.count} context={windowLabel} />
						<MetricCard
							label="Dispositivos alcançados"
							value={summary.targets}
							context={`${summary.done} concluídos`}
						/>
						<MetricCard
							label="Taxa de sucesso"
							value={summary.successRate}
							suffix="%"
							context={`${summary.failed} ${summary.failed === 1 ? 'falha' : 'falhas'}`}
						/>
						<MetricCard
							label="Em andamento"
							value={summary.active}
							context="Aguardando dispositivos"
						/>
					</div>
					<div className={s.rolloutSummary}>
						<Panel title="Estados">
							<DonutChart
								label="Atualizações por estado"
								size={176}
								totalLabel="Atualizações"
								legendAction="select"
								activeKey={statusFilter}
								onActiveChange={setStatusFilter}
								emptyLabel="Nenhuma atualização no período"
								data={STATES.map((status) => ({
									key: status,
									label: STATE_LABEL[status] ?? status,
									value: forStatus.filter((r) => r.status === status).length,
									color: STATE_COLOR[status] ?? 'var(--text-muted)',
								}))}
							/>
						</Panel>
						<Panel title="Criadas por dia">
							<BarChart
								label="Atualizações criadas por dia"
								data={chart}
								period={windowLabel}
								averageLabel="Média por dia"
								categoryLabel="Dia"
								valueLabel="Atualizações"
							/>
						</Panel>
					</div>
					<Collection
						label="Atualizações"
						rows={rows}
						columns={columns}
						onOpenRow={(r) => openRollout(String(r.companyId ?? ''), String(r.id))}
						dateKey="createdAt"
						dateMeaning="Criadas"
						period={period}
						onPeriodChange={setPeriod}
						filters={filters}
						onFiltersChange={setFilters}
						defaultSortKey="createdAt"
						defaultSortDir="desc"
						initialPageSize={100}
						fields={[
							{ id: 'company', label: 'Empresa', options: companyList.map((c) => c.name) },
							{
								id: 'kind',
								label: 'Tipo',
								options: [...new Set(rows.map((r) => String(r.kind)).filter(Boolean))],
							},
							{
								id: 'status',
								label: 'Estado',
								options: STATES.map((v) => ({ value: v, label: STATE_LABEL[v] ?? v })),
							},
						]}
					/>
				</Guard>
			</TabsContent>

			<TabsContent value="firmware">
				<Guard loading={releases.loading} error={releases.error} onRetry={releases.refetch}>
					<Collection
						label="Releases e arquivos NFX"
						rows={releaseList.map((r) => ({ ...r }))}
						columns={releaseColumns}
						onOpenRow={(r) => setReleaseDetail(String(r.id))}
						dateKey="createdAt"
						dateMeaning="Publicadas"
						defaultSortKey="createdAt"
						defaultSortDir="desc"
						initialPageSize={100}
						fields={[
							{
								id: 'artifactType',
								label: 'Tipo',
								options: kindOptions.map((k) => ({ value: k.value, label: k.label })),
							},
							{
								id: 'status',
								label: 'Estado',
								options: (['published', 'draft'] as const).map((v) => ({
									value: v,
									label: statusInfo(v).label,
								})),
							},
						]}
					/>
				</Guard>
			</TabsContent>

			{/* Atualização detail — in place, no navigation */}
			<Surface
				open={!!rolloutDetail && !!deployment}
				onClose={() => {
					setRolloutDetail(null);
					if (search.get('detail') && search.get('company')) router.replace('/deployments');
				}}
				title={deployment?.displayName ?? deployment?.name ?? 'Atualização'}
				description={deployment?.typeName ?? undefined}
			>
				{deployment && rolloutDetail && (
					<RolloutDetails
						companyId={rolloutDetail.companyId}
						deployment={deployment}
						openDevice={(controllerId) => {
							// The deployment knows the hawkBit HEX; the device screen keys by id.
							const d = devices.data?.data.find((x) => x.hawkbitTargetId === controllerId);
							router.push(`/devices?detail=${d?.id ?? controllerId}`);
						}}
						onDone={() => {
							setRolloutDetail(null);
							if (search.get('detail')) router.replace('/deployments');
						}}
					/>
				)}
			</Surface>

			{/* New atualização */}
			<Surface
				open={rolloutForm}
				onClose={() => setRolloutForm(false)}
				title="Preparar deploy"
				description="A atualização é criada no serviço de distribuição e entregue no próximo contato de cada dispositivo."
			>
				<RolloutForm
					companies={companyList}
					releases={releaseList}
					devices={devices.data?.data ?? []}
					done={() => setRolloutForm(false)}
				/>
			</Surface>

			{/* Publish release */}
			<Surface
				open={upload}
				onClose={() => {
					setUpload(false);
					if (search.get('upload')) router.replace('/deployments?tab=firmware');
				}}
				title="Publicar release"
				description="O upload começa ao selecionar o arquivo; a publicação exige confirmação do servidor."
			>
				<ReleaseForm done={() => setUpload(false)} />
			</Surface>

			{/* Release detail */}
			<Surface
				open={!!releaseDetail && tab === 'firmware'}
				onClose={() => {
					setReleaseDetail(null);
					if (search.get('detail')) router.replace('/deployments?tab=firmware');
				}}
				title={release ? `${release.name} · ${release.version}` : 'Release'}
				description="Revise antes de distribuir."
			>
				{release && <ReleaseDetails release={release} onDeploy={() => setDeployFor(release.id)} />}
			</Surface>

			{/* Deploy a specific release */}
			<Surface
				open={!!deployFor}
				onClose={() => setDeployFor(null)}
				title="Preparar deploy desta release"
				description="A atualização é criada no serviço de distribuição e entregue no próximo contato de cada dispositivo."
			>
				{deployFor && (
					<RolloutForm
						companies={companyList}
						releases={releaseList}
						devices={devices.data?.data ?? []}
						releaseId={deployFor}
						done={() => setDeployFor(null)}
					/>
				)}
			</Surface>
		</ArcPageHead>
	);
}
