'use client';

import * as React from 'react';
import { Badge } from '@/components/arc/badge/badge';
import { HoldToConfirm } from '@/components/arc/hold-to-confirm/hold-to-confirm';
import { Input } from '@/components/arc/input/input';
import s from '@/components/arc-app/app.module.css';
import { useRetentionSettings } from '@/hooks/use-retention-settings';
import { Alert, Button, Panel, Surface } from './primitives';

function formatDays(effective: number, allowZero: boolean): string {
	if (effective === 0 && allowZero) return 'Eterno';
	return `${effective} dias`;
}

export function RetentionSettingsMenu() {
	const retention = useRetentionSettings();
	const [open, setOpen] = React.useState(false);

	return (
		<Panel
			title="Retenção de dados"
			description="Janela de retenção dos logs de auditoria e telemetria (super admin)"
		>
			<div className={s.formStack}>
				{(retention.loading || !retention.settings) && (
					<span className={s.footnote}>Carregando…</span>
				)}
				{retention.settings?.map((setting) => (
					<div key={setting.key} className={s.inline}>
						<span>{setting.label}</span>
						<span className={s.footnote}>
							{retention.loading ? '…' : formatDays(setting.effective, setting.allowZero)}
						</span>
						<Badge tone={setting.source === 'override' ? 'info' : 'neutral'}>
							{setting.source === 'override' ? 'Definido no painel' : 'Padrão do ambiente'}
						</Badge>
					</div>
				))}
				<Button
					variant="secondary"
					onClick={() => setOpen(true)}
					disabled={retention.loading || !retention.settings}
				>
					Ajustar
				</Button>
			</div>
			<Surface
				open={open}
				onClose={() => setOpen(false)}
				title="Retenção de dados"
				description="Alterar a retenção exige reconfirmar a senha (super admin)"
			>
				<div className={s.formStack}>
					{retention.settings?.map((setting) => (
						<div key={setting.key} className={s.formStack}>
							<Input
								label={`${setting.label} (dias)`}
								type="number"
								value={retention.drafts[setting.key] ?? ''}
								placeholder={String(setting.effective)}
								onChange={(e) => retention.setDraft(setting.key, e.target.value)}
							/>
							<p className={s.footnote}>
								{setting.description} Faixa: {setting.allowZero ? 0 : setting.min} a {setting.max}{' '}
								dias
								{setting.allowZero ? ' (0 = eterno)' : ''}.
							</p>
							{retention.draftErrors[setting.key] && (
								<Alert tone="danger" title="Valor inválido">
									{retention.draftErrors[setting.key]}
								</Alert>
							)}
						</div>
					))}
					<Input
						label="Senha (reconfirmação)"
						type="password"
						value={retention.password}
						onChange={(e) => retention.setPassword(e.target.value)}
					/>
					<p className={s.footnote}>
						Vigora no próximo ciclo do job de retenção (até 1 hora). Mudanças ficam registradas no
						log de auditoria.
					</p>
					{retention.error && (
						<Alert tone="danger" title="Não foi possível aplicar">
							{retention.error}
						</Alert>
					)}
					<HoldToConfirm
						label="Segure para aplicar a retenção"
						confirmedLabel="Retenção aplicada"
						tone="accent"
						disabled={!retention.canApply || retention.saving}
						confirmed={retention.applied}
						onConfirm={() => {
							void retention.apply();
						}}
					/>
					<span role="status" className={s.footnote}>
						{retention.saving
							? 'Aplicando…'
							: retention.applied
								? 'Retenção atualizada. Vigora no próximo ciclo do job (até 1 hora).'
								: 'Solte antes de concluir para cancelar.'}
					</span>
				</div>
			</Surface>
		</Panel>
	);
}
