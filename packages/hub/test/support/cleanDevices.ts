import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';

/**
 * Finish every open cleanup round as a Node that cleans would (ADR-0013): through the real
 * DeviceCleanupService, its Node a stub that is connected, runs `device.cleanup` and answers
 * clean. For suites that drive LeaseService without a gateway, where an ended ownership lease
 * leaves its device in CLEANUP until something finishes the round.
 */
export async function cleanDevices(db: any): Promise<void> {
  const service = new DeviceCleanupService({
    db,
    gateway: {
      isConnected: () => true,
      supports: () => true,
      sendCommand: async () => ({ steps: [], uninstalled: [], cleared: [] }),
    } as any,
  });
  await service.sweep();
  await service.idle();
}
