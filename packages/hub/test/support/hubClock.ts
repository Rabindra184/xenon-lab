/**
 * Runs `fn` with the Hub's wall clock `ms` ahead of the database's, as a Docker VM's clock that
 * lags its host leaves it. What Postgres compares must be stamped by Postgres. Only JavaScript's
 * `Date` moves: Prisma's own `@default(now())` does not.
 */
export async function withHubClockAhead<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const Real = Date;
  class Ahead extends Real {
    constructor(...args: any[]) {
      if (args.length) super(...(args as [any]));
      else super(Real.now() + ms);
    }
    static now(): number {
      return Real.now() + ms;
    }
  }
  globalThis.Date = Ahead as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = Real;
  }
}
