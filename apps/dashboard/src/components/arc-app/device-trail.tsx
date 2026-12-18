'use client';
/**
 * Device trail in ONE deployment — every hawkBit status report the device
 * sent for this deployment's action (newest first), plus the current OTA
 * `diagnostic` in evidence. Opened from the deployment's device list; same
 * data the mobile app reads (GET …/targets/:controllerId/status-trail).
 */
import * as React from 'react';
import { Timeline, type TimelineEvent } from '@/components/arc/timeline/timeline';
import { useFetch } from '@/hooks/useFetch';
import { ApiClientError, deploymentService } from '@/lib/api';
import type { OtaDiagnostic, StatusTrailEntry, TargetDeploymentStatus } from '@/types/domain';
import s from './app.module.css';
import { Guard } from './page-head';
import { Alert, Button, Status } from './primitives';

/** hawkBit status type → pt-BR (what the device/server reported). */
const REPORT_LABEL: Record<string, string> = {
	retrieved: 'Recebido pelo dispositivo',
	download: 'Baixando',
	downloaded: 'Download concluído',
	running: 'Em execução',
	finished: 'Concluído',
	error: 'Erro',
	warning: 'Aviso',
	canceling: 'Cancelando',
	canceled: 'Cancelado',
	cancel_rejected: 'Cancelamento recusado',
	scheduled: 'Agendado',
	wait_for_confirmation: 'Aguardando confirmação',
};

/** Codes that end the update on the device (the rest are still in progress). */
const TERMINAL = new Set([
	'controller_not_found',
	'download_exhausted',
	'controller_apply_failed',
	'staging_failed',
	'artifact_invalid',
	'firmware_not_applied',
	'device_error',
]);

const toneOf = (e: StatusTrailEntry): TimelineEvent['tone'] => {
	if (e.type === 'error' || e.phase === 'error') return 'danger';
	if (e.type === 'finished' || e.phase === 'installed') return 'success';
	return 'neutral';
};

const toEvent = (e: StatusTrailEntry, i: number): TimelineEvent => {
	const label = REPORT_LABEL[e.type ?? ''] ?? e.type ?? e.phase;
	const message = (e.messages ?? []).filter(Boolean).join(' · ') || e.displayMessage || '';
	return {
		id: String(e.id ?? i),
		at: typeof e.reportedAt === 'string' ? e.reportedAt : Number(e.reportedAt ?? 0),
		title: e.progress != null ? `${label} · ${e.progress}%` : label,
		meta: message && message !== e.type ? message : undefined,
		tone: toneOf(e),
	};
};

function DiagnosticAlert({ diagnostic, text }: { diagnostic: OtaDiagnostic; text: string }) {
	const probable = diagnostic.source === 'inferred' ? ' (provável)' : '';
	return (
		<Alert
			tone={TERMINAL.has(diagnostic.code) ? 'danger' : 'info'}
			title={`${text || 'Situação do dispositivo'}${probable}`}
		>
			{diagnostic.since ? `Desde ${new Date(diagnostic.since).toLocaleString('pt-BR')}` : null}
		</Alert>
	);
}

export function DeviceTrailDetails({
	companyId,
	deploymentId,
	target,
	onOpenDevice,
}: {
	companyId: string;
	deploymentId: string;
	target: TargetDeploymentStatus;
	onOpenDevice?: () => void;
}) {
	// 404 = the device has no action in this deployment (e.g. cancelled before
	// it polled): an empty history, not a failure.
	const res = useFetch(
		React.useCallback(
			() =>
				deploymentService
					.statusTrail(companyId, deploymentId, target.controllerId)
					.catch((e: unknown) => {
						if (e instanceof ApiClientError && e.status === 404) return null;
						throw e;
					}),
			[companyId, deploymentId, target.controllerId],
		),
		[companyId, deploymentId, target.controllerId],
		false,
	);
	const trail = res.data;
	const events = (trail?.trail ?? []).map(toEvent);

	// The pt-BR text ships in action.message whenever the row has a diagnostic.
	const rowDiag = target.action?.diagnostic;
	const diagnostic = trail?.diagnostic ?? rowDiag;
	const diagText =
		rowDiag && rowDiag.code === diagnostic?.code ? (target.action?.message ?? '') : '';

	return (
		<div className={s.formStack}>
			<div className={s.inline}>
				<code className={s.mono}>{trail?.serialDisplay ?? target.serialDisplay ?? '—'}</code>
				<Status value={trail?.phase ?? target.action?.phase ?? 'unknown'} />
			</div>
			{diagnostic && <DiagnosticAlert diagnostic={diagnostic} text={diagText} />}
			<h3>Histórico de reportes nesta atualização</h3>
			<Guard
				loading={res.loading}
				error={res.error}
				empty={!res.error && events.length === 0}
				emptyTitle="Nenhum reporte deste dispositivo nesta atualização"
				onRetry={res.refetch}
			>
				<Timeline
					events={events}
					now={Date.now()}
					label="Reportes do dispositivo nesta atualização"
					locale="pt-BR"
					timeZone="America/Recife"
					scrollToNew={false}
				/>
			</Guard>
			{onOpenDevice && (
				<Button variant="secondary" onClick={onOpenDevice}>
					Abrir cadastro do dispositivo
				</Button>
			)}
		</div>
	);
}
