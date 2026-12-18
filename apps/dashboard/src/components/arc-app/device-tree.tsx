'use client';
/**
 * DeviceTreeTable — devices grouped by company in Arc's TreeTable, with a
 * "Sem Atribuição" group for unclaimed devices. All groups start expanded,
 * default sort is "Cadastrado em" descending (hierarchy-preserving: siblings
 * sort within their parent), 100 devices per page, and the page scrolls —
 * no maxHeight, so column headers scroll with the content while the
 * ArcPageHead stays sticky above.
 */

import * as React from 'react';
import { HoverCard } from '@/components/arc/hover-card/hover-card';
import {
	collectExpandableIds,
	TreeTable,
	type TreeTableColumn,
	type TreeTableRow,
} from '@/components/arc/tree-table/tree-table';
import { Button, Status, stamp } from '@/components/arc-app/primitives';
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

export function DeviceTreeTable({
	devices,
	companies,
	selection,
	onSelectionChange,
	onOpenDevice,
}: {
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
	const rows = React.useMemo(() => treeRows(pageRows, companies), [pageRows, companies]);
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
		<div>
			<TreeTable
				label="Dispositivos por empresa"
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
			{pages > 1 && (
				<nav aria-label="Páginas de dispositivos" className={s.pageNav}>
					<Button
						variant="secondary"
						onClick={() => setPage((p) => Math.max(0, p - 1))}
						disabled={page === 0}
					>
						Anterior
					</Button>
					<span className={s.pageInfo}>
						Página {page + 1} de {pages} · {devices.length} dispositivos
					</span>
					<Button
						variant="secondary"
						onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
						disabled={page >= pages - 1}
					>
						Próxima
					</Button>
				</nav>
			)}
		</div>
	);
}
