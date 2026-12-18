import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { Readiness } from '../../src/http/Readiness';
import { makeHealthRouter } from '../../src/routers/health.router';

describe('Readiness', () => {
  it('is ready when every check passes', async () => {
    const r = new Readiness();
    r.add('database', async () => true, { required: true });
    r.add('storage', () => true, { required: false });
    expect(await r.report()).to.deep.equal({
      ready: true,
      degraded: false,
      checks: { database: 'ok', storage: 'ok' },
    });
  });

  it('is not ready when a required check throws, and says nothing of why', async () => {
    const r = new Readiness();
    r.add(
      'database',
      async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
      },
      { required: true },
    );
    const report = await r.report();
    expect(report.ready).to.equal(false);
    expect(JSON.stringify(report)).not.to.contain('10.0.0.5');
  });

  it('is only degraded when an optional check fails', async () => {
    const r = new Readiness();
    r.add('database', () => true, { required: true });
    r.add('storage', () => false, { required: false });
    expect(await r.report()).to.include({ ready: true, degraded: true });
  });

  it('counts a check that hangs past the timeout as failing', async () => {
    const r = new Readiness({ timeoutMs: 20 });
    r.add('database', () => new Promise<boolean>(() => undefined), { required: true });
    expect((await r.report()).checks.database).to.equal('failing');
  });

  it('reuses one run for probes within the cache window', async () => {
    let clock = 0;
    let runs = 0;
    const r = new Readiness({ cacheMs: 1_000, now: () => clock });
    r.add(
      'database',
      async () => {
        runs++;
        return true;
      },
      { required: true },
    );
    await Promise.all([r.report(), r.report(), r.report()]);
    expect(runs).to.equal(1);
    clock = 1_500;
    await r.report();
    expect(runs).to.equal(2);
  });

  it('holds a flagged part not ready until it is set, and answers the change at once', async () => {
    const r = new Readiness({ cacheMs: 60_000 });
    const wired = r.flag('api');
    expect((await r.report()).ready).to.equal(false);
    wired(true);
    expect((await r.report()).ready).to.equal(true);
  });
});

describe('health routes', () => {
  function app(readiness: Readiness) {
    const a = express();
    a.use('/xenon/health', makeHealthRouter(readiness));
    return a;
  }

  it('answers live without looking at any dependency', async () => {
    const r = new Readiness();
    r.add('database', () => false, { required: true });
    await request(app(r)).get('/xenon/health').expect(200);
    const res = await request(app(r)).get('/xenon/health/live').expect(200);
    expect(res.body.status).to.equal('ok');
  });

  it('answers ready 503 with each check named while a required one fails', async () => {
    const r = new Readiness();
    r.add('database', () => false, { required: true });
    r.add('storage', () => true, { required: false });
    const res = await request(app(r)).get('/xenon/health/ready').expect(503);
    expect(res.body).to.deep.equal({
      status: 'not_ready',
      checks: { database: 'failing', storage: 'ok' },
    });
    expect(res.headers['cache-control']).to.equal('no-store');
  });

  it('answers ready 200, degraded, when only an optional check fails', async () => {
    const r = new Readiness();
    r.add('database', () => true, { required: true });
    r.add('storage', () => false, { required: false });
    const res = await request(app(r)).get('/xenon/health/ready').expect(200);
    expect(res.body.status).to.equal('degraded');
  });
});
