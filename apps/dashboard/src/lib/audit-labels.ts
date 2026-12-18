import type { ActivityLogEntry } from '@/lib/api/observability';

export const AUDIT_ACTION_LABELS: Record<string, string> = {
	'company.created': 'Criou a empresa',
	'company.updated': 'Atualizou a empresa',
	'company.deleted': 'Excluiu a empresa',
	'company.suspended': 'Suspendeu a empresa',
	'company.activated': 'Reativou a empresa',
	'category.created': 'Criou o grupo',
	'category.updated': 'Atualizou o grupo',
	'category.deleted': 'Excluiu o grupo',
	'member.added': 'Adicionou o membro',
	'member.role_changed': 'Alterou o papel do membro',
	'member.removed': 'Removeu o membro',
	'designation.created': 'Convidou o usuário',
	'designation.cancelled': 'Revogou o convite',
	'designation.claimed': 'Aceitou o convite',
	'device.provisioned': 'Provisionou o dispositivo',
	'device.claimed': 'Vinculou o dispositivo à empresa',
	'device.unclaimed': 'Removeu o dispositivo da empresa',
	'device.deprovisioned': 'Desprovisionou o dispositivo',
	'device.renamed': 'Alterou o nome do dispositivo',
	'device.category_changed': 'Moveu o dispositivo de grupo',
	'device.linked': 'Vinculou o dispositivo ao hawkBit',
	'deployment.created': 'Criou a atualização',
	'deployment.deleted': 'Excluiu a atualização',
	'deployment.canceled': 'Cancelou a atualização',
	'deployment.action_cancelled': 'Cancelou a atualização em um dispositivo',
	'artifact.uploaded': 'Enviou o artefato',
	'artifact.deleted': 'Excluiu o artefato',
	'artifact.renamed': 'Renomeou a release',
	'firmware.published': 'Publicou a release',
	'firmware.unpublished': 'Retirou a release de circulação',
	'firmware.deleted': 'Excluiu a release',
	'firmware.deploy_forced': 'Forçou o deploy da release',
	'firmware.artifact_downloaded': 'Baixou o artefato da release',
	'user.registered': 'Criou a conta',
	'settings.updated': 'Alterou a configuração',
};

export function auditActionLabel(action: string): string {
	return AUDIT_ACTION_LABELS[action] ?? action;
}

interface AuditEventLike {
	action: string;
	entityLabel?: string | null;
	metadata?: Record<string, unknown> | null;
}

function formatValue(v: unknown): string | null {
	if (Array.isArray(v)) return v.length ? v.map(String).join(', ') : null;
	if (typeof v === 'string' && v.length > 0) return v;
	return null;
}

export function auditEventDetail(e: AuditEventLike): string | null {
	const m = e.metadata ?? {};
	const from = formatValue(m.from);
	const to = formatValue(m.to);
	if (from !== null || to !== null) {
		const prefix = typeof m.key === 'string' && m.key ? `${m.key}: ` : '';
		return `${prefix}${from ?? 'nenhum'} → ${to ?? 'nenhum'}`;
	}
	if (typeof m.serialNumber === 'string' && m.serialNumber) return `SN ${m.serialNumber}`;
	if (typeof m.role === 'string' && m.role) return `papel: ${m.role}`;
	if (typeof m.hawkbitTargetId === 'string' && m.hawkbitTargetId) {
		return `target ${m.hawkbitTargetId}`;
	}
	if (typeof m.actionId === 'string' && m.actionId) {
		return `ação ${m.actionId}${m.targetId ? ` · target ${String(m.targetId)}` : ''}`;
	}
	const version = formatValue(m.version);
	if (version !== null) return `${version}${formatValue(m.type) ? ` (${String(m.type)})` : ''}`;
	if (typeof m.count === 'number') return `${m.count}`;
	return null;
}

export function auditEventTitle(e: AuditEventLike): string {
	return [auditActionLabel(e.action), e.entityLabel ?? undefined, auditEventDetail(e) ?? undefined]
		.filter(Boolean)
		.join(' · ');
}

export function describeAuditEvent(e: ActivityLogEntry): { title: string; detail: string | null } {
	return { title: auditActionLabel(e.action), detail: auditEventDetail(e) };
}
