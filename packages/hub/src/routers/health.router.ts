import { Router } from 'express';
import type { RequestHandler, Router as RouterT } from 'express';
import type { Readiness } from '../http/Readiness';

/**
 * Open probes, outside `/xenon/api` (no credential, no HTTPS redirect):
 *
 *   GET /        the process is up (kept for existing probes; the same as /live)
 *   GET /live    the process is up; looks at no dependency
 *   GET /ready   this Hub can take work: 200, or 503 while a required check fails
 *
 * Answers name checks and say ok or failing, nothing else: no error text, address or bucket.
 */
export function makeHealthRouter(readiness: Readiness): RouterT {
  const router = Router();
  const live: RequestHandler = (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok', ts: new Date().toISOString() });
  };
  router.get('/', live);
  router.get('/live', live);
  router.get('/ready', async (_req, res) => {
    const report = await readiness.report();
    res.setHeader('Cache-Control', 'no-store');
    res.status(report.ready ? 200 : 503).json({
      status: report.ready ? (report.degraded ? 'degraded' : 'ready') : 'not_ready',
      checks: report.checks,
    });
  });
  return router;
}
