/**
 * Observability retention settings (platform super admin).
 * GET  /admin/settings/observability → effective state of the 3 retention keys
 * PUT  /admin/settings/observatory  → password re-confirmation + overrides
 */
import { http } from './http';

export interface RetentionSettingState {
	key: string;
	effective: number;
	source: 'override' | 'env-default';
	updatedBy: string | null;
	updatedAt: string | null;
	label: string;
	description: string;
	min: number;
	max: number;
	allowZero: boolean;
}

export const retentionSettingsService = {
	async get(): Promise<{ data: RetentionSettingState[] }> {
		return http.get('/admin/settings/observability');
	},

	async update(
		password: string,
		overrides: Record<string, number>,
	): Promise<{ data: RetentionSettingState[] }> {
		return http.put('/admin/settings/observability', { password, overrides });
	},
};
