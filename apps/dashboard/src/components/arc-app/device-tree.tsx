'use client';
/**
 * DeviceTreeTable — devices grouped by company in Arc's TreeTable, with a
 * "Sem Atribuição" group for unclaimed devices, or a flat chronological list
 * (`grouped={false}`) with a company column. All groups start expanded,
 * default sort is "Cadastrado em" descending (hierarchy-preserving: siblings
 * sort within their parent), 100 devices per page, and the page scrolls —
 * no maxHeight, so column headers scroll with the content while the
 * ArcPageHead stays sticky above.
 */

import * as React from 'react';
import { HoverCard } from '@/components/arc/hover-card/hover-card';
import { Pagination } from '@/components/arc/pagination/pagination';
import {
	collectExpandableIds,
	TreeTable,
	type TreeTableColumn,
	type TreeTableRow,
} from '@/components/arc/tree-table/tree-table';
import { Status, stamp } from '@/components/arc-app/primitives';
import type { Company, Device } from '@/types/domain';
import s from './app.module.css';

const PAGE_SIZE = 100;
const UNASSIGNED = 'unassigned';

type Row = { device: Device; company: string };

function treeRows(devices: Device[], companies: Company[]): TreeTableRow<Row>[] {
	const byCompany = (id: string | null) => devices.filter((d) => (d.companyId ?? null) === id);
	const deviceRow = (d: Device, company: string): TreeTableRow<Row> => ({
		id: d.id,
		data: { device: d, company },
	});

	const groups: TreeTableRow<Row>[] = companies.map((c) => ({
		id: c.id,
		data: { device: {} as Device, company: c.name },
		children: byCompany(c.id).map((d) => deviceRow(d, c.name)),
	}));

	const unassigned = byCompany(null);
	if (unassigned.length > 0)
		groups.push({
			id: UNASSIGNED,
			data: { device: {} as Device, company: 'Sem Atribuição' },
			children: unassigned.map((d) => deviceRow(d, 'Sem Atribuição')),
		});

	return groups.filter((g) => (g.children?.length ?? 0) > 0);
}

function flatRows(devices: Device[], companies: Company[]): TreeTableRow<Row>[] {
	return devices.map((d) => ({
		id: d.id,
		data: {
			device: d,
			company: companies.find((c) => c.id === d.companyId)?.name ?? 'Sem Atribuição',
		},
	}));
}

export function DeviceTreeTable({
	devices,
	companies,
	selection,
	onSelectionChange,
	onOpenDevice,
	grouped = true,
}: {
	grouped?: boolean;
	devices: Device[];
	companies: Company[];
	selection: string[];
	onSelectionChange: (ids: string[]) => void;
	onOpenDevice: (id: string) => void;
}) {
	const [page, setPage] = React.useState(0);
	const sorted = React.useMemo(
		() =>
			[...devices].sort((a, b) => {
				const da = a.createdAt ? new Date(String(a.createdAt)).getTime() : 0;
				const db = b.createdAt ? new Date(String(b.createdAt)).getTime() : 0;
				return db - da;
			}),
		[devices],
	);
	const pageRows = sorted.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
	const rows = React.useMemo(
		() => (grouped ? treeRows(pageRows, companies) : flatRows(pageRows, companies)),
		[grouped, pageRows, companies],
	);
	const defaultExpanded = React.useMemo(() => collectExpandableIds(rows), [rows]);
	const pages = Math.max(1, Math.ceil(devices.length / PAGE_SIZE));

	const columns: TreeTableColumn<Row>[] = [
		{
			id: 'name',
			header: 'Dispositivo',
			width: 'minmax(0, 2fr)',
			sortValue: (r) => String(r.device.name ?? ''),
			cell: (r) =>
				r.device.id ? (
					<HoverCard
						content={
							<div>
								<strong>{String(r.device.name)}</strong>
								<p>{r.company}</p>
								<p>Último poll: {r.device.lastSeenAt ? stamp(String(r.device.lastSeenAt)) : '—'}</p>
							</div>
						}
					>
						<button
							type="button"
							className={s.link}
							onClick={() => r.device.id && onOpenDevice(r.device.id)}
						>
							{String(r.device.name)}
						</button>
					</HoverCard>
				) : (
					<span>{r.company}</span>
				),
		},
		...(grouped
			? []
			: [
					{
						id: 'company',
						header: 'Empresa',
						width: 'minmax(0, 1.2fr)',
						sortValue: (r: Row) => r.company,
						cell: (r: Row) => <span>{r.company}</span>,
						hideBelow: 640,
					} satisfies TreeTableColumn<Row>,
				]),
		{
			id: 'serialNumber',
			header: 'Número de série',
			width: '170px',
			sortValue: (r) => String(r.device.serialNumber ?? ''),
			cell: (r) =>
				r.device.id ? (
					<span className={s.mono}>
						{String(r.device.serialDisplay ?? r.device.serialNumber ?? '—')}
					</span>
				) : null,
			hideBelow: 700,
		},
		{
			id: 'connectionStatus',
			header: 'Conexão',
			width: '120px',
			sortValue: (r) => String(r.device.connectionStatus ?? ''),
			cell: (r) =>
				r.device.id ? <Status value={String(r.device.connectionStatus ?? '')} /> : null,
			hideBelow: 560,
		},
		{
			id: 'firmwareVersion',
			header: 'Firmware',
			width: '110px',
			sortValue: (r) => String(r.device.firmwareVersion ?? ''),
			cell: (r) =>
				r.device.id ? (
					<span className={s.mono}>{String(r.device.firmwareVersion ?? '—')}</span>
				) : null,
			hideBelow: 700,
		},
		{
			id: 'lastSeenAt',
			header: 'Última comunicação',
			width: '150px',
			sortValue: (r) => String(r.device.lastSeenAt ?? ''),
			cell: (r) => (
				<span className={s.cellSub}>
					{r.device.id
						? r.device.lastSeenAt
							? stamp(String(r.device.lastSeenAt))
							: 'sem contato'
						: null}
				</span>
			),
			hideBelow: 640,
		},
		{
			id: 'createdAt',
			header: 'Cadastrado em',
			width: '150px',
			sortValue: (r) => String(r.device.createdAt ?? ''),
			cell: (r) =>
				r.device.id ? stamp(r.device.createdAt as string | number | null | undefined) : null,
		},
	];

	return (
		<div className={s.collection}>
			<TreeTable
				key={grouped ? 'grouped' : 'flat'}
				label={grouped ? 'Dispositivos por empresa' : 'Dispositivos'}
				rows={rows}
				columns={columns}
				selectable
				selected={selection}
				onSelectedChange={onSelectionChange}
				defaultSort={{ columnId: 'createdAt', direction: 'descending' }}
				defaultExpanded={defaultExpanded}
				rowLabel={(r) => String(r.device.name ?? r.company)}
				onRowActivate={(row) => row.data.device.id && onOpenDevice(row.data.device.id)}
				emptyState="Nenhum dispositivo registrado"
			/>
			{devices.length > 0 && (
				<div className={s.pagination}>
					<span className={s.tabular}>
						{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, devices.length)} de{' '}
						{devices.length}
					</span>
					<Pagination
						page={page + 1}
						pageCount={pages}
						onPageChange={(next) => setPage(next - 1)}
						label="Páginas de dispositivos"
					/>
				</div>
			)}
		</div>
	);
}
