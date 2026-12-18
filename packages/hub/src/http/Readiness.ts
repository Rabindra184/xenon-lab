import { createLogger } from '@xenon-device-management/core';

const log = createLogger('Readiness');

/** What a probe of one dependency found; never an error's text (the route is open). */
export type CheckStatus = 'ok' | 'failing';

export interface ReadinessReport {
  /** Every required check is ok: send this Hub work. */
  ready: boolean;
  /** Ready, but an optional check fails: some features answer errors. */
  degraded: boolean;
  checks: Record<string, CheckStatus>;
}

interface Check {
  /** A failing required check makes the Hub not ready; an optional one only degraded. */
  required: boolean;
  run: () => Promise<boolean>;
}

export interface ReadinessOptions {
  /** How long one check may take before it counts as failing. */
  timeoutMs?: number;
  /** How long a report is reused, so an open route cannot make the Hub hammer its dependencies. */
  cacheMs?: number;
  now?: () => number;
}

/**
 * Whether this Hub can take work (`GET /xenon/health/ready`), apart from whether its process is up
 * (`/xenon/health`, `/xenon/health/live`, which never look at a dependency: a database blip must
 * not make an orchestrator restart every Hub at once).
 *
 * Checks are registered by the parts of the Hub that own a dependency, as they are wired. A check
 * that throws, answers false or takes longer than the timeout is failing; its reason is logged,
 * never answered. Concurrent and repeated probes within `cacheMs` share one run.
 */
export class Readiness {
  private readonly checks = new Map<string, Check>();
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private cached: { at: number; report: Promise<ReadinessReport> } | null = null;

  constructor(options: ReadinessOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.cacheMs = options.cacheMs ?? 2_000;
    this.now = options.now ?? Date.now;
  }

  /** Register (or replace) a check. */
  add(name: string, run: () => Promise<boolean> | boolean, opts: { required: boolean }): void {
    this.checks.set(name, { required: opts.required, run: async () => run() });
    this.cached = null;
  }

  /**
   * A required check that fails until `set(true)`: for a part of the Hub that is wired at start
   * and may fail to load (the lazy imports in `createHubServer`), which otherwise only logs.
   */
  flag(name: string): (up: boolean) => void {
    let up = false;
    this.add(name, () => up, { required: true });
    return (value) => {
      up = value;
      this.cached = null;
    };
  }

  report(): Promise<ReadinessReport> {
    const at = this.now();
    if (this.cached && at - this.cached.at < this.cacheMs) return this.cached.report;
    const report = this.run();
    this.cached = { at, report };
    return report;
  }

  private async run(): Promise<ReadinessReport> {
    const entries = [...this.checks.entries()];
    const results = await Promise.all(entries.map(([name, check]) => this.probe(name, check)));
    const checks: Record<string, CheckStatus> = {};
    let ready = true;
    let degraded = false;
    entries.forEach(([name, check], i) => {
      checks[name] = results[i] ? 'ok' : 'failing';
      if (!results[i]) {
        if (check.required) ready = false;
        else degraded = true;
      }
    });
    return { ready, degraded: ready && degraded, checks };
  }

  private async probe(name: string, check: Check): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        log.warn(`Readiness check ${name} took longer than ${this.timeoutMs} ms`);
        resolve(false);
      }, this.timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([
        check.run().then(
          (ok) => ok === true,
          (err) => {
            log.warn(`Readiness check ${name} failed: ${(err as Error)?.message ?? err}`);
            return false;
          },
        ),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
