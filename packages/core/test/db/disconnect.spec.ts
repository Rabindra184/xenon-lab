import { expect } from 'chai';
import { disconnectDb, getDbClient } from '../../src/db';

describe('disconnectDb', () => {
  const saved = process.env.DATABASE_URL;

  afterEach(async () => {
    await disconnectDb();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it('forgets a client whose disconnect fails, so the next caller gets a new one', async () => {
    process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
    const dead = getDbClient();
    // What Prisma does while its first connection is failing.
    dead.$disconnect = () => Promise.reject(new Error("Can't reach database server"));
    const err = await disconnectDb().catch((e) => e);
    expect(err).to.be.an('error');
    expect(getDbClient()).to.not.equal(dead);
  });
});
