/**
 * Per-device outcome of a deployment — regression for the cancelled-deploy
 * report: a device that was OFF when the deployment was cancelled must come
 * back as "canceled", never as a success derived from its current state.
 */
import { describe, expect, test } from 'bun:test';
import { outcomeOfAction, resolveDeviceOutcome } from './trail-helpers';

const action = (over: Record<string, unknown> = {}) => ({
	id: 1116,
	type: 'update',
	active: true,
	status: 'running',
	phase: 'assigned',
	progress: null as number | null,
	message: 'assigned',
	...over,
});

describe('outcomeOfAction', () => {
	test('maps phases to outcomes', () => {
		expect(outcomeOfAction(action({ phase: 'installed', active: false }))).toBe('installed');
		expect(outcomeOfAction(action({ phase: 'error', active: false }))).toBe('failed');
		expect(outcomeOfAction(action({ phase: 'canceled', active: false }))).toBe('canceled');
		expect(outcomeOfAction(action({ phase: 'downloading' }))).toBe('in_progress');
		expect(outcomeOfAction(action({ phase: 'assigned' }))).toBe('pending');
		expect(outcomeOfAction(null)).toBe('unknown');
	});
	test('a cancel-type action reads as canceled even with an unknown phase', () => {
		expect(outcomeOfAction(action({ type: 'cancel', phase: 'unknown', active: false }))).toBe(
			'canceled',
		);
	});
});

describe('resolveDeviceOutcome — deployment cancelled', () => {
	test('device off (never picked it up) → canceled', () => {
		const r = resolveDeviceOutcome(action({ phase: 'assigned' }), true);
		expect(r.outcome).toBe('canceled');
		expect(r.action?.status).toBe('canceled');
		expect(r.action?.active).toBe(false);
	});
	test('hawkBit data gone (DS deleted after artifact removal) → synthesized canceled', () => {
		const r = resolveDeviceOutcome(null, true);
		expect(r.outcome).toBe('canceled');
		expect(r.action).toMatchObject({ type: 'cancel', status: 'canceled', phase: 'canceled' });
	});
	test('device mid-download → canceled', () => {
		expect(resolveDeviceOutcome(action({ phase: 'downloading' }), true).outcome).toBe('canceled');
	});
	test('device that already installed stays installed (sticky success)', () => {
		const a = action({ phase: 'installed', active: false, status: 'finished' });
		const r = resolveDeviceOutcome(a, true);
		expect(r.outcome).toBe('installed');
		expect(r.action).toBe(a);
	});
	test('device that failed stays failed', () => {
		expect(resolveDeviceOutcome(action({ phase: 'error', active: false }), true).outcome).toBe(
			'failed',
		);
	});
});

describe('resolveDeviceOutcome — deployment not cancelled', () => {
	test('keeps the action untouched', () => {
		const a = action({ phase: 'downloading' });
		const r = resolveDeviceOutcome(a, false);
		expect(r.outcome).toBe('in_progress');
		expect(r.action).toBe(a);
	});
	test('no action → unknown (never inferred from the device state)', () => {
		expect(resolveDeviceOutcome(null, false)).toEqual({ outcome: 'unknown', action: null });
	});
});
