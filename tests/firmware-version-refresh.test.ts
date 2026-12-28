import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { eq } from 'drizzle-orm';
import { hawkbitConfig } from '../src/common/config/hawkbit';
import { db } from '../src/common/db';
import { devices } from '../src/common/db/schema';
import { hawkbitTargets } from '../src/common/hawkbit/client';
import {
	SETTLE_WINDOW_MS,
	settlingDeviceIds,
	syncFirmwareVersions,
} from '../src/modules/devices/firmware-sync';
import {
	refreshFirmwareForDevice,
	refreshFirmwareForList,
} from '../src/modules/firmware/version-refresh';
import { cleanAll } from './test-helpers';

/** The app must see the version a device reports AFTER its deployment finished. */
describe('Firmware version freshness after an update', () => {
	const originalEnabled = Object.getOwnPropertyDescriptor(hawkbitConfig, 'enabled')!;
	const getAttributes = spyOn(hawkbitTargets, 'getAttributes');

	const report = (version: string) =>
		getAttributes.mockImplementation(async () => ({ 'fw.ninbus.version': version }));

	async function createDevice(values: Partial<typeof devices.$inferInsert> = {}) {
		const [row] = await db
			.insert(devices)
			.values({
				name: 'fw-refresh',
				hawkbitTargetId: `FW-${crypto.randomUUID()}`,
				status: 'accepted',
				firmwareVersion: '4.0.0',
				hawkbitUpdateStatus: 'in_sync',
				...values,
			})
			.returning();
		return row!;
	}
	const storedVersion = async (id: string) =>
		(await db.select().from(devices).where(eq(devices.id, id)))[0]?.firmwareVersion;

	beforeAll(() => {
		Object.defineProperty(hawkbitConfig, 'enabled', { configurable: true, get: () => true });
	});
	afterEach(() => {
		getAttributes.mockReset();
	});
	afterAll(async () => {
		Object.defineProperty(hawkbitConfig, 'enabled', originalEnabled);
		getAttributes.mockRestore();
		await cleanAll();
	});

	it('list refresh returns and persists the newly reported version', async () => {
		const device = await createDevice();
		report('4.1.0');
		await refreshFirmwareForList([device]);
		expect(device.firmwareVersion).toBe('4.1.0');
		expect(await storedVersion(device.id)).toBe('4.1.0');
	}, 20000);

	it('detail refresh also follows a downgrade', async () => {
		const device = await createDevice({ firmwareVersion: '5.0.0' });
		report('4.9.0');
		await refreshFirmwareForDevice(device);
		expect(device.firmwareVersion).toBe('4.9.0');
	}, 20000);

	it('a hawkBit failure keeps the last known version', async () => {
		const device = await createDevice();
		getAttributes.mockImplementation(async () => {
			throw new Error('hawkBit down');
		});
		await refreshFirmwareForDevice(device);
		expect(device.firmwareVersion).toBe('4.0.0');
	}, 20000);

	it('a slow hawkBit does not hold the response beyond the budget', async () => {
		const device = await createDevice();
		getAttributes.mockImplementation(
			() => new Promise((r) => setTimeout(() => r({ 'fw.ninbus.version': '4.1.0' }), 4000)),
		);
		const start = Date.now();
		await refreshFirmwareForDevice(device);
		expect(Date.now() - start).toBeLessThan(3000);
		expect(device.firmwareVersion).toBe('4.0.0');
		await new Promise((r) => setTimeout(r, 3000)); // let the background write land
		expect(await storedVersion(device.id)).toBe('4.1.0');
	}, 20000);

	it('background sync captures a report that arrives after pending → in_sync', async () => {
		const device = await createDevice({ hawkbitUpdateStatus: 'pending' });
		report('4.0.0'); // still running the old firmware
		await syncFirmwareVersions();
		await db
			.update(devices)
			.set({ hawkbitUpdateStatus: 'in_sync' })
			.where(eq(devices.id, device.id));

		report('4.1.0'); // rebooted, now reports the new one
		await syncFirmwareVersions();
		expect(await storedVersion(device.id)).toBe('4.1.0');

		// Captured → polling stops.
		getAttributes.mockClear();
		await syncFirmwareVersions();
		expect(getAttributes).not.toHaveBeenCalledWith(device.hawkbitTargetId!);
	}, 20000);

	it('settle window expires', () => {
		const until = new Map([['a', SETTLE_WINDOW_MS]]);
		expect(settlingDeviceIds(until, SETTLE_WINDOW_MS - 1)).toEqual(['a']);
		expect(settlingDeviceIds(until, SETTLE_WINDOW_MS)).toEqual([]);
		expect(until.size).toBe(0);
	});
});
