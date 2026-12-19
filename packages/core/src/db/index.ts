import { PrismaClient } from '@prisma/client';

let client: PrismaClient | null = null;

export function getDbClient(): PrismaClient {
  if (!client) {
    client = new PrismaClient({
      log:
        process.env.XENON_DB_LOG === 'true'
          ? ['query', 'info', 'warn', 'error']
          : ['warn', 'error'],
    });
  }
  return client;
}

export async function disconnectDb(): Promise<void> {
  if (client) {
    // Forgotten first: Prisma rejects a disconnect while its first connection is failing, and the
    // dead client must not be what the next getDbClient() answers.
    const closing = client;
    client = null;
    await closing.$disconnect();
  }
}
