import { describe, expect, test } from 'bun:test';
import type { TargetDeploymentStatus } from '@/types/domain';
import { deploymentTiming, deviceTiming, formatDuration } from './duration';

const T0 = 1_760_000_000_000;
const min = (n: number) => T0 + n * 60_000;
const target = (
	outcome: TargetDeploymentStatus['outcome'],
	startedAt?: number,
	finishedAt?: number,
) => ({ outcome, action: { startedAt, finishedAt } }) as TargetDeploymentStatus;

test('formatDuration', () => {
	expect([undefined, 0, 45, 272, 18_272, 183_600].map(formatDuration)).toEqual([
		'—',
		'0s',
		'45s',
		'4min 32s',
		'5h 04min',
		'2d 3h',
	]);
});

describe('deviceTiming', () => {
	test('separates the update itself from the wait since sending', () => {
		expect(deviceTiming(target('installed', min(300), min(304)), T0)).toEqual({
			updateSeconds: 240,
			sinceSentSeconds: 304 * 60,
		});
	});
	test('no duration while running or canceled', () => {
		expect(deviceTiming(target('in_progress', min(1)), T0)).toEqual({});
		expect(deviceTiming(target('canceled', min(1), min(2)), T0)).toEqual({});
	});
});

describe('deploymentTiming', () => {
	const sent = { createdAt: T0 };
	test('ends at the last device, ignoring individually canceled ones', () => {
		const targets = [
			target('installed', min(1), min(5)),
			target('failed', min(1), min(9)),
			target('canceled'),
		];
		expect(deploymentTiming(sent, targets)).toEqual({ seconds: 540, running: false });
	});
	test('keeps counting while a device is pending', () => {
		const targets = [target('installed', min(1), min(5)), target('pending')];
		expect(deploymentTiming(sent, targets, min(10))).toEqual({ seconds: 600, running: true });
	});
	test('canceled deployment ends at the cancellation', () => {
		expect(deploymentTiming({ ...sent, canceledAt: min(3) }, [target('canceled')])).toEqual({
			seconds: 180,
			running: false,
		});
	});
	test('unknown end of any device → no total', () => {
		const targets = [target('installed', min(1), min(5)), target('installed')];
		expect(deploymentTiming(sent, targets)).toBeNull();
	});
});
