/**
 * OTA diagnostics — goldens for the firmware contract (Ninbus-v4 ADR 0022)
 * and inference from real hawkBit histories (bench actions 31/35).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	ACTIVE_OTA_DIAGNOSTICS,
	describeOtaDiagnostic,
	diagnoseOtaAction,
	OTA_DIAGNOSTIC_CODES,
	type OtaDiagnostic,
	parseOtaDeviceMessage,
} from './ota-diagnostics';

const RETRIEVED =
	'Update Server: Target retrieved update action and should start now the download.';
let seq = 1000;
/** Build a NEWEST-FIRST history from an oldest-first list of [type, message]. */
function history(...entries: [string, string][]) {
	return entries.map(([type, msg]) => ({ type, messages: [msg], reportedAt: ++seq })).reverse();
}

describe('parseOtaDeviceMessage — firmware contract', () => {
	test('download retry carries attempt, rc and bytes', () => {
		expect(
			parseOtaDeviceMessage('downloading artifact (attempt 3, last rc=-116 at 20480/40960 B)'),
		).toMatchObject({
			code: 'download_retry',
			attempt: 3,
			errorCode: -116,
			bytesReceived: 20480,
			bytesTotal: 40960,
		});
	});

	test('waiting for controller: every reason', () => {
		expect(parseOtaDeviceMessage('waiting for controller: not detected (attempt 1)')).toMatchObject(
			{
				code: 'waiting_controller',
				reason: 'not_detected',
				attempt: 1,
			},
		);
		expect(
			parseOtaDeviceMessage('Waiting for controller: connect failed (attempt 7)')?.reason,
		).toBe('connect_failed');
		expect(parseOtaDeviceMessage('waiting for controller: bench mode (attempt 2)')?.reason).toBe(
			'bench_mode',
		);
	});

	test('budget exhausted messages', () => {
		expect(parseOtaDeviceMessage('controller not found after 720 attempts (24 h)')).toMatchObject({
			code: 'controller_not_found',
			attempt: 720,
		});
		expect(parseOtaDeviceMessage('download failed after 72 attempts (last rc=-5)')).toMatchObject({
			code: 'download_exhausted',
			attempt: 72,
			errorCode: -5,
		});
	});

	test('staging failures, new and legacy texts', () => {
		expect(parseOtaDeviceMessage('staging format failed rc=-5 part=firmware')).toMatchObject({
			code: 'staging_failed',
			reason: 'format',
			errorCode: -5,
		});
		expect(parseOtaDeviceMessage('staging format falhou')).toMatchObject({
			code: 'staging_failed',
			reason: 'format',
		});
		expect(parseOtaDeviceMessage('staging open falhou')?.reason).toBe('open');
		expect(parseOtaDeviceMessage('staging init failed')?.reason).toBe('init');
		expect(parseOtaDeviceMessage('caminho staging invalido')?.reason).toBe('invalid');
	});

	test('other known failures and unknown text', () => {
		expect(parseOtaDeviceMessage('sha256 mismatch')?.code).toBe('artifact_invalid');
		expect(parseOtaDeviceMessage('artefato TAR invalido')?.code).toBe('artifact_invalid');
		expect(parseOtaDeviceMessage('controller apply failed')?.code).toBe('controller_apply_failed');
		expect(parseOtaDeviceMessage('firmware was not applied by bootloader')?.code).toBe(
			'firmware_not_applied',
		);
		expect(parseOtaDeviceMessage('downloading artifact')).toBeNull();
		expect(parseOtaDeviceMessage('configuration applied')).toBeNull();
	});
});

describe('diagnoseOtaAction — history', () => {
	test('POS incident: processing artifact then retrieved → waiting_controller (inferred)', () => {
		const h = history(
			['running', 'Update Server: Assignment initiated by user'],
			['retrieved', RETRIEVED],
			['download', 'downloading artifact'],
			['download', 'downloading 100%'],
			['downloaded', 'download complete'],
			['running', 'processing artifact'],
			['retrieved', RETRIEVED],
		);
		expect(diagnoseOtaAction(h)).toMatchObject({ code: 'waiting_controller', source: 'inferred' });
	});

	test('controller apply in progress (no retrieved after processing) → no diagnostic', () => {
		const h = history(['retrieved', RETRIEVED], ['running', 'processing artifact']);
		expect(diagnoseOtaAction(h)).toBeNull();
	});

	test('bench action 31: broken downloads → download_retry with attempt count', () => {
		const h = history(
			['retrieved', RETRIEVED],
			['download', 'downloading artifact'],
			['retrieved', RETRIEVED],
			['download', 'downloading artifact'],
			['retrieved', RETRIEVED],
		);
		expect(diagnoseOtaAction(h)).toMatchObject({
			code: 'download_retry',
			source: 'inferred',
			attempt: 3,
		});
	});

	test('bench action 35: full re-downloads → download_retry while downloading again', () => {
		const h = history(
			['retrieved', RETRIEVED],
			['download', 'downloading artifact'],
			['downloaded', 'download complete'],
			['running', 'processing artifact'],
			['retrieved', RETRIEVED],
			['download', 'downloading artifact'],
			['download', 'downloading 50%'],
		);
		expect(diagnoseOtaAction(h)).toMatchObject({ code: 'download_retry', attempt: 2 });
	});

	test('first, healthy download → no diagnostic', () => {
		const h = history(['retrieved', RETRIEVED], ['download', 'downloading 25%']);
		expect(diagnoseOtaAction(h)).toBeNull();
	});

	test('explicit device messages win and survive a later retrieved', () => {
		const wait = history(
			['running', 'processing artifact'],
			['running', 'waiting for controller: connect failed (attempt 4)'],
			['retrieved', RETRIEVED],
		);
		expect(diagnoseOtaAction(wait)).toMatchObject({
			code: 'waiting_controller',
			source: 'device',
			reason: 'connect_failed',
			attempt: 4,
		});
		const dl = history(
			['download', 'downloading artifact (attempt 2, last rc=-116 at 100/400 B)'],
			['download', 'downloading 25%'],
		);
		expect(diagnoseOtaAction(dl)).toMatchObject({
			code: 'download_retry',
			source: 'device',
			attempt: 2,
			errorCode: -116,
		});
	});

	test('closed failure → failure code; unknown text → device_error', () => {
		expect(diagnoseOtaAction(history(['error', 'staging format falhou']))).toMatchObject({
			code: 'staging_failed',
			source: 'device',
		});
		expect(diagnoseOtaAction(history(['error', 'something odd']))).toMatchObject({
			code: 'device_error',
			deviceMessage: 'something odd',
		});
	});

	test('finished / canceled → no diagnostic', () => {
		expect(diagnoseOtaAction(history(['finished', 'configuration applied']))).toBeNull();
		expect(diagnoseOtaAction(history(['canceled', 'Update Server: A force quit']))).toBeNull();
	});

	test('quota: near limit flags the diagnostic or stands alone', () => {
		const h = history(['retrieved', RETRIEVED], ['download', 'downloading 25%']);
		expect(diagnoseOtaAction(h, 850)).toMatchObject({ code: 'quota_near', statusEntries: 850 });
		const retry = history(['download', 'downloading artifact'], ['retrieved', RETRIEVED]);
		expect(diagnoseOtaAction(retry, 900)).toMatchObject({
			code: 'download_retry',
			quotaNear: true,
		});
		expect(diagnoseOtaAction(h, 799)).toBeNull();
	});

	test('empty history → null', () => {
		expect(diagnoseOtaAction([])).toBeNull();
	});
});

describe('describeOtaDiagnostic', () => {
	test('every code has a pt-BR text', () => {
		for (const code of OTA_DIAGNOSTIC_CODES) {
			const d: OtaDiagnostic = { code, source: 'device', attempt: 2, statusEntries: 900 };
			expect(describeOtaDiagnostic(d).length).toBeGreaterThan(5);
		}
	});

	test('readable texts', () => {
		expect(
			describeOtaDiagnostic({
				code: 'waiting_controller',
				source: 'device',
				reason: 'not_detected',
				attempt: 3,
			}),
		).toBe('Aguardando o controlador no CAN (controlador não detectado) · tentativa 3');
		expect(
			describeOtaDiagnostic({
				code: 'download_retry',
				source: 'device',
				attempt: 2,
				bytesReceived: 50,
				bytesTotal: 200,
			}),
		).toBe('Baixando novamente · tentativa 2 (a anterior parou em 25%)');
	});

	test('active set only holds non-terminal codes', () => {
		expect([...ACTIVE_OTA_DIAGNOSTICS].sort()).toEqual(['download_retry', 'waiting_controller']);
	});
});

describe('client catalog', () => {
	test('every diagnostic code is documented in hawkbit-status-flow-mapping.md §11', () => {
		const doc = readFileSync(
			join(import.meta.dir, '../../../docs/hawkbit-status-flow-mapping.md'),
			'utf8',
		);
		const catalog = doc.slice(doc.indexOf('## 11. OTA diagnostics'));
		for (const code of OTA_DIAGNOSTIC_CODES) expect(catalog).toContain(`| \`${code}\` |`);
	});
});
