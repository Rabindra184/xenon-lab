/**
 * Every route the Hub mounts under /xenon/api must refuse a request without credentials (401),
 * including when a lazily imported subsystem fails to load. The test walks the real Express
 * router stack of `createHubServer`, so a newly mounted router is covered without editing it,
 * and it fails (rather than skipping) on a mount it cannot understand.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { expect } from 'chai';
import request from 'supertest';
import { disconnectDb } from '@xenon-device-management/core';

/**
 * There is no database in the unit-test job. A background sweep may be mid-connection when a
 * test ends, and a disconnect then rejects with the connection error: that says nothing about
 * what these tests check, so cleanup ignores it.
 */
const disconnectQuietly = () => disconnectDb().catch(() => undefined);
import { createHubServer } from '../../src/server';
import type { HubConfig } from '../../src/config';

const KEY = 'k';
/** Answers from the Hub alone (no database), for the credential checks. */
const SDK_VERSION = '/xenon/api/v1/sdk/version';

const baseConfig: HubConfig = {
  port: 0,
  dbProvider: 'postgresql',
  databaseUrl: 'postgresql://unused',
  nodeToken: null,
  apiKey: KEY,
  allowedOrigins: [],
  devMode: false,
};

/**
 * Builds the Hub, listening on 127.0.0.1 (binding there explicitly cannot share a port with
 * another process the way supertest's own `::` listener can on macOS), and returns its base URL
 * together with the Express app inside it.
 */
async function boot(config: HubConfig): Promise<{ server: http.Server; app: any; base: string }> {
  const original = http.createServer;
  let app: any;
  (http as any).createServer = (handler: any) => {
    app = handler;
    return original(handler);
  };
  try {
    const server = await createHubServer(config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { server, app, base };
  } finally {
    (http as any).createServer = original;
  }
}

/** Mount path of a router layer, from the regexp Express 4 compiled for `app.use(path, ...)`. */
function mountPath(layer: any): string {
  if (layer.keys?.length) throw new Error(`mount with parameters: ${layer.regexp}`);
  const src: string = layer.regexp.source;
  if (src === '^\\/?(?=\\/|$)') return '';
  const m = /^\^(.*)\\\/\?\(\?=\\\/\|\$\)$/.exec(src);
  if (!m) throw new Error(`cannot read mount path from ${src}`);
  const p = m[1].replace(/\\\//g, '/');
  if (/[\\()[\]?*+^$|]/.test(p)) throw new Error(`cannot read mount path from ${src}`);
  return p;
}

interface Probe {
  method: string;
  path: string;
}

/** Concrete requests for every route reachable through the stack; params become `probe`. */
function walk(stack: any[], prefix: string, out: Probe[], mounts: Set<string>): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        const full = typeof p === 'string' ? prefix + p : null;
        if (full === null) {
          if (prefix.startsWith('/xenon/api')) throw new Error(`regexp route under ${prefix}`);
          continue;
        }
        const concrete = full.replace(/:[A-Za-z0-9_]+\??/g, 'probe').replace(/\*/g, 'probe');
        for (const method of Object.keys(layer.route.methods)) {
          out.push({ method: method === '_all' ? 'get' : method, path: concrete });
        }
      }
    } else if (layer.handle?.stack) {
      const p = prefix + mountPath(layer);
      mounts.add(p);
      walk(layer.handle.stack, p, out, mounts);
    }
  }
}

/** The only routes under /xenon/api reachable without a principal: signing in needs none yet. */
const UNAUTHENTICATED = new Set([
  'POST /xenon/api/v1/auth/login',
  // The second step of a sign-in (ADR-0052): the challenge, not a principal, is the credential.
  'POST /xenon/api/v1/auth/login/mfa',
  'POST /xenon/api/v1/auth/login/mfa/enroll',
  'POST /xenon/api/v1/auth/token',
  'POST /xenon/api/v1/auth/accept-invite',
  'POST /xenon/api/v1/auth/reset-password',
  // Public by design: the sign-in page asks before anyone signs in (XEN-188).
  'GET /xenon/api/v1/auth/options',
  'POST /xenon/api/v1/auth/forgot-password',
  // Sign in with Entra: navigations made before there is a session (the binding cookie, not a
  // principal, ties a callback to its start).
  'GET /xenon/api/v1/auth/sso/options',
  'GET /xenon/api/v1/auth/sso/start',
  'GET /xenon/api/v1/auth/sso/callback',
  // Agent sign-in (ADR-0045): an agent holds nothing but its PKCE verifier until it has a token.
  'POST /xenon/api/v1/oauth/register',
  'GET /xenon/api/v1/oauth/authorize',
  'POST /xenon/api/v1/oauth/token',
  'POST /xenon/api/v1/oauth/revoke',
]);
const isUnauthenticated = (p: Probe) => UNAUTHENTICATED.has(`${p.method.toUpperCase()} ${p.path}`);

async function expectAllRefused(base: string, probes: Probe[]): Promise<void> {
  const open: string[] = [];
  for (const { method, path: p } of probes.filter((x) => !isUnauthenticated(x))) {
    const res = await (request(base) as any)[method](p);
    if (res.status !== 401) open.push(`${method.toUpperCase()} ${p} -> ${res.status}`);
  }
  expect(open, 'routes answering without credentials').to.deep.equal([]);
}

describe('route inventory: no /xenon/api route without a principal', function () {
  this.timeout(60_000);

  // These Hubs start their v1 wiring, which builds a Prisma client. With the variable missing
  // (the unit-test job has no database) the client's first call fails to initialise, and that
  // error surfaces in whichever request or sweep calls first, so a test failed now and then.
  // A placeholder nothing listens on makes every call fail the same, ordinary way, as the
  // OpenAPI route spec does.
  let savedUrl: string | undefined;
  before(async () => {
    await disconnectQuietly();
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  });
  after(async () => {
    await disconnectQuietly();
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  describe('full Hub', () => {
    let server: http.Server;
    let app: any;
    let base: string;

    before(async () => {
      ({ server, app, base } = await boot(baseConfig));
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await disconnectQuietly();
    });

    it('finds the routers it expects, so the walk is not vacuous', () => {
      const probes: Probe[] = [];
      const mounts = new Set<string>();
      walk(app._router.stack, '', probes, mounts);
      for (const expected of [
        '/xenon/api/reservation',
        '/xenon/api/sdk',
        '/xenon/api/healing',
        '/xenon/api/v1/artifacts',
        '/xenon/api/v1/apps',
        // The v1 path mounts with no XENON_NODE_TOKEN (this Hub has none).
        '/xenon/api/v1/nodes',
        '/xenon/api/v1/devices',
        '/xenon/api/v1/sessions',
      ]) {
        expect([...mounts], expected).to.include(expected);
      }
      // The legacy routers are gone (XEN-070).
      for (const gone of [
        '/xenon/api/devices',
        '/xenon/api/nodes',
        '/xenon/api/session',
        '/xenon/api/builds',
        '/xenon/api/dashboard',
        '/xenon/api/apps',
        '/xenon/api/control',
        '/xenon/api/webhooks',
      ]) {
        expect([...mounts], gone).to.not.include(gone);
      }
    });

    it('mounts nothing outside /xenon/api except the known open paths', () => {
      const probes: Probe[] = [];
      const mounts = new Set<string>();
      walk(app._router.stack, '', probes, mounts);
      // /xenon is the dashboard redirect, /xenon/health is open by design, /wd/hub and /xenon/mcp
      // authenticate themselves (WebDriver- and MCP-shaped 401s; test/mcp/mcp-endpoint.spec.ts),
      // and the OAuth discovery documents (RFC 9728, RFC 8414; ADR-0045) are public by design and
      // hold nothing of any organisation. Anything else must sit under the /xenon/api guard.
      const allowed = (p: string) =>
        p === '/xenon' ||
        p.startsWith('/xenon/api/') ||
        p === '/xenon/api' ||
        p.startsWith('/xenon/health') ||
        p === '/xenon/mcp' ||
        p.startsWith('/xenon/mcp/') ||
        p.startsWith('/wd/hub') ||
        p === '/.well-known/oauth-protected-resource' ||
        p === '/.well-known/oauth-protected-resource/xenon/mcp' ||
        p === '/.well-known/oauth-authorization-server';
      const outside = [...mounts, ...probes.map((x) => x.path)].filter((p) => !allowed(p));
      expect(outside).to.deep.equal([]);
    });

    it('answers 401 on every walked route under /xenon/api', async () => {
      const probes: Probe[] = [];
      walk(app._router.stack, '', probes, new Set());
      const api = probes.filter((p) => p.path.startsWith('/xenon/api'));
      expect(api.length).to.be.greaterThan(20);
      await expectAllRefused(base, api);
    });

    it('leaves exactly the sign-in and one-time-link routes open, and nothing else under /v1/auth', async () => {
      const probes: Probe[] = [];
      walk(app._router.stack, '', probes, new Set());
      const open = probes.filter(isUnauthenticated).map((p) => `${p.method} ${p.path}`);
      expect(open).to.deep.equal([
        'post /xenon/api/v1/auth/login',
        'post /xenon/api/v1/auth/login/mfa',
        'post /xenon/api/v1/auth/login/mfa/enroll',
        'get /xenon/api/v1/auth/sso/options',
        'get /xenon/api/v1/auth/sso/start',
        'get /xenon/api/v1/auth/sso/callback',
        'get /xenon/api/v1/auth/options',
        'post /xenon/api/v1/auth/forgot-password',
        'post /xenon/api/v1/auth/token',
        'post /xenon/api/v1/auth/accept-invite',
        'post /xenon/api/v1/auth/reset-password',
        'post /xenon/api/v1/oauth/register',
        'get /xenon/api/v1/oauth/authorize',
        'post /xenon/api/v1/oauth/token',
        'post /xenon/api/v1/oauth/revoke',
      ]);
      // Agent sign-in's public routes refuse a request that names no client before anything else.
      await request(base).post('/xenon/api/v1/oauth/register').send({}).expect(400);
      await request(base).get('/xenon/api/v1/oauth/authorize').expect(401);
      await request(base).post('/xenon/api/v1/oauth/token').expect(401);
      await request(base).post('/xenon/api/v1/oauth/revoke').expect(401);
      // Consent and grants need a principal, like every other route.
      await expectAllRefused(base, [
        { method: 'get', path: '/xenon/api/v1/oauth/consent/some-id' },
        { method: 'post', path: '/xenon/api/v1/oauth/consent/some-id' },
        { method: 'get', path: '/xenon/api/v1/oauth/grants' },
        { method: 'delete', path: '/xenon/api/v1/oauth/grants/some-id' },
      ]);
      // Without a body each is refused before anything else happens.
      await request(base).post('/xenon/api/v1/auth/login').expect(400);
      await request(base).post('/xenon/api/v1/auth/accept-invite').expect(400);
      await request(base).post('/xenon/api/v1/auth/reset-password').expect(400);
      await request(base).post('/xenon/api/v1/auth/token').expect(400);
      await expectAllRefused(base, [
        { method: 'post', path: '/xenon/api/v1/auth/logout' },
        { method: 'post', path: '/xenon/api/v1/auth/password' },
        { method: 'get', path: '/xenon/api/v1/auth/login' },
      ]);
    });

    it('answers 401 on v1 routes, the old legacy paths and unknown /xenon/api paths', async () => {
      await expectAllRefused(base, [
        { method: 'get', path: '/xenon/api/control/some-udid/info' },
        { method: 'post', path: '/xenon/api/control/some-udid/tap' },
        { method: 'get', path: '/xenon/api/v1/devices' },
        { method: 'get', path: '/xenon/api/v1/devices/some-id/history' },
        { method: 'get', path: '/xenon/api/v1/nodes' },
        { method: 'get', path: '/xenon/api/v1/sessions' },
        { method: 'post', path: '/xenon/api/v1/sessions' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/screenshots' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/keep' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/test-cases' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/test-cases/start' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/test-cases/end' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/commands' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/metrics' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/crashes' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/failure' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/recording' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/marks' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/marks/clear' },
        { method: 'delete', path: '/xenon/api/v1/sessions/some-id/marks/m1' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/bookmarks' },
        { method: 'delete', path: '/xenon/api/v1/sessions/some-id/bookmarks/b1' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/proof-bundle' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/recording/start' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/recording/stop' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/recording/burned?part=1' },
        { method: 'get', path: '/xenon/api/v1/session-groups/some-id/recordings' },
        { method: 'get', path: '/xenon/api/v1/teams' },
        { method: 'post', path: '/xenon/api/v1/teams' },
        { method: 'get', path: '/xenon/api/v1/teams/some-id' },
        { method: 'patch', path: '/xenon/api/v1/teams/some-id' },
        { method: 'delete', path: '/xenon/api/v1/teams/some-id' },
        { method: 'post', path: '/xenon/api/v1/teams/some-id/members' },
        { method: 'delete', path: '/xenon/api/v1/teams/some-id/members/user/u1' },
        { method: 'post', path: '/xenon/api/v1/session-groups/some-id/proof-bundle' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/bug-report?mode=full' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/device-config' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/network' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/clipboard' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/inspect/source' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/inspect/window' },
        { method: 'post', path: '/xenon/api/v1/sessions/some-id/inspect/find' },
        { method: 'get', path: '/xenon/api/v1/sessions/summary' },
        { method: 'get', path: '/xenon/api/v1/sessions/recent-manual' },
        { method: 'get', path: '/xenon/api/v1/sessions/performance-trends' },
        { method: 'get', path: '/xenon/api/v1/events' },
        { method: 'get', path: '/xenon/api/v1/sessions/export' },
        { method: 'get', path: '/xenon/api/v1/builds' },
        { method: 'get', path: '/xenon/api/v1/builds/by-name?name=x' },
        { method: 'get', path: '/xenon/api/v1/builds/test-cases?name=x' },
        { method: 'get', path: '/xenon/api/v1/builds/comparison?name=x&baseline=y' },
        { method: 'post', path: '/xenon/api/v1/builds/test-results?name=x' },
        { method: 'put', path: '/xenon/api/v1/builds/info?name=x' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/device-log/live' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/network/requests' },
        { method: 'get', path: '/xenon/api/v1/sessions/some-id/network/requests/r1' },
        { method: 'post', path: '/xenon/api/v1/session-groups' },
        { method: 'get', path: '/xenon/api/v1/session-groups/some-id' },
        { method: 'delete', path: '/xenon/api/v1/session-groups/some-id' },
        { method: 'get', path: '/xenon/api/v1/sdk/version' },
        { method: 'get', path: '/xenon/api/v1/sdk/leases' },
        { method: 'post', path: '/xenon/api/v1/sdk/leases' },
        { method: 'get', path: '/xenon/api/v1/sdk/leases/some-id' },
        { method: 'post', path: '/xenon/api/v1/sdk/leases/some-id/heartbeat' },
        { method: 'post', path: '/xenon/api/v1/sdk/leases/some-id/extend' },
        { method: 'delete', path: '/xenon/api/v1/sdk/leases/some-id' },
        { method: 'get', path: '/xenon/api/sdk/version' },
        { method: 'post', path: '/xenon/api/sdk/leases' },
        { method: 'delete', path: '/xenon/api/sdk/leases/some-id' },
        { method: 'get', path: '/xenon/api/v1/lab/health' },
        { method: 'get', path: '/xenon/api/v1/lab/utilisation' },
        { method: 'get', path: '/xenon/api/v1/lab/alerts' },
        { method: 'get', path: '/xenon/api/v1/lab/alert-settings' },
        { method: 'put', path: '/xenon/api/v1/lab/alert-settings' },
        { method: 'get', path: '/xenon/api/v1/ai/settings' },
        { method: 'put', path: '/xenon/api/v1/ai/settings' },
        { method: 'delete', path: '/xenon/api/v1/ai/settings' },
        { method: 'post', path: '/xenon/api/v1/ai/settings/test' },
        { method: 'get', path: '/xenon/api/v1/auth/sso/config' },
        { method: 'put', path: '/xenon/api/v1/auth/sso/config' },
        { method: 'post', path: '/xenon/api/v1/auth/sso/config/enable' },
        { method: 'post', path: '/xenon/api/v1/auth/sso/config/disable' },
        { method: 'post', path: '/xenon/api/v1/auth/sso/config/test' },
        { method: 'put', path: '/xenon/api/v1/users/some-id/break-glass' },
        { method: 'delete', path: '/xenon/api/v1/members/some-id/mfa' },
        { method: 'get', path: '/xenon/api/v1/auth/mfa' },
        { method: 'post', path: '/xenon/api/v1/auth/mfa/enroll' },
        { method: 'post', path: '/xenon/api/v1/auth/mfa/confirm' },
        { method: 'post', path: '/xenon/api/v1/auth/mfa/recovery-codes' },
        { method: 'post', path: '/xenon/api/v1/auth/mfa/disable' },
        { method: 'get', path: '/xenon/api/v1/security/settings' },
        { method: 'put', path: '/xenon/api/v1/security/settings' },
        { method: 'get', path: '/xenon/api/v1/metrics' },
        { method: 'get', path: '/xenon/api/v1/network-capture/ca' },
        { method: 'get', path: '/xenon/api/v1/healing/events' },
        { method: 'get', path: '/xenon/api/v1/healing/selector-health' },
        { method: 'get', path: '/xenon/api/v1/healing/summary' },
        { method: 'get', path: '/xenon/api/v1/healing/selectors' },
        { method: 'get', path: '/xenon/api/v1/healing/selectors/detail' },
        { method: 'get', path: '/xenon/api/v1/healing/fingerprint' },
        { method: 'post', path: '/xenon/api/v1/healing/selector/state' },
        { method: 'get', path: '/xenon/api/v1/healing/settings' },
        { method: 'put', path: '/xenon/api/v1/healing/settings' },
        { method: 'get', path: '/xenon/api/v1/retention' },
        { method: 'put', path: '/xenon/api/v1/retention' },
        { method: 'get', path: '/xenon/api/healing/events' },
        { method: 'get', path: '/xenon/api/healing/selector-health' },
        { method: 'post', path: '/xenon/api/healing/selector/state' },
        { method: 'get', path: '/xenon/api/v1/healing/hotspots' },
        { method: 'get', path: '/xenon/api/v1/healing/hotspots/violations' },
        { method: 'post', path: '/xenon/api/v1/healing/digest/send' },
        { method: 'get', path: '/xenon/api/healing/hotspots' },
        { method: 'get', path: '/xenon/api/healing/hotspots/violations' },
        { method: 'post', path: '/xenon/api/healing/digest/send' },
        { method: 'get', path: '/xenon/api/healing/selector?value=x' },
        { method: 'get', path: '/xenon/api/healing/state/muted' },
        { method: 'get', path: '/xenon/api/healing/state/xpath/%2F%2Fbutton' },
        { method: 'get', path: '/xenon/api/v1/artifacts' },
        { method: 'get', path: '/xenon/api/v1/artifacts/some-id/download' },
        { method: 'get', path: '/xenon/api/v1/artifacts/some-id/har' },
        { method: 'get', path: '/xenon/api/v1/artifacts/some-id/log' },
        { method: 'get', path: '/xenon/api/v1/apps' },
        { method: 'post', path: '/xenon/api/v1/apps/uploads' },
        { method: 'post', path: '/xenon/api/v1/apps/uploads/some-id/complete' },
        { method: 'post', path: '/xenon/api/v1/apps/some-id/install' },
        { method: 'delete', path: '/xenon/api/v1/apps/some-id' },
        { method: 'get', path: '/xenon/api/v1/audit' },
        { method: 'get', path: '/xenon/api/v1/audit/export' },
        { method: 'post', path: '/xenon/api/v1/stream-tokens' },
        { method: 'get', path: '/xenon/api/no-such-route' },
      ]);
    });

    it('refuses a wrong key', async () => {
      await request(base).get(SDK_VERSION).set('X-Xenon-API-Key', 'wrong').expect(401);
    });

    it('lets the bootstrap key through by header and bearer', async () => {
      await request(base).get(SDK_VERSION).set('X-Xenon-API-Key', KEY).expect(200);
      await request(base).get(SDK_VERSION).set('Authorization', `Bearer ${KEY}`).expect(200);
    });

    it('never takes an API key from a URL, media paths included', async () => {
      for (const p of [
        SDK_VERSION,
        '/xenon/api/nodes',
        '/xenon/api/v1/me',
        '/xenon/api/v1/artifacts/some-id/download',
        '/xenon/api/v1/artifacts/some-id/har',
        '/xenon/api/v1/artifacts/some-id/log',
        '/xenon/api/v1/apps/some-id/download',
        '/xenon/api/v1/devices/u1/screen',
        '/xenon/api/control/u1/stream',
        '/xenon/api/dashboard/session/s1/video',
      ]) {
        await request(base).get(`${p}?apiKey=${KEY}`).expect(401);
      }
      await request(base)
        .post(`/xenon/api/v1/api-keys?apiKey=${KEY}`)
        .send({ name: 'x', scopes: 'all' })
        .expect(401);
    });

    it('mints no token for the retired legacy media targets and takes none on their paths', async () => {
      for (const body of [
        { target: 'control', udid: 'u1' },
        { target: 'video', sessionId: 's1' },
      ]) {
        await request(base)
          .post('/xenon/api/v1/stream-tokens')
          .set('X-Xenon-API-Key', KEY)
          .send(body)
          .expect(400);
      }
      for (const url of [
        '/xenon/api/v1/devices/u1/screen?token=xst1.bogus.sig',
        '/xenon/api/control/u1/stream?token=xst1.bogus.sig',
        '/xenon/api/dashboard/session/s1/video?token=xst1.bogus.sig',
      ]) {
        await request(base).get(url).expect(401);
      }
    });

    it('leaves /xenon/health open', async () => {
      await request(base).get('/xenon/health').expect(200);
    });
  });

  describe('with no API key', () => {
    it('admits every REST request in dev mode, as before, even with a stale key', async () => {
      // No database here: no admin exists, so the Hub stays open.
      const { server, base } = await boot({
        ...baseConfig,
        apiKey: null,
        devMode: true,
        adminExists: async () => false,
      });
      try {
        await request(base).get(SDK_VERSION).expect(200);
        await request(base).get(SDK_VERSION).set('X-Xenon-API-Key', 'stale').expect(200);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await disconnectQuietly();
      }
    });

    it('refuses every REST request outside dev mode', async () => {
      const { server, base } = await boot({ ...baseConfig, apiKey: null, devMode: false });
      try {
        await request(base).get(SDK_VERSION).expect(401);
        await request(base).get(SDK_VERSION).set('X-Xenon-API-Key', 'any').expect(401);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await disconnectQuietly();
      }
    });
  });

  describe('when the reservation router fails to import', () => {
    const modulePath = require.resolve(
      path.join(__dirname, '../../src/routers/reservation.router'),
    );
    let saved: NodeModule | undefined;
    let server: http.Server;
    let base: string;

    before(async () => {
      saved = require.cache[modulePath];
      require.cache[modulePath] = {
        id: modulePath,
        filename: modulePath,
        loaded: true,
        exports: new Proxy(
          {},
          {
            get() {
              throw new Error('stubbed import failure');
            },
          },
        ),
      } as any;
      ({ server, base } = await boot(baseConfig));
    });

    after(async () => {
      if (saved) require.cache[modulePath] = saved;
      else delete require.cache[modulePath];
      await new Promise((resolve) => server.close(resolve));
      await disconnectQuietly();
    });

    it('still answers 401 on its paths', async () => {
      await expectAllRefused(base, [
        { method: 'get', path: '/xenon/api/reservation' },
        { method: 'post', path: '/xenon/api/reservation/some-udid/reserve' },
      ]);
    });
  });
});
