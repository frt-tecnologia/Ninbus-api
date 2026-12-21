'use client';
/**
 * DeviceTreeTable — devices grouped by company in Arc's TreeTable, with a
 * "Sem Atribuição" group for unclaimed devices, or a flat chronological list
 * (`grouped={false}`) with a company column. All groups start expanded,
 * default sort is "Cadastrado em" descending (hierarchy-preserving: siblings
 * sort within their parent), 100 devices per page, and the page scrolls —
 * no maxHeight, so column headers scroll with the content while the
 * ArcPageHead stays sticky above.
 *
 * `query` filters on every column the table shows (name, company, serial,
 * connection label, firmware, dates), so typing narrows the tree live.
 * Selection only ever reports device ids: group rows are a UI convenience
 * (select all of a company) and never leak into the caller's list.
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
import { Status, stamp, statusInfo } from '@/components/arc-app/primitives';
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

const companyNameOf = (companies: Company[], id: string | null | undefined) =>
	companies.find((c) => c.id === id)?.name ?? 'Sem Atribuição';

/** Every text the row shows, lower-cased, for the free-text search. */
function searchText(d: Device, companies: Company[]): string {
	return [
		d.name,
		d.serialNumber,
		d.serialDisplay,
		companyNameOf(companies, d.companyId),
		d.connectionStatus,
		d.connectionStatus ? statusInfo(d.connectionStatus).label : '',
		d.firmwareVersion,
		d.lastSeenAt ? stamp(String(d.lastSeenAt)) : 'sem contato',
		d.createdAt ? stamp(d.createdAt as string | number) : '',
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase();
}

export function DeviceTreeTable({
	devices,
	companies,
	selection,
	onSelectionChange,
	onOpenDevice,
	grouped = true,
	query = '',
	paginate = true,
	maxHeight,
	label,
	emptyState = 'Nenhum dispositivo registrado',
}: {
	grouped?: boolean;
	devices: Device[];
	companies: Company[];
	selection: string[];
	onSelectionChange: (ids: string[]) => void;
	onOpenDevice?: (id: string) => void;
	/** Free-text filter over every visible column. */
	query?: string;
	/** false = show every device at once (no pages). */
	paginate?: boolean;
	maxHeight?: number | string;
	label?: string;
	emptyState?: React.ReactNode;
}) {
	const [page, setPage] = React.useState(0);
	const q = query.trim().toLowerCase();
	// A new search starts back at the first page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset on query change only
	React.useEffect(() => setPage(0), [q]);
	const filtered = React.useMemo(() => {
		if (!q) return devices;
		const terms = q.split(/\s+/);
		return devices.filter((d) => {
			const text = searchText(d, companies);
			return terms.every((term) => text.includes(term));
		});
	}, [devices, companies, q]);
	const sorted = React.useMemo(
		() =>
			[...filtered].sort((a, b) => {
				const da = a.createdAt ? new Date(String(a.createdAt)).getTime() : 0;
				const db = b.createdAt ? new Date(String(b.createdAt)).getTime() : 0;
				return db - da;
			}),
		[filtered],
	);
	const pageRows = paginate ? sorted.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) : sorted;
	const rows = React.useMemo(
		() => (grouped ? treeRows(pageRows, companies) : flatRows(pageRows, companies)),
		[grouped, pageRows, companies],
	);
	const defaultExpanded = React.useMemo(() => collectExpandableIds(rows), [rows]);
	const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));

	// Selection bridge: the table sees device ids plus every group row whose
	// visible children are all selected (so its checkbox renders checked);
	// the caller only ever receives device ids. Devices hidden by the search
	// or on another page keep their selection.
	const visibleIds = React.useMemo(() => new Set(pageRows.map((d) => d.id)), [pageRows]);
	const tableSelection = React.useMemo(() => {
		const chosen = new Set(selection);
		const groupIds = rows
			.filter((g) => g.children?.length && g.children.every((c) => chosen.has(c.id)))
			.map((g) => g.id);
		return [...selection, ...groupIds];
	}, [rows, selection]);
	const handleSelection = (ids: string[]) => {
		const kept = selection.filter((id) => !visibleIds.has(id));
		const picked = ids.filter((id) => visibleIds.has(id));
		onSelectionChange([...new Set([...kept, ...picked])]);
	};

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
							onClick={() => r.device.id && onOpenDevice?.(r.device.id)}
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
				label={label ?? (grouped ? 'Dispositivos por empresa' : 'Dispositivos')}
				rows={rows}
				columns={columns}
				selectable
				selected={tableSelection}
				onSelectedChange={handleSelection}
				maxHeight={maxHeight}
				defaultSort={{ columnId: 'createdAt', direction: 'descending' }}
				defaultExpanded={defaultExpanded}
				rowLabel={(r) => String(r.device.name ?? r.company)}
				onRowActivate={(row) => row.data.device.id && onOpenDevice?.(row.data.device.id)}
				emptyState={q ? 'Nenhum dispositivo corresponde à pesquisa' : emptyState}
			/>
			{paginate && filtered.length > 0 && (
				<div className={s.pagination}>
					<span className={s.tabular}>
						{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, filtered.length)} de{' '}
						{filtered.length}
						{q ? ` (de ${devices.length})` : ''}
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
