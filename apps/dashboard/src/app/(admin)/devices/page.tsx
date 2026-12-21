'use client';
/**
 * Devices — global fleet with cached sources, clickable rows and row-level
 * CRUD. The list reads the shared `devices:admin` cache (same key as ⌘K and
 * the company tabs), so navigating back paints instantly. Rows open the
 * detail Surface from anywhere; quick actions (rename via detail, unlink)
 * sit in the actions column — hidden on phones, where the row tap is the
 * single gesture.
 */

import { Link2, Plus } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import * as React from 'react';
import { SearchField } from '@/components/arc/search-field/search-field';
import SegmentedControl from '@/components/arc/segmented-control/segmented-control';
import s from '@/components/arc-app/app.module.css';
import { ArcPageHead } from '@/components/arc-app/arc-page-head';
import { DeviceDetails } from '@/components/arc-app/details';
import { DeviceTreeTable } from '@/components/arc-app/device-tree';
import { AssignForm, RegisterForm, RolloutForm } from '@/components/arc-app/forms';
import { Guard } from '@/components/arc-app/page-head';
import { Button, Surface } from '@/components/arc-app/primitives';
import { useAllDeployments } from '@/hooks/use-all-deployments';
import { categoryService, companyService, deviceService, firmwareService } from '@/lib/api';
import { qk } from '@/lib/cache/keys';
import { useQuery } from '@/lib/cache/use-query';

type DeviceForm = {
	kind: 'register' | 'assign' | 'atualização';
	context?: Record<string, unknown>;
};

export default function DevicesPage() {
	const router = useRouter();
	const search = useSearchParams();

	// Shared, cached reads — one request per key across the whole dashboard.
	const devices = useQuery(
		qk.adminDevices,
		React.useCallback(() => deviceService.listAll(), []),
	);
	const companies = useQuery(
		qk.adminCompanies,
		React.useCallback(() => companyService.list(), []),
	);
	const releases = useQuery(
		qk.firmwareReleases,
		React.useCallback(() => firmwareService.list(), []),
		{ sync: false },
	);
	const companyIds = (companies.data?.data ?? []).map((c) => c.id).join(',');
	const groups = useQuery(
		`categories:all:${companyIds}`,
		React.useCallback(
			() =>
				Promise.all(
					companyIds
						.split(',')
						.filter(Boolean)
						.map((cid) =>
							categoryService
								.listByCompany(cid)
								.then((r) => r.data.map((g) => ({ ...g, companyName: '' })))
								.catch(() => []),
						),
				).then((all) => ({ data: all.flat(), total: all.flat().length })),
			[companyIds],
		),
		{ sync: false },
	);

	const { deployments } = useAllDeployments(companies.data?.data ?? []);

	const [selection, setSelection] = React.useState<string[]>([]);
	const [query, setQuery] = React.useState('');
	const [form, setForm] = React.useState<DeviceForm | null>(null);
	const [detail, setDetail] = React.useState<string | null>(search.get('detail'));
	const view = search.get('view') === 'lista' ? 'lista' : 'empresa';
	const setView = (value: string) => {
		const params = new URLSearchParams(search.toString());
		if (value === 'lista') params.set('view', 'lista');
		else params.delete('view');
		const qs = params.toString();
		router.replace(qs ? `/devices?${qs}` : '/devices');
	};

	const companyList = companies.data?.data ?? [];
	const deviceList = devices.data?.data ?? [];
	const groupList = groups.data?.data ?? [];
	const device = deviceList.find((d) => d.id === detail) ?? null;

	return (
		<ArcPageHead
			title="Dispositivos"
			description="Cadastro, conectividade e vínculos com empresas e grupos."
			actions={
				<>
					{/* Bulk assign lives in the sticky header: always visible while
					    scrolling, enabled only when the tree has a selection. */}
					<Button
						variant="secondary"
						disabled={selection.length === 0}
						onClick={() => setForm({ kind: 'assign', context: { deviceIds: selection } })}
					>
						<Link2 size={17} />
						Vincular selecionados{selection.length > 0 ? ` (${selection.length})` : ''}
					</Button>
					<Button onClick={() => setForm({ kind: 'register' })}>
						<Plus size={17} />
						Registrar dispositivo
					</Button>
				</>
			}
		>
			<Guard loading={devices.loading} error={devices.error} onRetry={devices.refetch}>
				<div className={s.deviceToolbar}>
					<SearchField
						label="Pesquisar dispositivos"
						placeholder="Nome, serial, empresa, conexão, firmware, data…"
						value={query}
						onValueChange={setQuery}
					/>
					<SegmentedControl
						label="Organização da lista"
						value={view}
						onValueChange={setView}
						options={[
							{ value: 'empresa', label: 'Por empresa' },
							{ value: 'lista', label: 'Mais recentes' },
						]}
					/>
				</div>
				<DeviceTreeTable
					grouped={view === 'empresa'}
					devices={deviceList}
					companies={companyList}
					query={query}
					selection={selection}
					onSelectionChange={setSelection}
					onOpenDevice={setDetail}
				/>
			</Guard>

			<Surface
				open={!!detail}
				onClose={() => {
					setDetail(null);
					if (search.get('detail')) router.replace('/devices');
				}}
				title={device?.name ?? 'Dispositivo'}
				description={device?.serialDisplay ?? device?.serialNumber ?? ''}
			>
				{device && (
					<DeviceDetails
						device={device}
						companies={companyList}
						groups={groupList}
						deployments={deployments}
						onLinkDevice={() => setForm({ kind: 'atualização' })}
					/>
				)}
			</Surface>

			<Surface
				open={!!form}
				onClose={() => setForm(null)}
				title={form?.kind === 'register' ? 'Registrar dispositivo' : 'Vincular dispositivos'}
			>
				{form?.kind === 'register' && (
					<RegisterForm
						companies={companyList}
						groupsByCompany={(cid) => groupList.filter((g) => g.companyId === cid)}
						done={() => setForm(null)}
					/>
				)}
				{form?.kind === 'assign' && (
					<AssignForm
						companies={companyList}
						devices={deviceList}
						groupsByCompany={(cid) => groupList.filter((g) => g.companyId === cid)}
						deviceIds={form.context?.deviceIds as string[] | undefined}
						done={() => setForm(null)}
					/>
				)}
				{form?.kind === 'atualização' && (
					<RolloutForm
						companies={companyList}
						releases={releases.data?.data ?? []}
						devices={deviceList}
						releaseId={form.context?.releaseId as string | undefined}
						done={() => setForm(null)}
					/>
				)}
			</Surface>
		</ArcPageHead>
	);
}
