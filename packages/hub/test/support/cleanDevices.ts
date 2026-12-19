import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';

/**
 * Finish every open cleanup round as a Node that cleans would (ADR-0013): through the real
 * DeviceCleanupService, its Node a stub that is connected, runs `device.cleanup` and answers
 * clean. For suites that drive LeaseService without a gateway, where an ended ownership lease
 * leaves its device in CLEANUP until something finishes the round. A device with no Node is
 * still quarantined, as in the Hub.
 */
export async function cleanDevices(db: any): Promise<void> {
  // These suites name Nodes on devices without enrolling them; a device whose Node has no row
  // is quarantined as having nobody to clean it, so give the stub Node a row of its own.
  // Removed again afterwards: suites read a Node row as the organisation of its devices.
  const stubs: { id: string }[] = await db.$queryRawUnsafe(
    `INSERT INTO nodes (id, name, organization_id, updated_at)
     SELECT DISTINCT ON (d.node_id) d.node_id, 'stub-' || d.node_id, d.organization_id, now()
       FROM "Device" d
      WHERE d.lifecycle_state = 'CLEANUP' AND d.node_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = d.node_id)
     ON CONFLICT DO NOTHING
     RETURNING id`,
  );
  const service = new DeviceCleanupService({
    db,
    gateway: {
      isConnected: () => true,
      supports: () => true,
      sendCommand: async () => ({ steps: [], uninstalled: [], cleared: [] }),
    } as any,
  });
  try {
    await service.sweep();
    await service.idle();
  } finally {
    if (stubs.length) {
      await db.$executeRawUnsafe(
        `DELETE FROM nodes WHERE id = ANY($1::text[])`,
        stubs.map((s) => s.id),
      );
    }
  }
}
