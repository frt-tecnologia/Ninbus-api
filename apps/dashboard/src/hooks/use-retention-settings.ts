'use client';

import * as React from 'react';
import { ApiClientError } from '@/lib/api/http';
import { type RetentionSettingState, retentionSettingsService } from '@/lib/api/settings';
import { qk } from '@/lib/cache/keys';
import { useQuery } from '@/lib/cache/use-query';

/** Draft per key — only keys the user touched are sent on apply. */
type Drafts = Record<string, string>;

export function retentionDraftError(setting: RetentionSettingState, draft: string): string | null {
	const value = Number(draft);
	if (!Number.isInteger(value)) return 'Informe um número inteiro de dias';
	const low = setting.allowZero ? 0 : setting.min;
	if (value < low || value > setting.max) {
		return `Entre ${low} e ${setting.max} dias${setting.allowZero ? ' (0 = eterno)' : ''}`;
	}
	return null;
}

/** Maps the PUT errors to a clear message in pt-BR (senha is the gate). */
function retentionApplyError(err: unknown): string {
	if (err instanceof ApiClientError) {
		if (err.status === 401) return 'Senha incorreta.';
		if (err.status === 429)
			return 'Muitas tentativas com senha errada. Tente novamente em 15 minutos.';
		if (err.status === 400) return err.message;
	}
	return 'Não foi possível aplicar — serviço indisponível';
}

export function useRetentionSettings() {
	const state = useQuery(
		qk.adminRetentionSettings,
		React.useCallback(() => retentionSettingsService.get(), []),
	);
	const settings = state.data?.data ?? null;

	const [drafts, setDrafts] = React.useState<Drafts>({});
	const [password, setPassword] = React.useState('');
	const [saving, setSaving] = React.useState(false);
	const [error, setError] = React.useState<string | null>(null);
	const [applied, setApplied] = React.useState(false);

	React.useEffect(() => {
		if (!applied) {
			setDrafts({});
			setPassword('');
		}
	}, [applied]);

	function setDraft(key: string, value: string) {
		setDrafts((prev) => ({ ...prev, [key]: value }));
	}

	/** Keys the user actually changed (number different from effective). */
	const overrides = React.useMemo(() => {
		if (!settings) return {};
		const changed: Record<string, number> = {};
		for (const setting of settings) {
			const draft = drafts[setting.key];
			if (draft === undefined || draft === '') continue;
			if (retentionDraftError(setting, draft)) continue;
			const value = Number(draft);
			if (value !== setting.effective) changed[setting.key] = value;
		}
		return changed;
	}, [settings, drafts]);

	const draftErrors = React.useMemo(() => {
		if (!settings) return {};
		const errors: Record<string, string> = {};
		for (const setting of settings) {
			const draft = drafts[setting.key];
			if (draft === undefined || draft === '') continue;
			const err = retentionDraftError(setting, draft);
			if (err) errors[setting.key] = err;
		}
		return errors;
	}, [settings, drafts]);

	const canApply =
		!!settings &&
		password !== '' &&
		Object.keys(overrides).length > 0 &&
		Object.keys(draftErrors).length === 0;

	async function apply() {
		setSaving(true);
		setError(null);
		setApplied(false);
		try {
			await retentionSettingsService.update(password, overrides);
			await state.refetch();
			setApplied(true);
		} catch (err) {
			setError(retentionApplyError(err));
		} finally {
			setSaving(false);
		}
	}

	return {
		settings,
		loading: state.loading,
		drafts,
		setDraft,
		draftErrors,
		overrides,
		password,
		setPassword,
		canApply,
		saving,
		error,
		applied,
		apply,
	};
}
