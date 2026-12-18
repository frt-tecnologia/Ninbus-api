/**
 * Observability retention settings — the registry consumed by the admin
 * endpoints (GET/PUT /api/admin/settings/observability) and the hourly
 * retention job. Values are runtime-editable by super admin (with password
 * re-confirmation); the env values below are bootstrap defaults ONLY
 * (per the single env.ts source of truth — zero process.env reads here).
 */
import { env } from '@common/config/env';
import type {
	RuntimeSettingDefinition,
	RuntimeSettingState,
} from '@common/settings/runtime-settings';

export const AUTH_EVENTS_RETENTION = {
	key: 'obs_auth_events_retention_days',
	envDefault: env.OBS_AUTH_EVENTS_RETENTION_DAYS ?? 60,
	min: 7,
	max: 3650,
	allowZero: false,
	label: 'Retenção de eventos de autenticação (dias)',
	description:
		'Login/logout/presença SSE (auth_events, particionada mensal). Meses expirados são ' +
		'DROPados em O(1) pelo job horário. Padrão: 60 dias.',
} satisfies RuntimeSettingDefinition;

export const CONNECTIONS_RETENTION = {
	key: 'obs_connections_retention_days',
	envDefault: env.OBS_CONNECTIONS_RETENTION_DAYS ?? 90,
	min: 7,
	max: 3650,
	allowZero: false,
	label: 'Retenção de telemetria de conexões (dias)',
	description:
		'Transições online/offline (device_connections). Padrão: 90 dias. Aplica-se no próximo ciclo (≤1h).',
} satisfies RuntimeSettingDefinition;

export const ACTIVITY_LOG_RETENTION = {
	key: 'obs_activity_log_retention_days',
	envDefault: env.OBS_ACTIVITY_LOG_RETENTION_DAYS ?? 0,
	min: 7,
	max: 3650,
	allowZero: true,
	label: 'Retenção do log de auditoria (dias)',
	description:
		'activity_log (tier rico). 0 = ETERNO (padrão — é o log de auditoria). Quando > 0, ' +
		'linhas antigas são removidas em lotes. Mudanças aqui são auditadas (settings.updated).',
} satisfies RuntimeSettingDefinition;

/** The registry — drives validation, the UI and the job. Order = UI order. */
export const OBSERVABILITY_SETTINGS: RuntimeSettingDefinition[] = [
	AUTH_EVENTS_RETENTION,
	CONNECTIONS_RETENTION,
	ACTIVITY_LOG_RETENTION,
];

/** One entry of the GET response — registry metadata + effective state. */
export interface ObservabilitySettingView extends RuntimeSettingState {
	label: string;
	description: string;
	min: number;
	max: number;
	allowZero: boolean;
}
