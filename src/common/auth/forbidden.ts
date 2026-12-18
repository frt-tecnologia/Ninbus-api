/**
 * Standard 403 bodies for company-scoped permission checks.
 *
 * Every denial carries the legacy `error` + `message` pair (old clients show
 * their own generic text on any 403) plus a machine-readable `code` and the
 * missing capability / role, so a client can explain or hide the action.
 * `message` is pt-BR and safe to show to the end user as is.
 */
import {
	type Capability,
	type CompanyRole,
	MINIMUM_ROLE_FOR,
	normalizeRole,
	ROLE_LABELS,
} from './capabilities';

export const FORBIDDEN_CODES = {
	notMember: 'NOT_MEMBER',
	companySuspended: 'COMPANY_SUSPENDED',
	missingCapability: 'MISSING_CAPABILITY',
	roleInsufficient: 'ROLE_INSUFFICIENT',
	superAdminRequired: 'SUPER_ADMIN_REQUIRED',
} as const;

/** What each capability lets the user do — completes "Seu cargo não permite …". */
export const CAPABILITY_ACTIONS: Record<Capability, string> = {
	'devices.read': 'consultar dispositivos',
	'devices.write': 'registrar ou editar dispositivos',
	'devices.delete': 'excluir dispositivos',
	'groups.manage': 'gerenciar grupos de dispositivos',
	'members.manage': 'gerenciar membros da empresa',
	'rollouts.create': 'criar atualizações ou enviar artefatos',
	'rollouts.abort': 'cancelar atualizações',
	'rollouts.delete': 'excluir atualizações do histórico',
	'releases.publish': 'publicar firmware',
	'releases.delete': 'excluir artefatos ou firmware',
	'company.settings': 'alterar as configurações da empresa',
	'company.delete': 'excluir a empresa',
	'audit.read': 'consultar a auditoria',
};

export interface ForbiddenBody {
	error: 'Forbidden';
	code: string;
	message: string;
	capability?: string;
	role?: string;
	requiredRole?: string;
}

const label = (role: string | null | undefined) => {
	const normalized = role ? normalizeRole(role) : null;
	return normalized ? ROLE_LABELS[normalized] : (role ?? 'sem cargo');
};

export const notMember = (): ForbiddenBody => ({
	error: 'Forbidden',
	code: FORBIDDEN_CODES.notMember,
	message: 'Você não é membro desta empresa.',
});

export const companySuspended = (): ForbiddenBody => ({
	error: 'Forbidden',
	code: FORBIDDEN_CODES.companySuspended,
	message: 'Esta empresa está suspensa: alterações estão bloqueadas.',
});

export const missingCapability = (capability: Capability, role: string): ForbiddenBody => ({
	error: 'Forbidden',
	code: FORBIDDEN_CODES.missingCapability,
	message: `Seu cargo (${label(role)}) não permite ${CAPABILITY_ACTIONS[capability]} nesta empresa.`,
	capability,
	role,
	requiredRole: MINIMUM_ROLE_FOR[capability],
});

export const roleInsufficient = (role: string, requiredRole: string): ForbiddenBody => ({
	error: 'Forbidden',
	code: FORBIDDEN_CODES.roleInsufficient,
	message: `Seu cargo (${label(role)}) não permite esta ação. Cargo mínimo: ${label(requiredRole)}.`,
	role,
	requiredRole: requiredRole as CompanyRole,
});
