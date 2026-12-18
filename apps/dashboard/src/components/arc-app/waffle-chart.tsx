'use client';

import s from './app.module.css';

/**
 * WaffleChart — nominal distribution grid: one cell per device.
 * Arc's official waffle-chart is percentage-based by design; this local
 * component maps cells 1:1 to devices — the number of cells IS the number of
 * devices. The legend carries exact counts and share.
 */

export interface WaffleCategory {
	key: string;
	label: string;
	value: number;
	color: string;
}

export function WaffleChart({
	data,
	selected,
	onSelect,
	'aria-label': ariaLabel = 'Distribuição por estado',
}: {
	data: WaffleCategory[];
	selected?: string | null;
	onSelect?: (key: string | null) => void;
	'aria-label'?: string;
}) {
	const total = data.reduce((sum, c) => sum + c.value, 0);
	const cells = data.flatMap((c) => Array.from({ length: c.value }, () => c));
	const summary = data.map((c) => `${c.value} ${c.label.toLowerCase()}`).join(', ');

	return (
		<div className={s.waffle}>
			<div
				className={s.waffleGrid}
				role="img"
				aria-label={`${ariaLabel}: ${total} ${total === 1 ? 'dispositivo' : 'dispositivos'} — ${summary}`}
			>
				{cells.map((category, index) => (
					<span
						key={index}
						className={s.waffleCell}
						style={{ background: category.color }}
						data-dim={selected && selected !== category.key ? '' : undefined}
						title={category.label}
					/>
				))}
			</div>
			<ul className={s.waffleLegend}>
				{data.map((category) => {
					const percent = total ? Math.round((category.value / total) * 100) : 0;
					const isSel = selected === category.key;
					return (
						<li key={category.key}>
							<button
								type="button"
								aria-pressed={isSel}
								onClick={() => onSelect?.(isSel ? null : category.key)}
								className={s.waffleLegendButton}
							>
								<span className={s.waffleDot} style={{ background: category.color }} />
								<span>{category.label}</span>
								<span className={s.waffleCount}>
									{category.value} · {percent}%
								</span>
							</button>
						</li>
					);
				})}
			</ul>
			<p className={s.footnote}>
				Cada célula representa um dispositivo ({total} no total). Clique numa categoria para filtrar
				a lista.
			</p>
		</div>
	);
}
