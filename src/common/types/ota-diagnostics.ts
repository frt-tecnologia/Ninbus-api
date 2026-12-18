/**
 * OTA diagnostics — WHY a device is stuck or failed, as stable codes.
 *
 * Two sources, both pure (no I/O):
 *  - `device`:   the firmware said it (contract: Ninbus-v4 ADR 0022 — message
 *                prefixes matched case-insensitively);
 *  - `inferred`: deduced from the hawkBit status history of firmware that does
 *                not send the contract yet. hawkBit only records a new
 *                `retrieved` when the previous entry is NOT `retrieved`, so a
 *                `retrieved` newer than the device's last feedback means the
 *                device came back for the deployment without finishing it.
 *
 * Clients localize `code`/`reason`; `describeOtaDiagnostic()` is the pt-BR
 * fallback used as `message`. Catalog: docs/hawkbit-status-flow-mapping.md.
 */

export const OTA_DIAGNOSTIC_CODES = [
	'download_retry',
	'download_exhausted',
	'waiting_controller',
	'controller_not_found',
	'controller_apply_failed',
	'staging_failed',
	'artifact_invalid',
	'firmware_not_applied',
	'device_error',
	'quota_near',
] as const;
export type OtaDiagnosticCode = (typeof OTA_DIAGNOSTIC_CODES)[number];

/** Codes of a device still working on the deployment (not terminal). */
export const ACTIVE_OTA_DIAGNOSTICS: ReadonlySet<OtaDiagnosticCode> = new Set([
	'download_retry',
	'waiting_controller',
]);

/** hawkBit `maxStatusEntriesPerAction` (upstream default; not overridden in compose). */
export const HAWKBIT_MAX_STATUS_ENTRIES = 1000;
export const QUOTA_WARN_ENTRIES = 800;

export interface OtaDiagnostic {
	code: OtaDiagnosticCode;
	source: 'device' | 'inferred';
	/** waiting_controller: not_detected | connect_failed | bench_mode.
	 *  staging_failed: format | open | reopen | write | close | init | finish | invalid. */
	reason?: string;
	attempt?: number;
	errorCode?: number;
	bytesReceived?: number;
	bytesTotal?: number;
	/** Server time (ms) of the status entry that revealed the condition. */
	since?: number;
	/** hawkBit status entries recorded for this action (quota visibility). */
	statusEntries?: number;
	quotaNear?: boolean;
	/** Raw device text, when the condition came from a device message. */
	deviceMessage?: string;
}

interface StatusEntry {
	type: string;
	messages?: string[];
	reportedAt?: number | null;
}

type Parsed = Omit<OtaDiagnostic, 'source' | 'since'>;

const num = (s: string | undefined): number | undefined =>
	s === undefined ? undefined : Number.parseInt(s, 10);

const RX = {
	dlRetry: /^downloading artifact \(attempt (\d+), last rc=(-?\d+) at (\d+)\/(\d+) B\)/i,
	ctrlWait: /^waiting for controller: (not detected|connect failed|bench mode) \(attempt (\d+)\)/i,
	ctrlAbsent: /^controller not found after (\d+) attempts/i,
	dlExhausted: /^download failed after (\d+) attempts \(last rc=(-?\d+)\)/i,
	staging: /^(?:caminho )?staging (?:(\w+) )?(?:failed|falhou|invalido)(?:.*?\brc=(-?\d+))?/i,
	artifact:
		/^(sha256 mismatch|sha256 hex invalida|artefato tar invalido|stream fora de ordem|unknown artifact type)/i,
};

/** Parse one device message of the diagnostic contract (or a known failure text). */
export function parseOtaDeviceMessage(message: string): Parsed | null {
	const msg = message.trim();
	let m = RX.dlRetry.exec(msg);
	if (m) {
		return {
			code: 'download_retry',
			attempt: num(m[1]),
			errorCode: num(m[2]),
			bytesReceived: num(m[3]),
			bytesTotal: num(m[4]),
			deviceMessage: msg,
		};
	}
	m = RX.ctrlWait.exec(msg);
	if (m) {
		const reason = m[1]!.toLowerCase().replace(/ /g, '_');
		return { code: 'waiting_controller', reason, attempt: num(m[2]), deviceMessage: msg };
	}
	m = RX.ctrlAbsent.exec(msg);
	if (m) return { code: 'controller_not_found', attempt: num(m[1]), deviceMessage: msg };
	m = RX.dlExhausted.exec(msg);
	if (m) {
		return {
			code: 'download_exhausted',
			attempt: num(m[1]),
			errorCode: num(m[2]),
			deviceMessage: msg,
		};
	}
	m = RX.staging.exec(msg);
	if (m) {
		const reason = (m[1] ?? 'invalid').toLowerCase();
		return { code: 'staging_failed', reason, errorCode: num(m[2]), deviceMessage: msg };
	}
	if (RX.artifact.test(msg)) return { code: 'artifact_invalid', deviceMessage: msg };
	if (/^controller apply failed/i.test(msg)) {
		return { code: 'controller_apply_failed', deviceMessage: msg };
	}
	if (/^firmware was not applied by bootloader/i.test(msg)) {
		return { code: 'firmware_not_applied', deviceMessage: msg };
	}
	return null;
}

const text = (e: StatusEntry | undefined): string => (e?.messages ?? []).join(' ').trim();
const isServerEntry = (e: StatusEntry): boolean =>
	e.type === 'retrieved' || /^update server:/i.test(text(e));
const isDownloadStart = (e: StatusEntry): boolean => /^downloading artifact/i.test(text(e));
const at = (e: StatusEntry | undefined): number | undefined =>
	typeof e?.reportedAt === 'number' && e.reportedAt > 0 ? e.reportedAt : undefined;

function diagnoseFailure(latest: StatusEntry): OtaDiagnostic {
	const msg = text(latest);
	const parsed = parseOtaDeviceMessage(msg);
	return {
		...(parsed ?? { code: 'device_error', deviceMessage: msg || undefined }),
		source: 'device',
		since: at(latest),
	};
}

/** Download retry / controller wait from the device's last feedback. */
function diagnoseActive(history: StatusEntry[]): OtaDiagnostic | null {
	const latest = history[0]!;
	const idx = history.findIndex((e) => !isServerEntry(e));
	if (idx < 0) return null;
	const last = history[idx]!;
	const explicit = parseOtaDeviceMessage(text(last));
	if (explicit?.code === 'waiting_controller') {
		return { ...explicit, source: 'device', since: at(last) };
	}
	const cameBack = idx > 0 && latest.type === 'retrieved';
	const newestStart = history.find(isDownloadStart);
	const starts = history.filter(isDownloadStart).length;
	const startInfo = newestStart ? parseOtaDeviceMessage(text(newestStart)) : null;
	const attemptSoFar = startInfo?.attempt ?? starts;

	if (last.type === 'download' || last.type === 'downloaded') {
		if (cameBack) {
			// The attempt broke (or verify failed) and the device is fetching again.
			return {
				code: 'download_retry',
				source: 'inferred',
				attempt: attemptSoFar + 1,
				since: at(latest),
			};
		}
		if (startInfo?.code === 'download_retry') {
			return { ...startInfo, source: 'device', since: at(newestStart) };
		}
		if (starts >= 2) {
			return {
				code: 'download_retry',
				source: 'inferred',
				attempt: starts,
				since: at(newestStart),
			};
		}
		return null;
	}
	if (cameBack && last.type === 'running' && /^processing artifact/i.test(text(last))) {
		// Verified, then deferred without feedback: controller missing on CAN.
		return { code: 'waiting_controller', source: 'inferred', since: at(latest) };
	}
	return null;
}

/**
 * Diagnose one action from its status history (NEWEST FIRST, as hawkBit lists it).
 * `statusEntries` is the hawkBit `total` for the action, when known.
 */
export function diagnoseOtaAction(
	history: StatusEntry[],
	statusEntries?: number,
): OtaDiagnostic | null {
	const latest = history[0];
	if (!latest) return null;
	let diag: OtaDiagnostic | null = null;
	if (latest.type === 'error' || latest.type === 'warning') diag = diagnoseFailure(latest);
	else if (!['finished', 'canceled', 'canceling', 'cancel_rejected'].includes(latest.type)) {
		diag = diagnoseActive(history);
	}
	const quotaNear = typeof statusEntries === 'number' && statusEntries >= QUOTA_WARN_ENTRIES;
	if (!quotaNear) return diag;
	if (!diag) return { code: 'quota_near', source: 'inferred', statusEntries, quotaNear: true };
	return { ...diag, statusEntries, quotaNear: true };
}

const REASON_PT: Record<string, string> = {
	not_detected: 'controlador não detectado',
	connect_failed: 'falha ao conectar no controlador',
	bench_mode: 'modo bancada ativo',
};

/** pt-BR fallback text (clients should localize `code`/`reason` instead). */
export function describeOtaDiagnostic(d: OtaDiagnostic): string {
	const attempt = d.attempt ? ` · tentativa ${d.attempt}` : '';
	switch (d.code) {
		case 'download_retry': {
			const where =
				d.bytesReceived !== undefined && d.bytesTotal
					? ` (a anterior parou em ${Math.round((100 * d.bytesReceived) / d.bytesTotal)}%)`
					: '';
			return `Baixando novamente${attempt}${where}`;
		}
		case 'waiting_controller': {
			const why = d.reason ? ` (${REASON_PT[d.reason] ?? d.reason})` : '';
			return `Aguardando o controlador no CAN${why}${attempt}`;
		}
		case 'controller_not_found':
			return `Controlador não encontrado após ${d.attempt ?? '?'} tentativas`;
		case 'download_exhausted':
			return `Download falhou após ${d.attempt ?? '?'} tentativas`;
		case 'controller_apply_failed':
			return 'O controlador não confirmou a atualização';
		case 'staging_failed':
			return `Falha na memória do dispositivo ao preparar a atualização (${d.reason ?? 'staging'})`;
		case 'artifact_invalid':
			return 'Arquivo de atualização inválido ou corrompido';
		case 'firmware_not_applied':
			return 'O bootloader não aplicou o novo firmware';
		case 'quota_near':
			return `Histórico de status perto do limite do servidor (${d.statusEntries} de ${HAWKBIT_MAX_STATUS_ENTRIES})`;
		default:
			return d.deviceMessage ? `Erro do dispositivo: ${d.deviceMessage}` : 'Erro do dispositivo';
	}
}
