/**
 * Note: v1 webhooks (ADR-0028) have their own delivery row: an event queued by a real device
 * change of A reaches A's endpoint only.
 *
 * The cross-organisation isolation matrix, on the real Hub (multi-node, real Postgres, two fake
 * Nodes). Two organisations, A and B, neither of them the default one, each with an org-admin key
 * (scopes 'all', so a refusal is never a missing permission). For every route in the table, org B
 * acting on org A's resource gets 404, the same answer as for an id that does not exist, and org A
 * then succeeds on the same resource, which also proves B's attempt changed nothing.
 *
 * The table must name every route mounted under /xenon/api/v1: a guard walks the Express stack and
 * fails on a route the table does not list (or a listed route that no longer exists), so a new
 * route cannot ship without an isolation row. The /wd/hub endpoint, the stream WebSocket (by key
 * header; by stream token in the stream-tokens row) and webhook delivery have their own rows.
 *
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { createHash, randomUUID } from 'crypto';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { totpAt } from '../../src/auth/totp';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_A = 'org_a';
const ORG_B = 'org_b';
const PASSWORD = 'isolation matrix password';
const V1 = '/xenon/api/v1';
/** The token at the end of an invite or reset link (`<base>/xenon/#/<route>/<token>`). */
const tokenOf = (url: string) => url.split('/').pop()!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Headers = Record<string, string>;

/**
 * - `by-id`: the path names one of A's resources; B gets the same 404 as for an unknown id.
 * - `collection`: B's list holds none of A's resources; A's holds them.
 * - `create`: what B creates lands in B, even when the body names A's resources.
 * - `self`: answers about the caller only.
 * - `not-tenant-scoped`: no organisation's resource is addressed (sign-in, bearer links, the
 *   platform-only organisation list); `why` says so and the check pins the expected answer.
 */
type Kind = 'by-id' | 'collection' | 'create' | 'self' | 'not-tenant-scoped';

interface Row {
  method: Method;
  /** Express path template, exactly as mounted (e.g. /xenon/api/v1/members/:userId). */
  path: string;
  kind: Kind;
  why?: string;
  check: () => Promise<void>;
}

/** Mount path of a router layer, from the regexp Express 4 compiled for `app.use(path, ...)`. */
function mountPath(layer: any): string {
  if (layer.keys?.length) throw new Error(`mount with parameters: ${layer.regexp}`);
  const src: string = layer.regexp.source;
  if (src === '^\\/?(?=\\/|$)') return '';
  const m = /^\^(.*)\\\/\?\(\?=\\\/\|\$\)$/.exec(src);
  if (!m) throw new Error(`cannot read mount path from ${src}`);
  return m[1].replace(/\\\//g, '/');
}

/** `METHOD /path/:template` for every route reachable through the stack. */
function walkRoutes(stack: any[], prefix: string, out: string[]): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') {
          if (prefix.startsWith(V1)) throw new Error(`regexp route under ${prefix}`);
          continue;
        }
        const full = (prefix + p).replace(/\/$/, '') || '/';
        for (const method of Object.keys(layer.route.methods)) {
          out.push(`${method.toUpperCase()} ${full}`);
        }
      }
    } else if (layer.handle?.stack) {
      walkRoutes(layer.handle.stack, prefix + mountPath(layer), out);
    }
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Cross-organisation isolation matrix (real Hub, real Postgres)',
  function () {
    this.timeout(180_000);

    let testDb: TestDb;
    let db: any;
    let users: UserService;
    let keys: ApiKeyService;
    let server: http.Server;
    let app: any;
    let port: number;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let asA: Headers;
    let asB: Headers;
    let n = 0;

    const until = async (what: string, check: () => Promise<boolean>, tries = 200) => {
      for (let i = 0; i < tries && !(await check()); i++) await sleep(25);
      expect(await check(), what).to.equal(true);
    };

    const call = (method: Method, path: string, headers: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(headers);
      return body === undefined ? r : r.send(body);
    };

    /** B's answer on A's id must equal B's answer on an id that never existed. */
    async function expectHiddenFromB(
      method: Method,
      pathFor: (id: string) => string,
      idOfA: string,
      body?: object,
    ) {
      const missing = `missing-${randomUUID()}`;
      const onA = await call(method, pathFor(idOfA), asB, body);
      const onNothing = await call(method, pathFor(missing), asB, body);
      expect(onA.status, `${method} ${pathFor(idOfA)} as B`).to.equal(404);
      // Bodies may echo the id they were asked about; otherwise they must be identical.
      const shape = (b: unknown, id: string) => JSON.stringify(b).split(id).join('<id>');
      expect(shape(onA.body, idOfA), 'same body as an unknown id').to.equal(
        shape(onNothing.body, missing),
      );
    }

    // ── fixtures, one fresh resource per row ───
    async function member(orgId: string, role: 'org_admin' | 'engineer' | 'viewer' = 'engineer') {
      n++;
      const u = await users.createUser({
        email: `m${n}@example.com`,
        name: `Member ${n}`,
        password: PASSWORD,
      });
      await users.addMembership(u.id, orgId, role);
      return u;
    }
    async function serviceAccount(orgId: string, role = 'engineer') {
      return db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
      });
    }
    async function keyOf(orgId: string, role = 'org_admin') {
      const sa = await serviceAccount(orgId, role);
      return keys.create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `key-${++n}`,
        scopes: 'all',
      });
    }
    async function signIn(email: string) {
      const res = await call('post', `${V1}/auth/login`, {}, { email, password: PASSWORD });
      expect(res.status, `sign-in ${email}`).to.equal(200);
      const cookie = String(res.headers['set-cookie'][0]).split(';')[0];
      return { headers: { Cookie: cookie, 'X-Xenon-CSRF': res.body.csrfToken } as Headers };
    }
    /** A member of `orgId` signed in with a confirmed second factor (ADR-0052). */
    async function enrolled(orgId: string) {
      const u = await member(orgId);
      const b = await signIn(u.email);
      const offer = await call('post', `${V1}/auth/mfa/enroll`, b.headers, {
        password: PASSWORD,
      }).expect(200);
      const done = await call('post', `${V1}/auth/mfa/confirm`, b.headers, {
        code: totpAt(offer.body.secret, Date.now()),
      }).expect(200);
      // Tests forget the used step, so the next current code is good again.
      const fresh = async () => {
        await db.userMfa.update({ where: { userId: u.id }, data: { lastUsedStep: null } });
        return totpAt(offer.body.secret, Date.now());
      };
      return { user: u, headers: b.headers, codes: done.body.recoveryCodes as string[], fresh };
    }
    /** An allocated v1 session of org A on pixel-a. */
    async function sessionOfA(): Promise<string> {
      const res = await call('post', `${V1}/sessions`, asA, {
        capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' },
        waitMs: 10_000,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.sessionId;
    }
    async function endSession(id: string, headers = asA) {
      await call('delete', `${V1}/sessions/${id}`, headers);
    }
    /** An allocated one-member session group of org A on pixel-a. */
    async function groupOfA(): Promise<string> {
      const res = await call('post', `${V1}/session-groups`, asA, {
        devices: [
          { role: 'only', capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' } },
        ],
        waitMs: 10_000,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.groupId;
    }
    /** A granted SDK lease of org A on pixel-a (ADR-0030). */
    const HEALED_SELECTOR = 'com.app:id/login';
    /** A heal and a fingerprint in A, as self-healing on /wd/hub would leave them. */
    async function healOfA(): Promise<{ id: string; sessionId: string }> {
      const sessionId = `heal-session-${randomUUID()}`;
      const row = await db.healingEvent.create({
        data: {
          organizationId: ORG_A,
          sessionId,
          appId: 'com.app',
          platform: 'android',
          deviceUdid: 'pixel-a',
          command: 'findElement',
          strategy: 'id',
          selector: HEALED_SELECTOR,
          healedStrategy: 'xpath',
          healedSelector: '//android.widget.Button[@text="Sign in"]',
          confidence: 0.9,
          tier: 'Fuzzy XML',
          durationMs: 100,
        },
      });
      await db.locatorFingerprint.upsert({
        where: {
          organizationId_appId_platform_strategy_selector: {
            organizationId: ORG_A,
            appId: 'com.app',
            platform: 'android',
            strategy: 'id',
            selector: HEALED_SELECTOR,
          },
        },
        create: {
          organizationId: ORG_A,
          appId: 'com.app',
          platform: 'android',
          strategy: 'id',
          selector: HEALED_SELECTOR,
          nodeName: 'android.widget.Button',
          attributes: { text: 'Sign in' },
        },
        update: {},
      });
      return { id: row.id, sessionId };
    }

    async function sdkLeaseOfA(): Promise<{ leaseId: string; leaseToken: string }> {
      // This call answers at once instead of queueing, and the row before may have just ended a
      // session: its phone is still being cleaned.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const device = await db.device.findFirst({ where: { udid: 'pixel-a' } });
        if (device.lifecycleState === 'AVAILABLE' || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const res = await call('post', `${V1}/sdk/leases`, asA, {
        filters: { platform: 'android', udid: 'pixel-a' },
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body;
    }
    /** Gives pixel-a back; a lease the row already released is fine. */
    async function releaseLeaseOfA(lease: { leaseId: string; leaseToken: string }) {
      const res = await call('delete', `${V1}/sdk/leases/${lease.leaseId}`, {
        ...asA,
        'x-xenon-lease-token': lease.leaseToken,
      });
      expect(res.status).to.be.oneOf([204, 404]);
    }
    /** A booking of org A on pixel-a, two hours ahead (XEN-132). */
    async function bookingOfA(): Promise<{ id: string }> {
      const device = await db.device.findFirst({ where: { udid: 'pixel-a' } });
      const res = await call('post', `${V1}/bookings`, asA, {
        deviceId: device.id,
        startsAt: Date.now() + 2 * 3_600_000,
        endsAt: Date.now() + 3 * 3_600_000,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.booking;
    }
    /** An available artifact of `orgId`, written straight to the table (the matrix runs no store). */
    async function artifactOf(orgId: string) {
      const id = randomUUID();
      return db.artifact.create({
        data: {
          id,
          organizationId: orgId,
          kind: 'screenshot',
          status: 'AVAILABLE',
          objectKey: `orgs/${orgId}/artifacts/${id}`,
          contentType: 'image/png',
          sizeBytes: BigInt(4),
          sha256: '0'.repeat(64),
          createdByType: 'node',
          createdById: 'test',
          completedAt: new Date(),
        },
      });
    }
    /** A library app of `orgId` and its available artifact, straight to the tables. */
    async function appOf(orgId: string) {
      const artifact = await artifactOf(orgId);
      await db.artifact.update({ where: { id: artifact.id }, data: { kind: 'app' } });
      return db.libraryApp.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          artifactId: artifact.id,
          platform: 'android',
          packageId: `com.example.app${++n}`,
          name: 'app.apk',
          sizeBytes: BigInt(4),
          sha256: randomUUID().replace(/-/g, '').padEnd(64, '0'),
          createdByType: 'test',
          createdById: 'test',
        },
      });
    }
    const AGENT_REDIRECT = 'http://127.0.0.1:7777/callback';
    /** An agent client (ADR-0045): global, it belongs to no organisation. */
    async function agentClient(): Promise<string> {
      const res = await call(
        'post',
        `${V1}/oauth/register`,
        {},
        { client_name: `agent-${++n}`, redirect_uris: [AGENT_REDIRECT] },
      );
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.client_id;
    }
    /** A consent request the agent's authorize step wrote, waiting for a person. */
    async function consentRequest(clientId: string) {
      const verifier = randomUUID() + randomUUID();
      const res = await call(
        'get',
        `${V1}/oauth/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: AGENT_REDIRECT,
          response_type: 'code',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
        })}`,
        {},
      ).expect(302);
      return { id: String(res.headers.location).split('/').pop()!, verifier };
    }
    /** A live agent sign-in of an engineer of A, through the whole flow. */
    async function agentGrantOfA(): Promise<{ grantId: string; owner: Headers }> {
      const clientId = await agentClient();
      const { id, verifier } = await consentRequest(clientId);
      const owner = (await signIn((await member(ORG_A)).email)).headers;
      await call('get', `${V1}/oauth/consent/${id}`, owner).expect(200);
      const answer = await call('post', `${V1}/oauth/consent/${id}`, owner, { allow: true }).expect(
        200,
      );
      const code = new URL(answer.body.redirectTo).searchParams.get('code')!;
      await request(server)
        .post(`${V1}/oauth/token`)
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          code_verifier: verifier,
          // Named at authorize, so required here (RFC 6749 §4.1.3).
          redirect_uri: AGENT_REDIRECT,
        })
        .expect(200);
      const grant = await db.oAuthGrant.findFirst({ where: { clientId, rotatedFrom: null } });
      return { grantId: grant.id, owner };
    }
    async function enrollmentTokenOf(headers: Headers): Promise<{ id: string; token: string }> {
      const res = await call('post', `${V1}/node-enrollment-tokens`, headers, { name: `t${++n}` });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body;
    }
    async function invite(orgId: string, email: string) {
      const res = await call('post', `${V1}/members/invite`, orgId === ORG_A ? asA : asB, {
        email,
        role: 'engineer',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      return tokenOf(res.body.url);
    }

    /** A private-network tunnel of A's admin (ADR-0025). */
    async function tunnelOfA(): Promise<string> {
      const res = await call('post', `${V1}/network-tunnels`, asA, {
        name: `a-${++n}`,
        hosts: ['staging.a:443'],
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.id;
    }

    /** A v1 webhook of A (ADR-0028), aimed at a closed port: nothing listens there. */
    async function webhookOfA(): Promise<string> {
      const res = await call('post', `${V1}/webhooks`, asA, {
        url: 'http://127.0.0.1:9/hook',
        events: ['device_offline'],
        name: `a-${++n}`,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.webhook.id;
    }
    /** A finished delivery of A's webhook, straight to the table. */
    async function deliveryOf(endpointId: string, orgId = ORG_A): Promise<string> {
      const row = await db.webhookEndpointDelivery.create({
        data: {
          organizationId: orgId,
          endpointId,
          eventId: randomUUID(),
          event: 'device_offline',
          payload: { udid: 'pixel-a' },
          status: 'failed',
          error: 'http_404',
        },
      });
      return row.id;
    }
    function webhookRows(): Row[] {
      const W = `${V1}/webhooks`;
      const byId = (
        method: Method,
        suffix: string,
        body: object | undefined,
        thenA: (id: string) => Promise<void>,
      ): Row => ({
        method,
        path: `${W}/:id${suffix}`,
        kind: 'by-id',
        check: async () => {
          const id = await webhookOfA();
          await expectHiddenFromB(method, (x) => `${W}/${x}${suffix}`, id, body);
          await thenA(id);
          await call('delete', `${W}/${id}`, asA);
        },
      });
      return [
        {
          method: 'get',
          path: `${W}/events`,
          kind: 'not-tenant-scoped',
          why: 'the list of event names is the same for every organisation',
          check: async () => {
            const res = await call('get', `${W}/events`, asB).expect(200);
            expect(res.body.events.map((e: any) => e.name)).to.include('session_failed');
          },
        },
        {
          method: 'get',
          path: W,
          kind: 'collection',
          check: async () => {
            const id = await webhookOfA();
            const ids = async (h: Headers) =>
              (await call('get', W, h).expect(200)).body.webhooks.map((w: any) => w.id);
            expect(await ids(asA)).to.include(id);
            expect(await ids(asB)).to.not.include(id);
            await call('delete', `${W}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'post',
          path: W,
          kind: 'create',
          check: async () => {
            const res = await call('post', W, asB, {
              url: 'http://127.0.0.1:9/b',
              events: ['session_failed'],
            }).expect(201);
            const row = await db.webhookEndpoint.findUnique({ where: { id: res.body.webhook.id } });
            expect(row.organizationId).to.equal(ORG_B);
            await call('delete', `${W}/${res.body.webhook.id}`, asB).expect(204);
          },
        },
        byId('get', '', undefined, async (id) => {
          expect((await call('get', `${W}/${id}`, asA).expect(200)).body.id).to.equal(id);
        }),
        byId('patch', '', { name: 'taken' }, async (id) => {
          const res = await call('patch', `${W}/${id}`, asA, { name: 'checked' }).expect(200);
          expect(res.body.name).to.equal('checked');
        }),
        {
          method: 'delete',
          path: `${W}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await webhookOfA();
            await expectHiddenFromB('delete', (x) => `${W}/${x}`, id);
            await call('delete', `${W}/${id}`, asA).expect(204);
          },
        },
        byId('post', '/rotate-secret', undefined, async (id) => {
          const res = await call('post', `${W}/${id}/rotate-secret`, asA).expect(200);
          expect(res.body.secret).to.match(/^whsec_/);
        }),
        byId('post', '/test', {}, async (id) => {
          // Nothing listens on port 9: the send fails, and says so.
          const res = await call('post', `${W}/${id}/test`, asA, {}).expect(200);
          expect(res.body).to.include({ delivered: false, error: 'connect' });
        }),
        byId('get', '/deliveries', undefined, async (id) => {
          const deliveryId = await deliveryOf(id);
          const res = await call('get', `${W}/${id}/deliveries`, asA).expect(200);
          expect(res.body.deliveries.map((d: any) => d.id)).to.deep.equal([deliveryId]);
        }),
        {
          method: 'post',
          path: `${W}/:id/deliveries/:deliveryId/redeliver`,
          kind: 'by-id',
          check: async () => {
            const id = await webhookOfA();
            const deliveryId = await deliveryOf(id);
            await expectHiddenFromB(
              'post',
              (x) => `${W}/${x}/deliveries/${deliveryId}/redeliver`,
              id,
            );
            // Through B's own webhook, A's delivery is as unknown as a made-up one.
            const own = await call('post', W, asB, {
              url: 'http://127.0.0.1:9/b',
              events: ['device_new'],
            }).expect(201);
            const ownId = own.body.webhook.id;
            await expectHiddenFromB(
              'post',
              (x) => `${W}/${ownId}/deliveries/${x}/redeliver`,
              deliveryId,
            );
            await call('delete', `${W}/${ownId}`, asB).expect(204);
            const res = await call(
              'post',
              `${W}/${id}/deliveries/${deliveryId}/redeliver`,
              asA,
            ).expect(200);
            expect(res.body.status).to.equal('pending');
            await call('delete', `${W}/${id}`, asA).expect(204);
          },
        },
      ];
    }

    /** A team of A with one member of A, made over the API by A's admin (ADR-0038). */
    async function teamOfA(): Promise<string> {
      const user = await member(ORG_A);
      const res = await call('post', `${V1}/teams`, asA, {
        name: `team-a-${++n}`,
        members: [{ type: 'user', id: user.id }],
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.id;
    }
    /** The seven team routes; another organisation's team is 404, its people unknown members. */
    function teamRows(): Row[] {
      const T = `${V1}/teams`;
      return [
        {
          method: 'get',
          path: T,
          kind: 'collection',
          check: async () => {
            const id = await teamOfA();
            const ids = async (h: Headers) =>
              (await call('get', T, h).expect(200)).body.teams.map((t: any) => t.id);
            expect(await ids(asA)).to.include(id);
            expect(await ids(asB)).to.not.include(id);
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'post',
          path: T,
          kind: 'create',
          check: async () => {
            const userOfA = await member(ORG_A);
            const stranger = await call('post', T, asB, {
              name: `b-${++n}`,
              members: [{ type: 'user', id: userOfA.id }],
            });
            expect([stranger.status, stranger.body.error]).to.deep.equal([400, 'unknown_member']);
            const res = await call('post', T, asB, { name: `b-${++n}` }).expect(201);
            expect(
              (await db.team.findUnique({ where: { id: res.body.id } })).organizationId,
            ).to.equal(ORG_B);
            await call('delete', `${T}/${res.body.id}`, asB).expect(204);
          },
        },
        {
          method: 'get',
          path: `${T}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await teamOfA();
            await expectHiddenFromB('get', (x) => `${T}/${x}`, id);
            expect((await call('get', `${T}/${id}`, asA).expect(200)).body.members).to.have.length(
              1,
            );
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'patch',
          path: `${T}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await teamOfA();
            await expectHiddenFromB('patch', (x) => `${T}/${x}`, id, { description: 'b' });
            const res = await call('patch', `${T}/${id}`, asA, { description: 'a' }).expect(200);
            expect(res.body.description).to.equal('a');
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'delete',
          path: `${T}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await teamOfA();
            await expectHiddenFromB('delete', (x) => `${T}/${x}`, id);
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'post',
          path: `${T}/:id/members`,
          kind: 'by-id',
          check: async () => {
            const id = await teamOfA();
            const userOfB = await member(ORG_B);
            await expectHiddenFromB('post', (x) => `${T}/${x}/members`, id, {
              type: 'user',
              id: userOfB.id,
            });
            // Nor can A add B's people to its own team.
            const res = await call('post', `${T}/${id}/members`, asA, {
              type: 'user',
              id: userOfB.id,
            });
            expect([res.status, res.body.error]).to.deep.equal([400, 'unknown_member']);
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'delete',
          path: `${T}/:id/members/:type/:actorId`,
          kind: 'by-id',
          check: async () => {
            const id = await teamOfA();
            const [m] = (await call('get', `${T}/${id}`, asA).expect(200)).body.members;
            await expectHiddenFromB('delete', (x) => `${T}/${x}/members/user/${m.id}`, id);
            const res = await call('delete', `${T}/${id}/members/user/${m.id}`, asA).expect(200);
            expect(res.body.members).to.deep.equal([]);
            await call('delete', `${T}/${id}`, asA).expect(204);
          },
        },
      ];
    }

    /** A pool or group of A holding A's pixel-a, made over the API by A's admin. */
    async function deviceSetOfA(plural: 'pools' | 'groups'): Promise<string> {
      const res = await call('post', `${V1}/${plural}`, asA, {
        name: `a-${++n}`,
        devices: ['pixel-a'],
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.id;
    }
    /** The five rows of pools or groups (ADR-0020); another organisation's is 404. */
    function deviceSetRows(plural: 'pools' | 'groups'): Row[] {
      return [
        {
          method: 'get',
          path: `${V1}/${plural}`,
          kind: 'collection',
          check: async () => {
            const id = await deviceSetOfA(plural);
            const names = async (h: Headers) =>
              (await call('get', `${V1}/${plural}`, h).expect(200)).body[plural].map(
                (p: any) => p.name,
              );
            expect(await names(asA)).to.not.be.empty;
            expect(await names(asB)).to.deep.equal([]);
            // pixel-a must not stay pooled: later rows lease it.
            await call('delete', `${V1}/${plural}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'post',
          path: `${V1}/${plural}`,
          kind: 'create',
          check: async () => {
            // B cannot put A's device in its set: A's udid is as unknown to B as a made-up one.
            const onA = await call('post', `${V1}/${plural}`, asB, {
              name: `b-${++n}`,
              devices: ['pixel-a'],
            });
            expect([onA.status, onA.body.error]).to.deep.equal([400, 'unknown_device']);
            const res = await call('post', `${V1}/${plural}`, asB, {
              name: `b-${++n}`,
              devices: ['shared'],
            }).expect(201);
            const table = plural === 'pools' ? db.devicePool : db.deviceGroup;
            expect(
              (await table.findUnique({ where: { id: res.body.id } })).organizationId,
            ).to.equal(ORG_B);
            await call('delete', `${V1}/${plural}/${res.body.id}`, asB).expect(204);
            if (plural === 'pools') {
              const userOfA = await member(ORG_A);
              const stranger = await call('post', `${V1}/pools`, asB, {
                name: `b-${++n}`,
                members: [{ type: 'user', id: userOfA.id }],
              });
              expect([stranger.status, stranger.body.error]).to.deep.equal([400, 'unknown_member']);
            }
          },
        },
        {
          method: 'get',
          path: `${V1}/${plural}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await deviceSetOfA(plural);
            await expectHiddenFromB('get', (x) => `${V1}/${plural}/${x}`, id);
            expect(
              (await call('get', `${V1}/${plural}/${id}`, asA).expect(200)).body.devices,
            ).to.deep.equal(['pixel-a']);
            await call('delete', `${V1}/${plural}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'patch',
          path: `${V1}/${plural}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await deviceSetOfA(plural);
            await expectHiddenFromB('patch', (x) => `${V1}/${plural}/${x}`, id, { devices: [] });
            const res = await call('patch', `${V1}/${plural}/${id}`, asA, {
              description: 'checked',
            }).expect(200);
            expect([res.body.description, res.body.devices]).to.deep.equal([
              'checked',
              ['pixel-a'],
            ]);
            await call('delete', `${V1}/${plural}/${id}`, asA).expect(204);
          },
        },
        {
          method: 'delete',
          path: `${V1}/${plural}/:id`,
          kind: 'by-id',
          check: async () => {
            const id = await deviceSetOfA(plural);
            await expectHiddenFromB('delete', (x) => `${V1}/${plural}/${x}`, id);
            await call('delete', `${V1}/${plural}/${id}`, asA).expect(204);
          },
        },
      ];
    }

    /** The table. Every route under /xenon/api/v1 must appear here (see the guard below). */
    const ROUTES: Row[] = [
      // ── devices and sessions ───
      {
        method: 'get',
        path: `${V1}/devices`,
        kind: 'collection',
        check: async () => {
          const names = async (h: Headers) =>
            (await call('get', `${V1}/devices`, h).expect(200)).body
              .map((d: any) => `${d.udid}@${d.nodeName}`)
              .sort();
          expect(await names(asB)).to.deep.equal(['pixel-b@mac-b', 'shared@mac-b']);
          expect(await names(asA)).to.deep.equal(['pixel-a@mac-a', 'shared@mac-a']);
        },
      },
      {
        method: 'get',
        path: `${V1}/devices/:id/history`,
        kind: 'by-id',
        check: async () => {
          const idOf = async (orgId: string) =>
            (await db.device.findFirst({ where: { udid: 'shared', organizationId: orgId } })).id;
          const ofA = await idOf(ORG_A);
          await expectHiddenFromB('get', (x) => `${V1}/devices/${x}/history`, ofA);
          const devicesIn = async (h: Headers, id: string) =>
            new Set(
              (await call('get', `${V1}/devices/${id}/history`, h).expect(200)).body.events.map(
                (e: any) => e.ref,
              ),
            );
          // Each organisation reads its own device with the shared udid, written by its own Node.
          expect([...(await devicesIn(asA, ofA))]).to.deep.equal([nodeA.nodeId]);
          expect([...(await devicesIn(asB, await idOf(ORG_B)))]).to.deep.equal([nodeB.nodeId]);
        },
      },
      {
        method: 'get',
        path: `${V1}/nodes`,
        kind: 'collection',
        check: async () => {
          const nodes = async (h: Headers) =>
            (await call('get', `${V1}/nodes`, h).expect(200)).body.map(
              (n: any) => `${n.name}:${n.deviceCount}`,
            );
          // Each organisation sees its own Node, counting only its own devices.
          expect(await nodes(asA)).to.deep.equal(['mac-a:2']);
          expect(await nodes(asB)).to.deep.equal(['mac-b:2']);
        },
      },
      {
        method: 'put',
        path: `${V1}/devices/:id/metadata`,
        kind: 'by-id',
        check: async () => {
          const ofA = (
            await db.device.findFirst({ where: { udid: 'shared', organizationId: ORG_A } })
          ).id;
          await expectHiddenFromB('put', (x) => `${V1}/devices/${x}/metadata`, ofA, {
            metadata: { rack: 'b' },
          });
          await call('put', `${V1}/devices/${ofA}/metadata`, asA, {
            metadata: { rack: 'a' },
          }).expect(200);
          const metadata = async (h: Headers) =>
            (await call('get', `${V1}/devices`, h).expect(200)).body.find(
              (d: any) => d.udid === 'shared',
            ).metadata;
          expect(await metadata(asA)).to.deep.equal({ rack: 'a' });
          expect(await metadata(asB)).to.deep.equal({});
        },
      },
      // Operator maintenance by Device.id: B can neither change nor read A's device, and the
      // same udid in each organisation is its own device.
      ...(['block', 'unblock', 'quarantine', 'unquarantine'] as const).map((action) => ({
        method: 'post' as const,
        path: `${V1}/devices/:id/${action}`,
        kind: 'by-id' as const,
        check: async () => {
          const idOf = async (orgId: string) =>
            (await db.device.findFirst({ where: { udid: 'shared', organizationId: orgId } })).id;
          const ofA = await idOf(ORG_A);
          const body = { reason: 'matrix' };
          await expectHiddenFromB('post', (x) => `${V1}/devices/${x}/${action}`, ofA, body);
          const stateOf = async (orgId: string) =>
            (await db.device.findFirst({ where: { udid: 'shared', organizationId: orgId } }))
              .lifecycleState;
          const before = await stateOf(ORG_B);
          // Undo each change so later rows see the fixture as it was.
          const undo = { block: 'unblock', quarantine: 'unquarantine' } as Record<string, string>;
          const forward = { unblock: 'block', unquarantine: 'quarantine' } as Record<
            string,
            string
          >;
          if (forward[action]) {
            await call('post', `${V1}/devices/${ofA}/${forward[action]}`, asA, body).expect(200);
          }
          await call('post', `${V1}/devices/${ofA}/${action}`, asA, body).expect(200);
          if (undo[action])
            await call('post', `${V1}/devices/${ofA}/${undo[action]}`, asA).expect(200);
          expect(await stateOf(ORG_B), "B's device with the same udid is untouched").to.equal(
            before,
          );
        },
      })),
      {
        method: 'get',
        path: `${V1}/devices/:id/tags`,
        kind: 'by-id',
        check: async () => {
          const ofA = (
            await db.device.findFirst({ where: { udid: 'shared', organizationId: ORG_A } })
          ).id;
          await expectHiddenFromB('get', (x) => `${V1}/devices/${x}/tags`, ofA);
          await call('get', `${V1}/devices/${ofA}/tags`, asA).expect(200);
        },
      },
      {
        method: 'put',
        path: `${V1}/devices/:id/tags`,
        kind: 'by-id',
        check: async () => {
          const ofA = (
            await db.device.findFirst({ where: { udid: 'shared', organizationId: ORG_A } })
          ).id;
          await expectHiddenFromB('put', (x) => `${V1}/devices/${x}/tags`, ofA, { tags: ['b'] });
          await call('put', `${V1}/devices/${ofA}/tags`, asA, { tags: ['a'] }).expect(200);
          const tags = async (h: Headers) =>
            (await call('get', `${V1}/devices`, h).expect(200)).body.find(
              (d: any) => d.udid === 'shared',
            ).tags;
          expect(await tags(asA)).to.deep.equal(['a']);
          expect(await tags(asB)).to.deep.equal([]);
        },
      },
      // ── pools and groups (ADR-0020) ───
      ...deviceSetRows('pools'),
      // ── teams (ADR-0038) ───
      ...teamRows(),
      // ── v1 webhooks (ADR-0028) ───
      ...webhookRows(),
      // The live event stream (ADR-0040): B never hears what A's devices do.
      {
        method: 'get',
        path: `${V1}/events`,
        kind: 'collection',
        check: async () => {
          const port = (server.address() as any).port;
          const listen = (headers: Headers) =>
            new Promise<{ lines: any[]; stop: () => void }>((resolve, reject) => {
              const lines: any[] = [];
              const req = http.get(
                { host: '127.0.0.1', port, path: `${V1}/events`, headers },
                (res) => {
                  if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
                  let buf = '';
                  res.on('data', (chunk) => {
                    buf += chunk;
                    let nl: number;
                    while ((nl = buf.indexOf('\n')) >= 0) {
                      lines.push(JSON.parse(buf.slice(0, nl)));
                      buf = buf.slice(nl + 1);
                    }
                  });
                  resolve({ lines, stop: () => req.destroy() });
                },
              );
              req.on('error', () => undefined);
            });
          const a = await listen(asA);
          const b = await listen(asB);
          try {
            // Let both subscriptions start before the change.
            await new Promise((r) => setTimeout(r, 300));
            const device = await db.device.findFirst({ where: { udid: 'pixel-a' } });
            await db.device.update({
              where: { id: device.id },
              data: { connectionState: 'NOT_READY' },
            });
            await db.device.update({
              where: { id: device.id },
              data: { connectionState: 'CONNECTED' },
            });
            const seen = () =>
              a.lines.filter((l) => l.type === 'device.state' && l.udid === 'pixel-a');
            for (let i = 0; i < 40 && seen().length < 2; i++) {
              await new Promise((r) => setTimeout(r, 100));
            }
            expect(seen().length).to.be.at.least(2);
            expect(b.lines.some((l) => l.udid === 'pixel-a')).to.equal(false);
            expect(b.lines[0]).to.deep.equal({ type: 'hello' });
          } finally {
            a.stop();
            b.stop();
          }
        },
      },
      ...deviceSetRows('groups'),
      // Private-network tunnels (ADR-0025); the client upgrade has its own row below.
      {
        method: 'get',
        path: `${V1}/network-tunnels`,
        kind: 'collection',
        check: async () => {
          const id = await tunnelOfA();
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/network-tunnels`, h).expect(200)).body.tunnels.map(
              (t: any) => t.id,
            );
          expect(await ids(asB)).to.not.include(id);
          expect(await ids(asA)).to.include(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/network-tunnels`,
        kind: 'create',
        check: async () => {
          const res = await call('post', `${V1}/network-tunnels`, asB, {
            name: 'b',
            hosts: ['staging.b:443'],
            orgId: ORG_A,
            organizationId: ORG_A,
          }).expect(201);
          const row = await db.networkTunnel.findUnique({ where: { id: res.body.id } });
          expect(row.organizationId).to.equal(ORG_B);
        },
      },
      {
        method: 'get',
        path: `${V1}/network-tunnels/:tunnelId`,
        kind: 'by-id',
        check: async () => {
          const id = await tunnelOfA();
          await expectHiddenFromB('get', (x) => `${V1}/network-tunnels/${x}`, id);
          await call('get', `${V1}/network-tunnels/${id}`, asA).expect(200);
        },
      },
      {
        method: 'delete',
        path: `${V1}/network-tunnels/:tunnelId`,
        kind: 'by-id',
        check: async () => {
          const id = await tunnelOfA();
          await expectHiddenFromB('delete', (x) => `${V1}/network-tunnels/${x}`, id);
          expect((await db.networkTunnel.findUnique({ where: { id } })).closedAt).to.equal(null);
          await call('delete', `${V1}/network-tunnels/${id}`, asA).expect(200);
        },
      },
      // ── audit trail ───
      {
        method: 'get',
        path: `${V1}/audit`,
        kind: 'collection',
        check: async () => {
          // Something A did, that B's admin must never see.
          await invite(ORG_A, `audit-a-${++n}@example.com`);
          const orgs = async (h: Headers) =>
            new Set(
              (await call('get', `${V1}/audit?limit=500`, h).expect(200)).body.events.map(
                (e: any) => e.orgId,
              ),
            );
          expect([...(await orgs(asA))]).to.deep.equal([ORG_A]);
          expect([...(await orgs(asB))]).to.not.include(ORG_A);
          const invites = await call('get', `${V1}/audit?action=member.invite`, asB).expect(200);
          expect(invites.body.events.every((e: any) => e.orgId === ORG_B)).to.equal(true);
        },
      },
      {
        method: 'get',
        path: `${V1}/audit/export`,
        kind: 'collection',
        check: async () => {
          await invite(ORG_A, `audit-x-${++n}@example.com`);
          const lines = async (h: Headers) =>
            String((await call('get', `${V1}/audit/export`, h).expect(200)).text)
              .split('\n')
              .filter(Boolean)
              .map((l) => JSON.parse(l));
          const ofA = await lines(asA);
          expect(ofA.some((e) => e.action === 'member.invite')).to.equal(true);
          expect(new Set(ofA.map((e) => e.orgId))).to.deep.equal(new Set([ORG_A]));
          const ofB = await lines(asB);
          expect(ofB.some((e) => e.orgId === ORG_A)).to.equal(false);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions`,
        kind: 'create',
        check: async () => {
          // Naming A's device by udid never reaches it: B waits for a device of its own.
          const aimed = await call('post', `${V1}/sessions`, asB, {
            capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' },
            queueTimeoutMs: 300,
            // A request times out on a dispatch pass, every 2 s: wait past at least one.
            waitMs: 5_000,
          });
          expect(aimed.status, JSON.stringify(aimed.body)).to.equal(408);
          // The shared udid is B's own device on B's Node.
          const own = await call('post', `${V1}/sessions`, asB, {
            capabilities: { platformName: 'Android', 'appium:udid': 'shared' },
            waitMs: 10_000,
          });
          expect(own.status, JSON.stringify(own.body)).to.equal(201);
          expect(own.body.device.udid).to.equal('shared');
          const lease = await db.deviceLease.findFirst({
            where: { ownerId: own.body.sessionId },
            include: { device: true },
          });
          expect(lease.organizationId).to.equal(ORG_B);
          expect(lease.device).to.include({ organizationId: ORG_B, host: 'mac-b' });
          const req = await db.sessionRequest.findUnique({ where: { id: own.body.sessionId } });
          expect(req.organizationId).to.equal(ORG_B);
          await endSession(own.body.sessionId, asB);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions`,
        kind: 'collection',
        check: async () => {
          const id = await sessionOfA();
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/sessions`, h).expect(200)).body.sessions.map(
              (s: any) => s.id,
            );
          expect(await ids(asA)).to.include(id);
          expect(await ids(asB)).to.not.include(id);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/summary`,
        kind: 'collection',
        check: async () => {
          const total = async (h: Headers) =>
            (await call('get', `${V1}/sessions/summary`, h).expect(200)).body.current.total;
          const [a0, b0] = [await total(asA), await total(asB)];
          const id = await sessionOfA();
          // A's session counts for A only.
          expect(await total(asA)).to.equal(a0 + 1);
          expect(await total(asB)).to.equal(b0);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/recent-manual`,
        kind: 'collection',
        check: async () => {
          const id = await sessionOfA();
          // A's key may not start a manual session (people only): its row is made one, unkept.
          await db.$executeRawUnsafe(`UPDATE "Session" SET origin = 'manual' WHERE id = $1`, id);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/sessions/recent-manual`, h).expect(200)).body.sessions.map(
              (s: any) => s.id,
            );
          expect(await ids(asA)).to.deep.equal([id]);
          expect(await ids(asB)).to.deep.equal([]);
          await endSession(id);
          await db.$executeRawUnsafe(`UPDATE "Session" SET origin = 'test' WHERE id = $1`, id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/performance-trends`,
        kind: 'collection',
        check: async () => {
          const sessions = async (h: Headers) =>
            (await call('get', `${V1}/sessions/performance-trends`, h).expect(200)).body.points
              .map((p: any) => p.sessions)
              .reduce((x: number, y: number) => x + y, 0);
          const [a0, b0] = [await sessions(asA), await sessions(asB)];
          const id = await sessionOfA();
          // A's session rolled up (ADR-0035) counts for A only.
          await db.sessionPerformance.create({
            data: {
              sessionId: id,
              organizationId: ORG_A,
              samples: 1,
              deviceCpuN: 1,
              deviceCpuSum: 12.5,
              deviceCpuPeak: 12.5,
              deviceCpuP95: 12.5,
              summarizedAt: new Date(),
            },
          });
          expect(await sessions(asA)).to.equal(a0 + 1);
          expect(await sessions(asB)).to.equal(b0);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/export`,
        kind: 'collection',
        check: async () => {
          const id = await sessionOfA();
          const ids = async (h: Headers) =>
            (
              await call('get', `${V1}/sessions/export?format=json`, h).expect(200)
            ).body.sessions.map((s: any) => s.id);
          expect(await ids(asA)).to.include(id);
          expect(await ids(asB)).to.not.include(id);
          const csv = await call('get', `${V1}/sessions/export?format=csv`, asB).expect(200);
          expect(csv.text).to.not.contain(id);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/builds`,
        kind: 'collection',
        check: async () => {
          const res = await call('post', `${V1}/sessions`, asA, {
            capabilities: {
              platformName: 'Android',
              'appium:udid': 'pixel-a',
              'xenon:build': 'matrix-build',
            },
            waitMs: 10_000,
          });
          expect(res.status, JSON.stringify(res.body)).to.equal(201);
          const names = async (h: Headers) =>
            (await call('get', `${V1}/builds`, h).expect(200)).body.builds.map((b: any) => b.name);
          expect(await names(asA)).to.include('matrix-build');
          expect(await names(asB)).to.not.include('matrix-build');
          await endSession(res.body.sessionId);
          // A build with only information and no session is listed too, in its organisation only.
          await call('put', `${V1}/builds/info?name=matrix-build-info`, asA, {
            branch: 'main',
          }).expect(200);
          expect(await names(asA)).to.include('matrix-build-info');
          expect(await names(asB)).to.not.include('matrix-build-info');
        },
      },
      {
        method: 'get',
        path: `${V1}/builds/by-name`,
        kind: 'by-id',
        check: async () => {
          const res = await call('post', `${V1}/sessions`, asA, {
            capabilities: {
              platformName: 'Android',
              'appium:udid': 'pixel-a',
              'xenon:build': 'matrix-build-2',
            },
            waitMs: 10_000,
          });
          expect(res.status, JSON.stringify(res.body)).to.equal(201);
          await call('get', `${V1}/builds/by-name?name=matrix-build-2`, asA).expect(200);
          await call('get', `${V1}/builds/by-name?name=matrix-build-2`, asB).expect(404);
          await endSession(res.body.sessionId);
        },
      },
      {
        method: 'get',
        path: `${V1}/builds/test-cases`,
        kind: 'by-id',
        check: async () => {
          const res = await call('post', `${V1}/sessions`, asA, {
            capabilities: {
              platformName: 'Android',
              'appium:udid': 'pixel-a',
              'xenon:build': 'matrix-build-tc',
              'xenon:testCase': 'Matrix#listed',
            },
            waitMs: 10_000,
          });
          expect(res.status, JSON.stringify(res.body)).to.equal(201);
          const own = await call('get', `${V1}/builds/test-cases?name=matrix-build-tc`, asA);
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          expect(own.body.tests.map((t: any) => t.testCase)).to.deep.equal(['Matrix#listed']);
          await expectHiddenFromB(
            'get',
            (x) => `${V1}/builds/test-cases?name=${encodeURIComponent(x)}`,
            'matrix-build-tc',
          );
          await endSession(res.body.sessionId);
        },
      },
      {
        method: 'get',
        path: `${V1}/builds/comparison`,
        kind: 'by-id',
        check: async () => {
          for (const build of ['matrix-build-old', 'matrix-build-new']) {
            const res = await call('post', `${V1}/sessions`, asA, {
              capabilities: {
                platformName: 'Android',
                'appium:udid': 'pixel-a',
                'xenon:build': build,
                'xenon:testCase': 'Matrix#compared',
              },
              waitMs: 10_000,
            });
            expect(res.status, JSON.stringify(res.body)).to.equal(201);
            await endSession(res.body.sessionId);
          }
          const path = (name: string, baseline: string) =>
            `${V1}/builds/comparison?${new URLSearchParams({ name, baseline })}`;
          const own = await call('get', path('matrix-build-new', 'matrix-build-old'), asA);
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          expect(own.body.rows.map((r: any) => r.testCase)).to.deep.equal(['Matrix#compared']);
          await expectHiddenFromB('get', (x) => path(x, 'matrix-build-old'), 'matrix-build-new');
          // Nor as the baseline of a build B may see.
          await db.build.create({
            data: { organizationId: ORG_B, name: 'matrix-build-b', branch: 'main' },
          });
          await expectHiddenFromB('get', (x) => path('matrix-build-b', x), 'matrix-build-old');
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/test-cases`,
        kind: 'by-id',
        check: async () => {
          const res = await call('post', `${V1}/sessions`, asA, {
            capabilities: {
              platformName: 'Android',
              'appium:udid': 'pixel-a',
              'xenon:testCase': 'Matrix#served',
            },
            waitMs: 10_000,
          });
          expect(res.status, JSON.stringify(res.body)).to.equal(201);
          const id = res.body.sessionId;
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/test-cases`, id);
          const own = await call('get', `${V1}/sessions/${id}/test-cases`, asA);
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          expect(own.body.testCases.map((t: any) => t.testCase)).to.deep.equal(['Matrix#served']);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/builds/test-results`,
        kind: 'create',
        check: async () => {
          const xml =
            '<testsuite name="m"><testcase classname="Matrix" name="report"/></testsuite>';
          const upload = (h: Headers) =>
            (request(server) as any)
              .post(`${V1}/builds/test-results?name=matrix-report`)
              .set(h)
              .set('Content-Type', 'application/xml')
              .send(xml);
          await upload(asA).expect(200);
          // The same bytes under the same name in B: B's own report, never "A's repeated".
          expect((await upload(asB).expect(200)).body.repeated).to.equal(false);
          const rows = await db.testCase.findMany({
            where: { testId: 'Matrix#report' },
            select: { organizationId: true, buildId: true },
          });
          expect(rows.map((r: any) => r.organizationId).sort()).to.deep.equal(
            [ORG_A, ORG_B].sort(),
          );
          for (const r of rows) expect(r.buildId).to.contain(r.organizationId);
          expect(await db.testReport.count({ where: { organizationId: ORG_A } })).to.equal(1);
        },
      },
      {
        method: 'put',
        path: `${V1}/builds/info`,
        kind: 'create',
        check: async () => {
          await call('put', `${V1}/builds/info?name=matrix-info`, asA, { branch: 'a' }).expect(200);
          const asOrgB = await call('put', `${V1}/builds/info?name=matrix-info`, asB, {
            branch: 'b',
          }).expect(200);
          expect(asOrgB.body.info).to.deep.equal({ branch: 'b' });
          const builds = await db.build.findMany({
            where: { name: 'matrix-info' },
            select: { organizationId: true, branch: true },
          });
          expect(builds.map((b: any) => [b.organizationId, b.branch]).sort()).to.deep.equal(
            [
              [ORG_A, 'a'],
              [ORG_B, 'b'],
            ].sort(),
          );
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}`, id);
          expect((await call('get', `${V1}/sessions/${id}`, asA).expect(200)).body.status).to.equal(
            'ALLOCATED',
          );
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/renew`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/renew`, id, {});
          await call('post', `${V1}/sessions/${id}/renew`, asA, {}).expect(200);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/screenshots`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/screenshots`, id, {});
          // The fake Node does not run device.screenshot: A reaches the Node check, B never does.
          const own = await call('post', `${V1}/sessions/${id}/screenshots`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/keep`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/keep`, id, {});
          // A's key started a test session: its creator reaches the rule, which is not manual.
          const own = await call('post', `${V1}/sessions/${id}/keep`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.equal(409);
          expect(own.body.error).to.equal('not_manual');
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/test-cases/start`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const body = { testCase: 'Matrix#start' };
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/test-cases/start`, id, body);
          const own = await call('post', `${V1}/sessions/${id}/test-cases/start`, asA, body);
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          const row = await db.testCase.findUnique({ where: { id: own.body.testCaseId } });
          expect(row.organizationId).to.equal(ORG_A);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/test-cases/end`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await call('post', `${V1}/sessions/${id}/test-cases/start`, asA, {
            testCase: 'Matrix#end',
          }).expect(200);
          const body = { status: 'passed' };
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/test-cases/end`, id, body);
          // B's attempt closed nothing: A's test is still open for A to end.
          const own = await call('post', `${V1}/sessions/${id}/test-cases/end`, asA, body);
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/commands`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          // A timeline entry of A's session, as the WebDriver endpoint writes them.
          await db.sessionCommand.create({
            data: {
              id: randomUUID(),
              organizationId: ORG_A,
              sessionId: id,
              seq: 0,
              kind: 'command',
              method: 'POST',
              path: '',
              name: 'new session',
              status: 200,
              startedAt: new Date(),
              durationMs: 1,
            },
          });
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/commands`, id);
          const own = await call('get', `${V1}/sessions/${id}/commands`, asA).expect(200);
          expect(own.body.items.map((c: any) => c.name)).to.deep.equal(['new session']);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/metrics`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const device = await db.device.findFirst({ where: { organizationId: ORG_A } });
          // A batch of A's session, as the gateway stores them (ADR-0035).
          await db.sessionMetricBatch.create({
            data: {
              organizationId: ORG_A,
              sessionId: id,
              deviceId: device.id,
              firstAt: new Date(),
              lastAt: new Date(),
              samples: [{ t: Date.now(), deviceCpu: 12.5 }],
            },
          });
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/metrics`, id);
          const own = await call('get', `${V1}/sessions/${id}/metrics`, asA).expect(200);
          expect(own.body.samples.map((s: any) => s.deviceCpu)).to.deep.equal([12.5]);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/crashes`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          // A crash of A's session, as the gateway stores them (ADR-0058).
          await db.sessionCrash.create({
            data: {
              organizationId: ORG_A,
              sessionId: id,
              kind: 'crash',
              process: 'com.example.a',
              at: new Date(),
              summary: 'java.lang.RuntimeException: a',
              source: 'logcat',
            },
          });
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/crashes`, id);
          const own = await call('get', `${V1}/sessions/${id}/crashes`, asA).expect(200);
          expect(own.body.crashes.map((c: any) => c.process)).to.deep.equal(['com.example.a']);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/failure`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/failure`, id);
          const own = await call('get', `${V1}/sessions/${id}/failure`, asA).expect(200);
          expect(own.body).to.include({ sessionId: id, category: null });
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/bug-report`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB(
            'post',
            (x) => `${V1}/sessions/${x}/bug-report?mode=full`,
            id,
            {},
          );
          const own = await call('post', `${V1}/sessions/${id}/bug-report?mode=full`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          expect(own.headers['content-type']).to.contain('application/zip');
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/recording`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/recording`, id);
          const own = await call('get', `${V1}/sessions/${id}/recording`, asA).expect(200);
          expect(own.body).to.include({ sessionId: id });
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/marks`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const mark = {
            at: Date.now(),
            shape: 'rect',
            geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
            color: '#ff0000',
          };
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/marks`, id, mark);
          await call('post', `${V1}/sessions/${id}/marks`, asA, mark).expect(201);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/marks/clear`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const body = { at: Date.now() };
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/marks/clear`, id, body);
          await call('post', `${V1}/sessions/${id}/marks/clear`, asA, body).expect(200);
          await endSession(id);
        },
      },
      {
        method: 'delete',
        path: `${V1}/sessions/:sessionId/marks/:id`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const mark = await call('post', `${V1}/sessions/${id}/marks`, asA, {
            at: Date.now(),
            shape: 'rect',
            geometry: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
            color: '#ff0000',
          }).expect(201);
          await expectHiddenFromB('delete', (x) => `${V1}/sessions/${x}/marks/${mark.body.id}`, id);
          await call('delete', `${V1}/sessions/${id}/marks/${mark.body.id}`, asA).expect(204);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/bookmarks`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const body = { label: 'checkout' };
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/bookmarks`, id, body);
          await call('post', `${V1}/sessions/${id}/bookmarks`, asA, body).expect(201);
          await endSession(id);
        },
      },
      {
        method: 'delete',
        path: `${V1}/sessions/:sessionId/bookmarks/:id`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          const b = await call('post', `${V1}/sessions/${id}/bookmarks`, asA, {
            label: 'x',
          }).expect(201);
          await expectHiddenFromB(
            'delete',
            (x) => `${V1}/sessions/${x}/bookmarks/${b.body.id}`,
            id,
          );
          await call('delete', `${V1}/sessions/${id}/bookmarks/${b.body.id}`, asA).expect(204);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/proof-bundle`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/proof-bundle`, id, {});
          const own = await call('post', `${V1}/sessions/${id}/proof-bundle`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          expect(own.headers['content-type']).to.contain('application/zip');
          await endSession(id);
        },
      },
      ...(['start', 'stop'] as const).map((what) => ({
        method: 'post' as const,
        path: `${V1}/sessions/:sessionId/recording/${what}`,
        kind: 'by-id' as const,
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/recording/${what}`, id, {});
          // The fake Node of the matrix lists no recording commands: A reaches the Node check
          // (409 unsupported, or 501 without storage), B never does.
          const own = await call('post', `${V1}/sessions/${id}/recording/${what}`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      })),
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/recording/burned`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/recording/burned`, id);
          // No part was recorded: A learns that (404 not_found, or 501 without ffmpeg's
          // probe being reached), B only that there is no session.
          const own = await call('get', `${V1}/sessions/${id}/recording/burned`, asA);
          expect(own.status, JSON.stringify(own.body)).to.be.oneOf([404, 501]);
          if (own.status === 404) expect(own.body.error).to.equal('not_found');
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/device-config`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/device-config`, id, {
            fontScale: 1.2,
          });
          // The fake Node does not run device.configure: A reaches the Node check, B never does.
          const own = await call('post', `${V1}/sessions/${id}/device-config`, asA, {
            fontScale: 1.2,
          });
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/network`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/network`, id, {
            airplane: true,
          });
          // The fake Node does not run device.network: A reaches the Node check, B never does.
          const own = await call('post', `${V1}/sessions/${id}/network`, asA, { airplane: true });
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/clipboard`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/clipboard`, id);
          // The fake Node does not run device.clipboard: A reaches the Node check, B never does.
          const own = await call('get', `${V1}/sessions/${id}/clipboard`, asA);
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/inspect/source`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/inspect/source`, id);
          // A plain v1 session runs no Appium: A reaches the running-test check (409), B never does.
          const own = await call('get', `${V1}/sessions/${id}/inspect/source`, asA);
          expect(own.status, JSON.stringify(own.body)).to.equal(409);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/inspect/window`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/inspect/window`, id);
          // A plain v1 session runs no Appium: A reaches the running-test check (409), B never does.
          const own = await call('get', `${V1}/sessions/${id}/inspect/window`, asA);
          expect(own.status, JSON.stringify(own.body)).to.equal(409);
          await endSession(id);
        },
      },
      {
        method: 'post',
        path: `${V1}/sessions/:sessionId/inspect/find`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('post', (x) => `${V1}/sessions/${x}/inspect/find`, id, {
            strategy: 'id',
            selector: 'x',
          });
          // A plain v1 session runs no Appium: A reaches the running-test check (409), B never does.
          const own = await call('post', `${V1}/sessions/${id}/inspect/find`, asA, {
            strategy: 'id',
            selector: 'x',
          });
          expect(own.status, JSON.stringify(own.body)).to.equal(409);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/device-log/live`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/device-log/live`, id);
          // The fake Node does not stream logs: A reaches the Node check, B never does.
          const own = await call('get', `${V1}/sessions/${id}/device-log/live`, asA);
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/network/requests`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/network/requests`, id);
          // The fake Node does not capture: A reaches the Node check, B never does.
          const own = await call('get', `${V1}/sessions/${id}/network/requests`, asA);
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/sessions/:sessionId/network/requests/:requestId`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('get', (x) => `${V1}/sessions/${x}/network/requests/${x}-1`, id);
          const own = await call('get', `${V1}/sessions/${id}/network/requests/${id}-1`, asA);
          expect(own.status, JSON.stringify(own.body)).to.not.equal(404);
          await endSession(id);
        },
      },
      {
        method: 'delete',
        path: `${V1}/sessions/:sessionId`,
        kind: 'by-id',
        check: async () => {
          const id = await sessionOfA();
          await expectHiddenFromB('delete', (x) => `${V1}/sessions/${x}`, id);
          expect((await call('get', `${V1}/sessions/${id}`, asA).expect(200)).body.status).to.equal(
            'ALLOCATED',
          );
          await call('delete', `${V1}/sessions/${id}`, asA).expect(204);
        },
      },

      // ── SDK leases (ADR-0030) ───
      // The plugin's contract: an unknown lease, another organisation's and a wrong token all
      // answer the same 403 token_mismatch, so B holding A's lease id and token learns nothing.
      {
        method: 'get',
        path: `${V1}/sdk/version`,
        kind: 'not-tenant-scoped',
        why: "the Hub's version and the lease features it offers, the same for everyone",
        check: async () => {
          const res = await call('get', `${V1}/sdk/version`, asB).expect(200);
          expect(res.body.supports).to.include('lease-groups');
        },
      },
      {
        method: 'get',
        path: `${V1}/sdk/leases`,
        kind: 'collection',
        check: async () => {
          const lease = await sdkLeaseOfA();
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/sdk/leases`, h).expect(200)).body.leases.map(
              (l: any) => l.leaseId,
            );
          expect(await ids(asA)).to.include(lease.leaseId);
          expect(await ids(asB)).to.not.include(lease.leaseId);
          expect(JSON.stringify((await call('get', `${V1}/sdk/leases`, asA)).body)).to.not.contain(
            lease.leaseToken,
          );
          await releaseLeaseOfA(lease);
        },
      },
      {
        method: 'post',
        path: `${V1}/sdk/leases`,
        kind: 'create',
        check: async () => {
          // Naming A's device never reaches it: B sees no such device.
          const aimed = await call('post', `${V1}/sdk/leases`, asB, {
            filters: { platform: 'android', udid: 'pixel-a' },
          });
          expect(aimed.status, JSON.stringify(aimed.body)).to.equal(404);
          expect(aimed.body.error).to.equal('no_matching_device');
          const own = await call('post', `${V1}/sdk/leases`, asB, {
            filters: { platform: 'android', udid: 'shared' },
          });
          expect(own.status, JSON.stringify(own.body)).to.equal(201);
          expect(own.body.device.host).to.equal('mac-b');
          const row = await db.sdkLease.findUnique({ where: { id: own.body.leaseId } });
          expect(row.organizationId).to.equal(ORG_B);
          // A session of B cannot run on A's lease, with or without A's token.
          const lease = await sdkLeaseOfA();
          const onA = await call('post', `${V1}/sessions`, asB, {
            capabilities: { platformName: 'Android', 'xenon:lease': lease.leaseId },
          });
          const onNothing = await call('post', `${V1}/sessions`, asB, {
            capabilities: { platformName: 'Android', 'xenon:lease': `missing-${randomUUID()}` },
          });
          expect(onA.status).to.equal(403);
          expect(onA.body.error).to.equal(onNothing.body.error);
          await releaseLeaseOfA(lease);
          await call('delete', `${V1}/sdk/leases/${own.body.leaseId}`, {
            ...asB,
            'x-xenon-lease-token': own.body.leaseToken,
          }).expect(204);
        },
      },
      ...(
        [
          ['get', `${V1}/sdk/leases/:id`, ''],
          ['post', `${V1}/sdk/leases/:id/heartbeat`, '/heartbeat'],
          ['post', `${V1}/sdk/leases/:id/extend`, '/extend'],
          ['delete', `${V1}/sdk/leases/:id`, ''],
        ] as [Method, string, string][]
      ).map(
        ([method, path, suffix]): Row => ({
          method,
          path,
          kind: 'by-id',
          check: async () => {
            const lease = await sdkLeaseOfA();
            const withToken = (h: Headers) => ({ ...h, 'x-xenon-lease-token': lease.leaseToken });
            const body = suffix === '/extend' ? { durationMs: 120_000 } : undefined;
            const onA = await call(
              method,
              `${V1}/sdk/leases/${lease.leaseId}${suffix}`,
              withToken(asB),
              body,
            );
            const onNothing = await call(
              method,
              `${V1}/sdk/leases/missing-${randomUUID()}${suffix}`,
              withToken(asB),
              body,
            );
            expect(onA.status, `${method} ${path} as B`).to.equal(403);
            expect(onA.body).to.deep.equal(onNothing.body);
            // B's attempt changed nothing: the lease is A's, live, and A may act on it.
            const own = await call(
              method,
              `${V1}/sdk/leases/${lease.leaseId}${suffix}`,
              withToken(asA),
              body,
            );
            expect(own.status, JSON.stringify(own.body)).to.be.oneOf([200, 204]);
            await releaseLeaseOfA(lease);
          },
        }),
      ),

      // ── bookings (XEN-132) ───
      {
        method: 'get',
        path: `${V1}/bookings`,
        kind: 'collection',
        check: async () => {
          const booking = await bookingOfA();
          const range = `from=${Date.now()}&to=${Date.now() + 24 * 3_600_000}`;
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/bookings?${range}`, h).expect(200)).body.bookings.map(
              (b: any) => b.id,
            );
          expect(await ids(asA)).to.include(booking.id);
          expect(await ids(asB)).to.not.include(booking.id);
          await call('delete', `${V1}/bookings/${booking.id}`, asA).expect(200);
        },
      },
      {
        method: 'post',
        path: `${V1}/bookings`,
        kind: 'create',
        check: async () => {
          const ofA = await db.device.findFirst({ where: { udid: 'pixel-a' } });
          const ofB = await db.device.findFirst({
            where: { udid: 'shared', organizationId: ORG_B },
          });
          const slot = { startsAt: Date.now() + 2 * 3_600_000, endsAt: Date.now() + 3 * 3_600_000 };
          // A's device id is as unknown to B as a made-up one.
          const aimed = await call('post', `${V1}/bookings`, asB, { deviceId: ofA.id, ...slot });
          const none = await call('post', `${V1}/bookings`, asB, {
            deviceId: `missing-${randomUUID()}`,
            ...slot,
          });
          expect(aimed.status).to.equal(404);
          expect(aimed.body).to.deep.equal(none.body);
          const own = await call('post', `${V1}/bookings`, asB, { deviceId: ofB.id, ...slot });
          expect(own.status, JSON.stringify(own.body)).to.equal(201);
          const row = await db.deviceBooking.findUnique({ where: { id: own.body.booking.id } });
          expect(row.organizationId).to.equal(ORG_B);
          await call('delete', `${V1}/bookings/${own.body.booking.id}`, asB).expect(200);
        },
      },
      {
        method: 'get',
        path: `${V1}/bookings/:id`,
        kind: 'by-id',
        check: async () => {
          const booking = await bookingOfA();
          await expectHiddenFromB('get', (id) => `${V1}/bookings/${id}`, booking.id);
          await call('get', `${V1}/bookings/${booking.id}`, asA).expect(200);
          await call('delete', `${V1}/bookings/${booking.id}`, asA).expect(200);
        },
      },
      {
        method: 'delete',
        path: `${V1}/bookings/:id`,
        kind: 'by-id',
        check: async () => {
          const booking = await bookingOfA();
          await expectHiddenFromB('delete', (id) => `${V1}/bookings/${id}`, booking.id);
          // B's attempt changed nothing: the booking is still A's, and A may cancel it.
          const own = await call('delete', `${V1}/bookings/${booking.id}`, asA).expect(200);
          expect(own.body.booking.state).to.equal('cancelled');
        },
      },

      // ── network capture (ADR-0034) ───
      {
        method: 'get',
        path: `${V1}/network-capture/ca`,
        kind: 'collection',
        check: async () => {
          const pem = (name: string) =>
            `-----BEGIN CERTIFICATE-----\nQ0E${name}=\n-----END CERTIFICATE-----\n`;
          const nodeOfA = await db.node.findFirst({ where: { organizationId: ORG_A } });
          const nodeOfB = await db.node.findFirst({ where: { organizationId: ORG_B } });
          await db.node.update({ where: { id: nodeOfA.id }, data: { captureCaPem: pem('A') } });
          await db.node.update({ where: { id: nodeOfB.id }, data: { captureCaPem: pem('B') } });
          const ofB = (await call('get', `${V1}/network-capture/ca`, asB).expect(200)).text;
          expect(ofB).to.contain('Q0EB').and.not.contain('Q0EA');
          const ofA = (await call('get', `${V1}/network-capture/ca`, asA).expect(200)).text;
          expect(ofA).to.contain('Q0EA').and.not.contain('Q0EB');
        },
      },

      // ── lab operations (ADR-0033) ───
      // Each organisation sees its own Nodes, devices, alerts and thresholds, and nothing else.
      {
        method: 'get',
        path: `${V1}/lab/health`,
        kind: 'collection',
        check: async () => {
          const udids = async (h: Headers) => {
            const body = (await call('get', `${V1}/lab/health`, h).expect(200)).body;
            return { total: body.devices.total, nodes: body.nodes.map((n: any) => n.id) };
          };
          const ofB = await udids(asB);
          expect(ofB.total).to.equal(await db.device.count({ where: { organizationId: ORG_B } }));
          const nodesOfA = (await db.node.findMany({ where: { organizationId: ORG_A } })).map(
            (n: any) => n.id,
          );
          for (const id of nodesOfA) expect(ofB.nodes).to.not.include(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/lab/utilisation`,
        kind: 'collection',
        check: async () => {
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/lab/utilisation`, h).expect(200)).body.items.map(
              (i: any) => i.id,
            );
          const devicesOfA = (await db.device.findMany({ where: { organizationId: ORG_A } })).map(
            (d: any) => d.id,
          );
          expect(await ids(asA)).to.include.members(devicesOfA);
          for (const id of devicesOfA) expect(await ids(asB)).to.not.include(id);
        },
      },
      {
        method: 'get',
        path: `${V1}/lab/alerts`,
        kind: 'collection',
        check: async () => {
          const alert = await db.labAlert.create({
            data: {
              organizationId: ORG_A,
              kind: 'queue_stalled',
              subjectType: 'queue',
              subjectId: `queue-${randomUUID()}`,
              state: 'open',
              openedAt: new Date(),
            },
          });
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/lab/alerts?state=all`, h).expect(200)).body.alerts.map(
              (a: any) => a.id,
            );
          expect(await ids(asA)).to.include(alert.id);
          expect(await ids(asB)).to.not.include(alert.id);
          await db.labAlert.delete({ where: { id: alert.id } });
        },
      },
      {
        method: 'get',
        path: `${V1}/lab/alert-settings`,
        kind: 'self',
        check: async () => {
          await db.labAlertSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, queueWaitMinutes: 7 },
            update: { queueWaitMinutes: 7 },
          });
          const of = async (h: Headers) =>
            (await call('get', `${V1}/lab/alert-settings`, h).expect(200)).body.queueWaitMinutes;
          expect(await of(asA)).to.equal(7);
          expect(await of(asB)).to.not.equal(7);
        },
      },
      {
        method: 'put',
        path: `${V1}/lab/alert-settings`,
        kind: 'create',
        check: async () => {
          const before = await db.labAlertSettings.findUnique({ where: { organizationId: ORG_A } });
          await call('put', `${V1}/lab/alert-settings`, asB, { deviceOfflineMinutes: 11 }).expect(
            200,
          );
          const ofB = await db.labAlertSettings.findUnique({ where: { organizationId: ORG_B } });
          expect(ofB.deviceOfflineMinutes).to.equal(11);
          const after = await db.labAlertSettings.findUnique({ where: { organizationId: ORG_A } });
          expect(after?.deviceOfflineMinutes ?? null).to.equal(
            before?.deviceOfflineMinutes ?? null,
          );
        },
      },
      {
        method: 'get',
        path: `${V1}/ai/settings`,
        kind: 'self',
        check: async () => {
          await db.aiSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, provider: 'ollama', model: 'a-model' },
            update: { provider: 'ollama', model: 'a-model' },
          });
          const of = async (h: Headers) =>
            (await call('get', `${V1}/ai/settings`, h).expect(200)).body.model;
          expect(await of(asA)).to.equal('a-model');
          expect(await of(asB)).to.not.equal('a-model');
        },
      },
      {
        method: 'put',
        path: `${V1}/ai/settings`,
        kind: 'create',
        check: async () => {
          const before = await db.aiSettings.findUnique({ where: { organizationId: ORG_A } });
          await call('put', `${V1}/ai/settings`, asB, {
            provider: 'ollama',
            model: 'b-model',
          }).expect(200);
          expect(
            (await db.aiSettings.findUnique({ where: { organizationId: ORG_B } })).model,
          ).to.equal('b-model');
          const after = await db.aiSettings.findUnique({ where: { organizationId: ORG_A } });
          expect(after?.model ?? null).to.equal(before?.model ?? null);
        },
      },
      {
        method: 'delete',
        path: `${V1}/ai/settings`,
        kind: 'create',
        check: async () => {
          await db.aiSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, provider: 'ollama', model: 'a-model' },
            update: { provider: 'ollama', model: 'a-model' },
          });
          await call('delete', `${V1}/ai/settings`, asB).expect(200);
          // B's reset leaves A's settings alone.
          expect(await db.aiSettings.findUnique({ where: { organizationId: ORG_A } })).to.not.equal(
            null,
          );
        },
      },
      {
        method: 'post',
        path: `${V1}/ai/settings/test`,
        kind: 'self',
        check: async () => {
          // A has a provider saved; B has none, so B's test with nothing named has nothing to try.
          await db.aiSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, provider: 'ollama', model: 'a-model' },
            update: { provider: 'ollama', model: 'a-model' },
          });
          await db.aiSettings.deleteMany({ where: { organizationId: ORG_B } });
          await call('post', `${V1}/ai/settings/test`, asB, {}).expect(400);
        },
      },
      {
        method: 'get',
        path: `${V1}/metrics`,
        kind: 'collection',
        check: async () => {
          // The device gauge of B adds up to B's devices, and none of A's.
          const total = (text: string) =>
            text
              .split('\n')
              .filter((l) => l.startsWith('xenon_devices{'))
              .reduce((sum, l) => sum + Number(l.split(' ').pop()), 0);
          const ofB = (await call('get', `${V1}/metrics`, asB).expect(200)).text;
          expect(total(ofB)).to.equal(await db.device.count({ where: { organizationId: ORG_B } }));
          const ofA = (await call('get', `${V1}/metrics`, asA).expect(200)).text;
          expect(total(ofA)).to.equal(await db.device.count({ where: { organizationId: ORG_A } }));
        },
      },

      // ── self-healing and Selector Health (ADR-0031) ───
      // A's heal and fingerprint are seeded in A; B sees none of them, and acting on A's selector
      // answers B exactly as a selector that never healed anywhere.
      {
        method: 'get',
        path: `${V1}/healing/events`,
        kind: 'collection',
        check: async () => {
          const heal = await healOfA();
          const ids = async (h: Headers, q = '') =>
            (await call('get', `${V1}/healing/events${q}`, h).expect(200)).body.events.map(
              (e: any) => e.id,
            );
          expect(await ids(asA)).to.include(heal.id);
          expect(await ids(asB)).to.deep.equal([]);
          expect(await ids(asB, `?sessionId=${heal.sessionId}`)).to.deep.equal([]);
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/selector-health`,
        kind: 'collection',
        check: async () => {
          await healOfA();
          const selectors = async (h: Headers) =>
            (await call('get', `${V1}/healing/selector-health`, h).expect(200)).body.map(
              (r: any) => r.selector,
            );
          expect(await selectors(asA)).to.include(HEALED_SELECTOR);
          expect(await selectors(asB)).to.deep.equal([]);
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/summary`,
        kind: 'collection',
        check: async () => {
          await healOfA();
          const total = async (h: Headers) =>
            (await call('get', `${V1}/healing/summary`, h).expect(200)).body.current.totalHeals;
          expect(await total(asA)).to.be.at.least(1);
          expect(await total(asB)).to.equal(0);
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/selectors`,
        kind: 'collection',
        check: async () => {
          await healOfA();
          const list = async (h: Headers) =>
            (await call('get', `${V1}/healing/selectors`, h).expect(200)).body;
          expect((await list(asA)).items.map((i: any) => i.selector)).to.include(HEALED_SELECTOR);
          expect((await list(asB)).total).to.equal(0);
        },
      },
      ...(
        [
          ['get', `${V1}/healing/selectors/detail`],
          ['get', `${V1}/healing/fingerprint`],
        ] as [Method, string][]
      ).map(
        ([method, path]): Row => ({
          method,
          path,
          kind: 'by-id',
          check: async () => {
            await healOfA();
            const q = (selector: string) =>
              `${path}?strategy=id&appId=com.app&selector=${encodeURIComponent(selector)}`;
            const onA = await call(method, q(HEALED_SELECTOR), asB);
            const onNothing = await call(method, q(`missing-${randomUUID()}`), asB);
            expect(onA.status, `${path} as B`).to.equal(404);
            expect(onA.body).to.deep.equal(onNothing.body);
            await call(method, q(HEALED_SELECTOR), asA).expect(200);
          },
        }),
      ),
      {
        method: 'post',
        path: `${V1}/healing/selector/state`,
        kind: 'by-id',
        check: async () => {
          await healOfA();
          const body = (selector: string) => ({
            original_strategy: 'id',
            original_selector: selector,
            appId: 'com.app',
            action: 'mute',
          });
          const onA = await call(
            'post',
            `${V1}/healing/selector/state`,
            asB,
            body(HEALED_SELECTOR),
          );
          const onNothing = await call(
            'post',
            `${V1}/healing/selector/state`,
            asB,
            body(`missing-${randomUUID()}`),
          );
          expect(onA.status).to.equal(404);
          expect(onA.body).to.deep.equal(onNothing.body);
          expect(await db.selectorState.count({ where: { selector: HEALED_SELECTOR } })).to.equal(
            0,
          );
          const own = await call(
            'post',
            `${V1}/healing/selector/state`,
            asA,
            body(HEALED_SELECTOR),
          );
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          await db.selectorState.deleteMany({ where: { selector: HEALED_SELECTOR } });
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/settings`,
        kind: 'self',
        check: async () => {
          await db.healingSettings.deleteMany({ where: { organizationId: ORG_B } });
          await db.healingSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, enabled: false },
            update: { enabled: false },
          });
          const of = async (h: Headers) =>
            (await call('get', `${V1}/healing/settings`, h).expect(200)).body.enabled;
          expect(await of(asA)).to.equal(false);
          expect(await of(asB)).to.equal(null);
          await db.healingSettings.deleteMany({ where: { organizationId: ORG_A } });
        },
      },
      {
        method: 'put',
        path: `${V1}/healing/settings`,
        kind: 'create',
        check: async () => {
          await db.healingSettings.deleteMany({ where: { organizationId: ORG_A } });
          await call('put', `${V1}/healing/settings`, asB, { enabled: false }).expect(200);
          expect(
            (await db.healingSettings.findUnique({ where: { organizationId: ORG_B } })).enabled,
          ).to.equal(false);
          // B's choice is B's alone, and audited in B with what it was and is.
          expect(
            await db.healingSettings.findUnique({ where: { organizationId: ORG_A } }),
          ).to.equal(null);
          const audited = await db.auditEvent.findFirst({
            where: { organizationId: ORG_B, action: 'healing.settings_update' },
            orderBy: { id: 'desc' },
          });
          expect(audited?.outcome).to.equal('success');
          expect(audited?.detail).to.include({ enabledAfter: false, effectiveAfter: false });
          await db.healingSettings.deleteMany({ where: { organizationId: ORG_B } });
        },
      },
      {
        method: 'get',
        path: `${V1}/retention`,
        kind: 'self',
        check: async () => {
          await db.retentionSettings.deleteMany({ where: { organizationId: ORG_B } });
          await db.retentionSettings.upsert({
            where: { organizationId: ORG_A },
            create: { organizationId: ORG_A, videoDays: 14, legalHold: true },
            update: { videoDays: 14, legalHold: true },
          });
          const of = async (h: Headers) =>
            (await call('get', `${V1}/retention`, h).expect(200)).body;
          expect((await of(asA)).artifacts.video.days).to.equal(14);
          expect((await of(asA)).legalHold).to.equal(true);
          expect((await of(asB)).artifacts.video.days).to.equal(null);
          expect((await of(asB)).legalHold).to.equal(false);
          await db.retentionSettings.deleteMany({ where: { organizationId: ORG_A } });
        },
      },
      {
        method: 'put',
        path: `${V1}/retention`,
        kind: 'create',
        check: async () => {
          await db.retentionSettings.deleteMany({ where: { organizationId: ORG_A } });
          await call('put', `${V1}/retention`, asB, {
            artifacts: { video: 3 },
            legalHold: true,
          }).expect(200);
          const b = await db.retentionSettings.findUnique({ where: { organizationId: ORG_B } });
          expect(b.videoDays).to.equal(3);
          expect(b.legalHold).to.equal(true);
          // B's policy is B's alone, and audited in B.
          expect(
            await db.retentionSettings.findUnique({ where: { organizationId: ORG_A } }),
          ).to.equal(null);
          const audited = await db.auditEvent.findFirst({
            where: { organizationId: ORG_B, action: 'retention.settings_update' },
            orderBy: { id: 'desc' },
          });
          expect(audited?.outcome).to.equal('success');
          expect(audited?.detail).to.include({ legalHoldAfter: true });
          await db.retentionSettings.deleteMany({ where: { organizationId: ORG_B } });
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/hotspots`,
        kind: 'collection',
        check: async () => {
          await healOfA();
          const hot = async (h: Headers) =>
            (await call('get', `${V1}/healing/hotspots?status=all`, h).expect(200)).body;
          expect((await hot(asA)).hotspots.map((r: any) => r.originalSelector)).to.include(
            HEALED_SELECTOR,
          );
          const ofB = await hot(asB);
          expect(ofB.hotspots).to.deep.equal([]);
          expect(ofB.totalScanned).to.equal(0);
        },
      },
      {
        method: 'get',
        path: `${V1}/healing/hotspots/violations`,
        kind: 'collection',
        check: async () => {
          await healOfA();
          const gate = async (h: Headers) =>
            (
              await call(
                'get',
                `${V1}/healing/hotspots/violations?minHealCount=1&windowDays=365`,
                h,
              ).expect(200)
            ).body;
          expect((await gate(asA)).violations.map((r: any) => r.originalSelector)).to.include(
            HEALED_SELECTOR,
          );
          expect(await gate(asB)).to.include({ violationCount: 0, totalHeals: 0 });
        },
      },
      {
        method: 'post',
        path: `${V1}/healing/digest/send`,
        kind: 'create',
        check: async () => {
          // B's digest holds B's heals and goes to B's webhooks: A's subscribed webhook gets none.
          await healOfA();
          const hook = await call('post', `${V1}/webhooks`, asA, {
            url: 'http://127.0.0.1:9/digest',
            events: ['selector_health_digest'],
            name: `a-digest-${++n}`,
          });
          expect(hook.status, JSON.stringify(hook.body)).to.equal(201);
          const endpointId = hook.body.webhook.id;
          const body = { windowDays: 365, minHealCount: 1 };
          const ofB = await call('post', `${V1}/healing/digest/send`, asB, body).expect(200);
          expect(ofB.body).to.include({ sent: 0, hotspotsIncluded: 0 });
          const queued = () => db.webhookEndpointDelivery.count({ where: { endpointId } });
          expect(await queued()).to.equal(0);
          const ofA = await call('post', `${V1}/healing/digest/send`, asA, body).expect(200);
          expect(ofA.body.sent).to.equal(1);
          expect(ofA.body.hotspotsIncluded).to.be.at.least(1);
          expect(await queued()).to.equal(1);
          await call('delete', `${V1}/webhooks/${endpointId}`, asA).expect(204);
        },
      },

      // ── session groups (ADR-0022) ───
      {
        method: 'post',
        path: `${V1}/session-groups`,
        kind: 'create',
        check: async () => {
          // Naming A's device by udid never reaches it; the group lands in B on B's device.
          const aimed = await call('post', `${V1}/session-groups`, asB, {
            devices: [
              { role: 'x', capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' } },
            ],
            queueTimeoutMs: 300,
            // A request times out on a dispatch pass, every 2 s: wait past at least one.
            waitMs: 5_000,
          });
          expect(aimed.status, JSON.stringify(aimed.body)).to.equal(408);
          const own = await call('post', `${V1}/session-groups`, asB, {
            devices: [
              { role: 'x', capabilities: { platformName: 'Android', 'appium:udid': 'shared' } },
            ],
            waitMs: 10_000,
          });
          expect(own.status, JSON.stringify(own.body)).to.equal(201);
          const lease = await db.deviceLease.findFirst({
            where: { ownerId: own.body.members[0].sessionId },
            include: { device: true },
          });
          expect(lease.organizationId).to.equal(ORG_B);
          expect(lease.device).to.include({ organizationId: ORG_B, host: 'mac-b' });
          await call('delete', `${V1}/session-groups/${own.body.groupId}`, asB).expect(204);
        },
      },
      {
        method: 'get',
        path: `${V1}/session-groups/:groupId`,
        kind: 'by-id',
        check: async () => {
          const id = await groupOfA();
          await expectHiddenFromB('get', (x) => `${V1}/session-groups/${x}`, id);
          const own = await call('get', `${V1}/session-groups/${id}`, asA).expect(200);
          expect(own.body.status).to.equal('ALLOCATED');
          await call('delete', `${V1}/session-groups/${id}`, asA).expect(204);
        },
      },
      {
        method: 'get',
        path: `${V1}/session-groups/:groupId/recordings`,
        kind: 'by-id',
        check: async () => {
          const id = await groupOfA();
          await expectHiddenFromB('get', (x) => `${V1}/session-groups/${x}/recordings`, id);
          const own = await call('get', `${V1}/session-groups/${id}/recordings`, asA).expect(200);
          expect(own.body.members).to.have.length(1);
          await call('delete', `${V1}/session-groups/${id}`, asA).expect(204);
        },
      },
      {
        method: 'post',
        path: `${V1}/session-groups/:groupId/proof-bundle`,
        kind: 'by-id',
        check: async () => {
          const id = await groupOfA();
          await expectHiddenFromB('post', (x) => `${V1}/session-groups/${x}/proof-bundle`, id, {});
          const own = await call('post', `${V1}/session-groups/${id}/proof-bundle`, asA, {});
          expect(own.status, JSON.stringify(own.body)).to.equal(200);
          await call('delete', `${V1}/session-groups/${id}`, asA).expect(204);
        },
      },
      {
        method: 'post',
        path: `${V1}/session-groups/:groupId/renew`,
        kind: 'by-id',
        check: async () => {
          const id = await groupOfA();
          await expectHiddenFromB('post', (x) => `${V1}/session-groups/${x}/renew`, id, {});
          await call('post', `${V1}/session-groups/${id}/renew`, asA, {}).expect(200);
          await call('delete', `${V1}/session-groups/${id}`, asA).expect(204);
        },
      },
      {
        method: 'delete',
        path: `${V1}/session-groups/:groupId`,
        kind: 'by-id',
        check: async () => {
          const id = await groupOfA();
          await expectHiddenFromB('delete', (x) => `${V1}/session-groups/${x}`, id);
          const own = await call('get', `${V1}/session-groups/${id}`, asA).expect(200);
          expect(own.body.status).to.equal('ALLOCATED');
          await call('delete', `${V1}/session-groups/${id}`, asA).expect(204);
        },
      },

      // ── artifacts (bytes in object storage; the matrix signs URLs offline) ───
      {
        method: 'get',
        path: `${V1}/artifacts`,
        kind: 'collection',
        check: async () => {
          const a = await artifactOf(ORG_A);
          const b = await artifactOf(ORG_B);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/artifacts?limit=200`, h).expect(200)).body.items.map(
              (x: any) => x.id,
            );
          const ofB = await ids(asB);
          expect(ofB).to.include(b.id).and.not.include(a.id);
          const ofA = await ids(asA);
          expect(ofA).to.include(a.id).and.not.include(b.id);
          // Paging from A's artifact as a cursor reveals nothing to B.
          expect(
            (await call('get', `${V1}/artifacts?after=${a.id}`, asB).expect(200)).body.items,
          ).to.deep.equal([]);
        },
      },
      {
        method: 'get',
        path: `${V1}/artifacts/:artifactId`,
        kind: 'by-id',
        check: async () => {
          const a = await artifactOf(ORG_A);
          await expectHiddenFromB('get', (x) => `${V1}/artifacts/${x}`, a.id);
          expect((await call('get', `${V1}/artifacts/${a.id}`, asA).expect(200)).body.id).to.equal(
            a.id,
          );
        },
      },
      {
        method: 'get',
        path: `${V1}/artifacts/:artifactId/download`,
        kind: 'by-id',
        check: async () => {
          const a = await artifactOf(ORG_A);
          await expectHiddenFromB('get', (x) => `${V1}/artifacts/${x}/download`, a.id);
          const url: string = (
            await call('get', `${V1}/artifacts/${a.id}/download`, asA).expect(200)
          ).body.url;
          expect(url).to.include(`/orgs/${ORG_A}/artifacts/${a.id}?`);
          expect(url).to.not.match(/xk_/);
        },
      },
      {
        method: 'get',
        path: `${V1}/artifacts/:artifactId/har`,
        kind: 'by-id',
        check: async () => {
          const a = await artifactOf(ORG_A);
          await db.artifact.update({
            where: { id: a.id },
            data: { kind: 'network_capture', contentType: 'application/json' },
          });
          await expectHiddenFromB('get', (x) => `${V1}/artifacts/${x}/har`, a.id);
          // A is let through to the store, which nobody listens on in the matrix: 502, not 404.
          const res = await call('get', `${V1}/artifacts/${a.id}/har`, asA);
          expect(res.status, JSON.stringify(res.body)).to.equal(502);
          expect(res.body.error).to.equal('artifact_store_unreachable');
        },
      },
      {
        method: 'get',
        path: `${V1}/artifacts/:artifactId/log`,
        kind: 'by-id',
        check: async () => {
          const a = await artifactOf(ORG_A);
          await db.artifact.update({
            where: { id: a.id },
            data: { kind: 'device_log', contentType: 'text/plain' },
          });
          await expectHiddenFromB('get', (x) => `${V1}/artifacts/${x}/log`, a.id);
          // A is let through to the store, which nobody listens on in the matrix: 502, not 404.
          const res = await call('get', `${V1}/artifacts/${a.id}/log`, asA);
          expect(res.status, JSON.stringify(res.body)).to.equal(502);
          expect(res.body.error).to.equal('artifact_store_unreachable');
        },
      },

      // ── app library (XEN-111) ───
      {
        method: 'get',
        path: `${V1}/apps`,
        kind: 'collection',
        check: async () => {
          const a = await appOf(ORG_A);
          const b = await appOf(ORG_B);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/apps?limit=200`, h).expect(200)).body.items.map(
              (x: any) => x.id,
            );
          expect(await ids(asB))
            .to.include(b.id)
            .and.not.include(a.id);
          expect(await ids(asA))
            .to.include(a.id)
            .and.not.include(b.id);
          expect(
            (await call('get', `${V1}/apps?after=${a.id}`, asB).expect(200)).body.items,
          ).to.deep.equal([]);
        },
      },
      {
        method: 'get',
        path: `${V1}/apps/:appId`,
        kind: 'by-id',
        check: async () => {
          const a = await appOf(ORG_A);
          await expectHiddenFromB('get', (x) => `${V1}/apps/${x}`, a.id);
          expect((await call('get', `${V1}/apps/${a.id}`, asA).expect(200)).body.id).to.equal(a.id);
        },
      },
      {
        method: 'get',
        path: `${V1}/apps/:appId/download`,
        kind: 'by-id',
        check: async () => {
          const a = await appOf(ORG_A);
          await expectHiddenFromB('get', (x) => `${V1}/apps/${x}/download`, a.id);
          const url: string = (await call('get', `${V1}/apps/${a.id}/download`, asA).expect(200))
            .body.url;
          expect(url).to.include(`/orgs/${ORG_A}/artifacts/${a.artifactId}?`);
        },
      },
      {
        method: 'delete',
        path: `${V1}/apps/:appId`,
        kind: 'by-id',
        check: async () => {
          const a = await appOf(ORG_A);
          await expectHiddenFromB('delete', (x) => `${V1}/apps/${x}`, a.id);
          await call('delete', `${V1}/apps/${a.id}`, asA).expect(204);
        },
      },
      {
        method: 'post',
        path: `${V1}/apps/uploads`,
        kind: 'create',
        check: async () => {
          // B names the bytes of A's app: it gets an upload of its own, never A's app.
          const a = await appOf(ORG_A);
          const res = await call('post', `${V1}/apps/uploads`, asB, {
            fileName: 'shop.apk',
            sizeBytes: 4,
            sha256: a.sha256,
          }).expect(201);
          const row = await db.artifact.findUnique({ where: { id: res.body.uploadId } });
          expect(row.organizationId).to.equal(ORG_B);
          expect(res.body.upload.url).to.include(`/orgs/${ORG_B}/artifacts/`);
          const mine = await call('post', `${V1}/apps/uploads`, asA, {
            fileName: 'shop.apk',
            sizeBytes: 4,
            sha256: a.sha256,
          }).expect(200);
          expect(mine.body.app.id).to.equal(a.id);
        },
      },
      {
        method: 'post',
        path: `${V1}/apps/uploads/:uploadId/complete`,
        kind: 'by-id',
        check: async () => {
          // An upload of A that was already completed: A gets its app back without the store.
          const a = await appOf(ORG_A);
          await expectHiddenFromB('post', (x) => `${V1}/apps/uploads/${x}/complete`, a.artifactId);
          const done = await call('post', `${V1}/apps/uploads/${a.artifactId}/complete`, asA);
          expect(done.status).to.equal(200);
          expect(done.body.app.id).to.equal(a.id);
        },
      },
      ...(['install', 'uninstall', 'launch', 'terminate'] as const).map(
        (action): Row => ({
          method: 'post',
          path: `${V1}/apps/:appId/${action}`,
          kind: 'by-id',
          check: async () => {
            const a = await appOf(ORG_A);
            const sessionId = await sessionOfA();
            try {
              await expectHiddenFromB('post', (x) => `${V1}/apps/${x}/${action}`, a.id, {
                sessionId,
              });
              // B's own app on A's session: the session is unknown to B.
              const b = await appOf(ORG_B);
              const onSession = await call('post', `${V1}/apps/${b.id}/${action}`, asB, {
                sessionId,
              });
              expect(onSession.status).to.equal(404);
              expect(onSession.body.error).to.equal('unknown_session');
              // A passes every check; the matrix Node lists no app commands, so it stops there.
              const res = await call('post', `${V1}/apps/${a.id}/${action}`, asA, { sessionId });
              expect(res.status, JSON.stringify(res.body)).to.equal(501);
              expect(res.body.error).to.equal('not_supported_by_node');
              expect(nodeB.commands.some((c) => c.command_type.startsWith('app.'))).to.equal(false);
            } finally {
              await endSession(sessionId);
            }
          },
        }),
      ),
      {
        method: 'post',
        path: `${V1}/stream-tokens`,
        kind: 'by-id',
        check: async () => {
          // The device is named by udid in the body: A's udid is unknown to B, like a made-up one.
          const mint = (h: Headers, udid: string) =>
            call('post', `${V1}/stream-tokens`, h, { target: 'screen', udid });
          const onA = await mint(asB, 'pixel-a');
          const onNothing = await mint(asB, `missing-${randomUUID()}`);
          expect(onA.status).to.equal(404);
          expect(onA.body).to.deep.equal(onNothing.body);
          // The shared udid is B's own device; the token names B's device by id.
          const claimsOf = (token: string) =>
            JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
          const shared = (await mint(asB, 'shared').expect(201)).body.token;
          const deviceB = await db.device.findFirst({
            where: { udid: 'shared', organizationId: ORG_B },
          });
          expect(claimsOf(shared)).to.include({ org: ORG_B, dev: deviceB.id });
          // A's token opens A's device; on B's udid it is no credential.
          const tokenA = (await mint(asA, 'pixel-a').expect(201)).body.token;
          const open = (udid: string, token: string) =>
            new Promise<string>((resolve) => {
              const ws = new WebSocket(
                `ws://127.0.0.1:${port}${V1}/devices/${udid}/screen?token=${token}`,
              );
              ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
              ws.on('open', () => {
                ws.close();
                resolve('open');
              });
              ws.on('error', () => resolve('error'));
            });
          expect(await open('pixel-a', tokenA)).to.equal('open');
          expect(await open('pixel-b', tokenA)).to.equal('401');
        },
      },

      // ── identity: me and organisation switch ───
      {
        method: 'get',
        path: `${V1}/me`,
        kind: 'self',
        check: async () => {
          expect((await call('get', `${V1}/me`, asB).expect(200)).body.organization.id).to.equal(
            ORG_B,
          );
          expect((await call('get', `${V1}/me`, asA).expect(200)).body.organization.id).to.equal(
            ORG_A,
          );
        },
      },
      {
        method: 'post',
        path: `${V1}/session/organization`,
        kind: 'by-id',
        check: async () => {
          // Cookie sign-ins only. A member of B alone cannot switch into A: 404 like a made-up id.
          const ofB = await member(ORG_B);
          const b = await signIn(ofB.email);
          const intoA = await call('post', `${V1}/session/organization`, b.headers, {
            orgId: ORG_A,
          });
          const intoNothing = await call('post', `${V1}/session/organization`, b.headers, {
            orgId: `org_${randomUUID()}`,
          });
          expect(intoA.status).to.equal(404);
          expect(intoA.body).to.deep.equal(intoNothing.body);
          expect(
            (await call('get', `${V1}/me`, b.headers).expect(200)).body.organization.id,
          ).to.equal(ORG_B);
          // A member of both can.
          const both = await member(ORG_B);
          await users.addMembership(both.id, ORG_A, 'viewer');
          const s = await signIn(both.email);
          const switched = await call('post', `${V1}/session/organization`, s.headers, {
            orgId: ORG_A,
          }).expect(200);
          expect(switched.body.organization.id).to.equal(ORG_A);
          expect(switched.body.role).to.equal('viewer');
        },
      },

      // ── API keys ───
      {
        method: 'get',
        path: `${V1}/api-keys`,
        kind: 'collection',
        check: async () => {
          const ofA = await keyOf(ORG_A, 'engineer');
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/api-keys`, h).expect(200)).body.keys.map((k: any) => k.id);
          expect(await ids(asB)).to.not.include(ofA.record.id);
          expect(await ids(asA)).to.include(ofA.record.id);
        },
      },
      {
        method: 'post',
        path: `${V1}/api-keys`,
        kind: 'create',
        check: async () => {
          // A key for A's service account: that account does not exist for B.
          const saA = await serviceAccount(ORG_A);
          const forA = await call('post', `${V1}/api-keys`, asB, {
            name: 'x',
            scopes: 'all',
            serviceAccountId: saA.id,
          });
          const forNothing = await call('post', `${V1}/api-keys`, asB, {
            name: 'x',
            scopes: 'all',
            serviceAccountId: randomUUID(),
          });
          expect(forA.status).to.equal(404);
          expect(forA.body).to.deep.equal(forNothing.body);
          expect(await db.apiKey.count({ where: { ownerId: saA.id } })).to.equal(0);
          // B's own key lands in B, A's in A.
          const own = await call('post', `${V1}/api-keys`, asB, { name: 'own', scopes: 'all' });
          expect(own.status).to.equal(201);
          expect(
            (await db.apiKey.findUnique({ where: { id: own.body.record.id } })).organizationId,
          ).to.equal(ORG_B);
          const forOwnA = await call('post', `${V1}/api-keys`, asA, {
            name: 'x',
            scopes: 'all',
            serviceAccountId: saA.id,
          }).expect(201);
          expect(
            (await db.apiKey.findUnique({ where: { id: forOwnA.body.record.id } })).organizationId,
          ).to.equal(ORG_A);
        },
      },
      {
        method: 'delete',
        path: `${V1}/api-keys/:id`,
        kind: 'by-id',
        check: async () => {
          const ofA = await keyOf(ORG_A, 'engineer');
          await expectHiddenFromB('delete', (x) => `${V1}/api-keys/${x}`, ofA.record.id);
          // Still works: B's attempt did not revoke it.
          await call('get', `${V1}/me`, { 'X-Xenon-API-Key': ofA.key }).expect(200);
          await call('delete', `${V1}/api-keys/${ofA.record.id}`, asA).expect(204);
          await call('get', `${V1}/me`, { 'X-Xenon-API-Key': ofA.key }).expect(401);
        },
      },

      // ── Node enrollment tokens (ADR-0016) ───
      {
        method: 'get',
        path: `${V1}/node-enrollment-tokens`,
        kind: 'collection',
        check: async () => {
          const ofA = await enrollmentTokenOf(asA);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/node-enrollment-tokens`, h).expect(200)).body.tokens.map(
              (t: any) => t.id,
            );
          expect(await ids(asB)).to.not.include(ofA.id);
          expect(await ids(asA)).to.include(ofA.id);
        },
      },
      {
        method: 'post',
        path: `${V1}/node-enrollment-tokens`,
        kind: 'create',
        check: async () => {
          // B's token enrolls into B, whatever the Node is called.
          const ofB = await enrollmentTokenOf(asB);
          const row = await db.nodeEnrollmentToken.findUnique({ where: { id: ofB.id } });
          expect(row.organizationId).to.equal(ORG_B);
          const node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
          try {
            const welcome = await node.connect({
              name: `mac-b-${++n}`,
              enrollmentToken: ofB.token,
            });
            const enrolled = await db.node.findUnique({ where: { id: welcome.node_id } });
            expect(enrolled.organizationId).to.equal(ORG_B);
          } finally {
            await node.crash();
          }
          // ...and can never take over a Node of A's.
          const taker = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
          const second = await enrollmentTokenOf(asB);
          const refused = await taker
            .connect({ name: 'mac-a', enrollmentToken: second.token })
            .then(
              () => null,
              (e) => e,
            );
          await taker.crash();
          expect(refused?.payload?.code).to.equal('unauthorized');
          expect((await db.node.findUnique({ where: { name: 'mac-a' } })).organizationId).to.equal(
            ORG_A,
          );
        },
      },
      {
        method: 'delete',
        path: `${V1}/node-enrollment-tokens/:tokenId`,
        kind: 'by-id',
        check: async () => {
          const ofA = await enrollmentTokenOf(asA);
          await expectHiddenFromB('delete', (x) => `${V1}/node-enrollment-tokens/${x}`, ofA.id);
          const row = await db.nodeEnrollmentToken.findUnique({ where: { id: ofA.id } });
          expect(row.revokedAt).to.equal(null);
          await call('delete', `${V1}/node-enrollment-tokens/${ofA.id}`, asA).expect(204);
        },
      },
      {
        method: 'post',
        path: `${V1}/nodes/:nodeId/drain`,
        kind: 'by-id',
        check: async () => {
          await expectHiddenFromB('post', (x) => `${V1}/nodes/${x}/drain`, nodeA.nodeId!);
          const row = await db.node.findUnique({ where: { id: nodeA.nodeId } });
          expect([row.drainedAt, row.revokedAt]).to.deep.equal([null, null]);
        },
      },
      {
        method: 'delete',
        path: `${V1}/nodes/:nodeId/drain`,
        kind: 'by-id',
        check: async () => {
          await expectHiddenFromB('delete', (x) => `${V1}/nodes/${x}/drain`, nodeA.nodeId!);
          const row = await db.node.findUnique({ where: { id: nodeA.nodeId } });
          expect([row.drainedAt, row.revokedAt]).to.deep.equal([null, null]);
        },
      },
      {
        method: 'post',
        path: `${V1}/nodes/:nodeId/revoke`,
        kind: 'by-id',
        check: async () => {
          await expectHiddenFromB('post', (x) => `${V1}/nodes/${x}/revoke`, nodeA.nodeId!);
          const row = await db.node.findUnique({ where: { id: nodeA.nodeId } });
          expect([row.drainedAt, row.revokedAt]).to.deep.equal([null, null]);
        },
      },
      {
        method: 'post',
        path: `${V1}/nodes/:nodeId/restore`,
        kind: 'by-id',
        check: async () => {
          await expectHiddenFromB('post', (x) => `${V1}/nodes/${x}/restore`, nodeA.nodeId!);
          const row = await db.node.findUnique({ where: { id: nodeA.nodeId } });
          expect([row.drainedAt, row.revokedAt]).to.deep.equal([null, null]);
        },
      },
      // ── members ───
      {
        method: 'get',
        path: `${V1}/members`,
        kind: 'collection',
        check: async () => {
          const ofA = await member(ORG_A);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/members`, h).expect(200)).body.members.map((m: any) => m.id);
          expect(await ids(asB)).to.not.include(ofA.id);
          expect(await ids(asA)).to.include(ofA.id);
        },
      },
      {
        method: 'post',
        path: `${V1}/members/invite`,
        kind: 'create',
        check: async () => {
          // An organisation id in the body is ignored: the invite is to the caller's organisation.
          const email = `invitee${++n}@example.com`;
          await call('post', `${V1}/members/invite`, asB, {
            email,
            role: 'engineer',
            orgId: ORG_A,
            organizationId: ORG_A,
          }).expect(200);
          const user = await db.user.findUnique({ where: { email } });
          const tokens = await db.userToken.findMany({ where: { userId: user.id } });
          expect(tokens.map((t: any) => t.organizationId)).to.deep.equal([ORG_B]);
          // Inviting a member of A from B is not a conflict there: B cannot see A's members.
          const ofA = await member(ORG_A);
          await call('post', `${V1}/members/invite`, asB, {
            email: ofA.email,
            role: 'viewer',
          }).expect(200);
          await call('post', `${V1}/members/invite`, asA, {
            email: ofA.email,
            role: 'viewer',
          }).expect(409);
        },
      },
      {
        method: 'patch',
        path: `${V1}/members/:userId`,
        kind: 'by-id',
        check: async () => {
          const ofA = await member(ORG_A);
          await expectHiddenFromB('patch', (x) => `${V1}/members/${x}`, ofA.id, {
            role: 'viewer',
          });
          const row = { userId_organizationId: { userId: ofA.id, organizationId: ORG_A } };
          expect((await db.membership.findUnique({ where: row })).role).to.equal('engineer');
          const res = await call('patch', `${V1}/members/${ofA.id}`, asA, {
            role: 'viewer',
          }).expect(200);
          expect(res.body.member.role).to.equal('viewer');
        },
      },
      {
        method: 'delete',
        path: `${V1}/members/:userId`,
        kind: 'by-id',
        check: async () => {
          const ofA = await member(ORG_A);
          await expectHiddenFromB('delete', (x) => `${V1}/members/${x}`, ofA.id);
          const row = { userId_organizationId: { userId: ofA.id, organizationId: ORG_A } };
          expect(await db.membership.findUnique({ where: row })).to.not.equal(null);
          await call('delete', `${V1}/members/${ofA.id}`, asA).expect(204);
          expect(await db.membership.findUnique({ where: row })).to.equal(null);
        },
      },
      {
        method: 'post',
        path: `${V1}/members/:userId/reset-link`,
        kind: 'by-id',
        check: async () => {
          const ofA = await member(ORG_A);
          await expectHiddenFromB('post', (x) => `${V1}/members/${x}/reset-link`, ofA.id, {});
          expect(await db.userToken.count({ where: { userId: ofA.id } })).to.equal(0);
          const res = await call('post', `${V1}/members/${ofA.id}/reset-link`, asA, {}).expect(200);
          expect(res.body.url).to.be.a('string');
        },
      },
      {
        method: 'put',
        path: `${V1}/users/:userId/break-glass`,
        kind: 'by-id',
        check: async () => {
          const ofA = await member(ORG_A);
          await expectHiddenFromB('put', (x) => `${V1}/users/${x}/break-glass`, ofA.id, {
            value: true,
          });
          const row = { userId_organizationId: { userId: ofA.id, organizationId: ORG_A } };
          expect((await db.membership.findUnique({ where: row })).breakGlass).to.equal(false);
          const res = await call('put', `${V1}/users/${ofA.id}/break-glass`, asA, {
            value: true,
          }).expect(200);
          expect(res.body.member.breakGlass).to.equal(true);
        },
      },

      // ── two-step sign-in (ADR-0052) ───
      {
        method: 'delete',
        path: `${V1}/members/:userId/mfa`,
        kind: 'by-id',
        check: async () => {
          const ofA = await member(ORG_A);
          await db.userMfa.create({
            data: { userId: ofA.id, secretEnc: 'v1.x.y.z', confirmedAt: new Date() },
          });
          await expectHiddenFromB('delete', (x) => `${V1}/members/${x}/mfa`, ofA.id);
          expect(await db.userMfa.count({ where: { userId: ofA.id } })).to.equal(1);
          const res = await call('delete', `${V1}/members/${ofA.id}/mfa`, asA).expect(200);
          expect(res.body.removed).to.equal(true);
        },
      },
      {
        method: 'get',
        path: `${V1}/security/settings`,
        kind: 'collection',
        check: async () => {
          await call('put', `${V1}/security/settings`, asA, { mfaRequired: true }).expect(200);
          try {
            expect(
              (await call('get', `${V1}/security/settings`, asB).expect(200)).body.mfaRequired,
            ).to.equal(false);
            expect(
              (await call('get', `${V1}/security/settings`, asA).expect(200)).body.mfaRequired,
            ).to.equal(true);
          } finally {
            await call('put', `${V1}/security/settings`, asA, { mfaRequired: false }).expect(200);
          }
        },
      },
      {
        method: 'put',
        path: `${V1}/security/settings`,
        kind: 'create',
        check: async () => {
          await call('put', `${V1}/security/settings`, asB, { mfaRequired: true }).expect(200);
          try {
            expect(
              await db.orgSecuritySettings.findUnique({ where: { organizationId: ORG_A } }),
            ).to.satisfy((r: any) => !r || r.mfaRequired === false);
            expect(
              (await db.orgSecuritySettings.findUnique({ where: { organizationId: ORG_B } }))
                .mfaRequired,
            ).to.equal(true);
          } finally {
            await call('put', `${V1}/security/settings`, asB, { mfaRequired: false }).expect(200);
          }
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/mfa`,
        kind: 'self',
        check: async () => {
          // A service account has none; a person sees only their own.
          await call('get', `${V1}/auth/mfa`, asB).expect(403);
          const b = await enrolled(ORG_B);
          const fresh = await signIn((await member(ORG_B)).email);
          expect(
            (await call('get', `${V1}/auth/mfa`, b.headers).expect(200)).body.enabled,
          ).to.equal(true);
          expect(
            (await call('get', `${V1}/auth/mfa`, fresh.headers).expect(200)).body.enabled,
          ).to.equal(false);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/mfa/enroll`,
        kind: 'self',
        check: async () => {
          await call('post', `${V1}/auth/mfa/enroll`, asB, {}).expect(403);
          const ofB = await member(ORG_B);
          const b = await signIn(ofB.email);
          await call('post', `${V1}/auth/mfa/enroll`, b.headers, { password: PASSWORD }).expect(
            200,
          );
          const row = await db.userMfa.findUnique({ where: { userId: ofB.id } });
          expect(row.confirmedAt).to.equal(null);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/mfa/confirm`,
        kind: 'self',
        check: async () => {
          await call('post', `${V1}/auth/mfa/confirm`, asB, { code: '000000' }).expect(403);
          const b = await enrolled(ORG_B);
          expect(b.codes).to.have.length(10);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/mfa/recovery-codes`,
        kind: 'self',
        check: async () => {
          await call('post', `${V1}/auth/mfa/recovery-codes`, asB, { code: '000000' }).expect(403);
          const b = await enrolled(ORG_B);
          const res = await call('post', `${V1}/auth/mfa/recovery-codes`, b.headers, {
            code: await b.fresh(),
          }).expect(200);
          expect(res.body.recoveryCodes).to.have.length(10);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/mfa/disable`,
        kind: 'self',
        check: async () => {
          await call('post', `${V1}/auth/mfa/disable`, asB, {
            password: PASSWORD,
            code: '000000',
          }).expect(403);
          const b = await enrolled(ORG_B);
          await call('post', `${V1}/auth/mfa/disable`, b.headers, {
            password: PASSWORD,
            recoveryCode: b.codes[0],
          }).expect(204);
          expect(await db.userMfa.count({ where: { userId: b.user.id } })).to.equal(0);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/login/mfa`,
        kind: 'not-tenant-scoped',
        why: 'public second step of a sign-in; the challenge names the user, and the session lands in their own organisation',
        check: async () => {
          await call(
            'post',
            `${V1}/auth/login/mfa`,
            {},
            { challenge: 'forged', code: '123456' },
          ).expect(401);
          const b = await enrolled(ORG_B);
          const first = await call(
            'post',
            `${V1}/auth/login`,
            {},
            { email: b.user.email, password: PASSWORD },
          ).expect(200);
          const res = await call(
            'post',
            `${V1}/auth/login/mfa`,
            {},
            { challenge: first.body.mfa.challenge, code: await b.fresh() },
          ).expect(200);
          expect(res.body.organizations.map((o: any) => o.id)).to.deep.equal([ORG_B]);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/login/mfa/enroll`,
        kind: 'not-tenant-scoped',
        why: 'public; answers only the secret of the challenge it is given, for the user that challenge names',
        check: async () => {
          await call('post', `${V1}/auth/login/mfa/enroll`, {}, { challenge: 'forged' }).expect(
            401,
          );
        },
      },

      // ── service accounts ───
      {
        method: 'get',
        path: `${V1}/service-accounts`,
        kind: 'collection',
        check: async () => {
          const ofA = await serviceAccount(ORG_A);
          const ids = async (h: Headers) =>
            (await call('get', `${V1}/service-accounts`, h).expect(200)).body.serviceAccounts.map(
              (s: any) => s.id,
            );
          expect(await ids(asB)).to.not.include(ofA.id);
          expect(await ids(asA)).to.include(ofA.id);
        },
      },
      {
        method: 'post',
        path: `${V1}/service-accounts`,
        kind: 'create',
        check: async () => {
          const res = await call('post', `${V1}/service-accounts`, asB, {
            name: 'ci',
            role: 'engineer',
            orgId: ORG_A,
            organizationId: ORG_A,
          }).expect(201);
          const row = await db.serviceAccount.findUnique({
            where: { id: res.body.serviceAccount.id },
          });
          expect(row.organizationId).to.equal(ORG_B);
        },
      },
      {
        method: 'patch',
        path: `${V1}/service-accounts/:id`,
        kind: 'by-id',
        check: async () => {
          const ofA = await serviceAccount(ORG_A);
          await expectHiddenFromB('patch', (x) => `${V1}/service-accounts/${x}`, ofA.id, {
            disabled: true,
          });
          expect(
            (await db.serviceAccount.findUnique({ where: { id: ofA.id } })).disabledAt,
          ).to.equal(null);
          await call('patch', `${V1}/service-accounts/${ofA.id}`, asA, { disabled: true }).expect(
            200,
          );
          expect(
            (await db.serviceAccount.findUnique({ where: { id: ofA.id } })).disabledAt,
          ).to.not.equal(null);
        },
      },

      // ── organisations (platform admins only) ───
      {
        method: 'get',
        path: `${V1}/organizations`,
        kind: 'not-tenant-scoped',
        why: 'lists every organisation; platform admins only, so an org admin of either org gets 403',
        check: async () => {
          await call('get', `${V1}/organizations`, asB).expect(403);
          await call('get', `${V1}/organizations`, asA).expect(403);
        },
      },
      {
        method: 'post',
        path: `${V1}/organizations`,
        kind: 'not-tenant-scoped',
        why: 'creates an organisation; platform admins only',
        check: async () => {
          await call('post', `${V1}/organizations`, asB, { name: 'Sneaky' }).expect(403);
          expect(await db.organization.count({ where: { name: 'Sneaky' } })).to.equal(0);
        },
      },

      // ── sign-in and one-time links ───
      {
        method: 'post',
        path: `${V1}/auth/login`,
        kind: 'not-tenant-scoped',
        why: 'signs a user in; the session lands in an organisation the user is a member of',
        check: async () => {
          const ofB = await member(ORG_B);
          const b = await signIn(ofB.email);
          expect(
            (await call('get', `${V1}/me`, b.headers).expect(200)).body.organization.id,
          ).to.equal(ORG_B);
          const sessions = await db.userSession.findMany({ where: { userId: ofB.id } });
          expect(sessions.map((s: any) => s.organizationId)).to.deep.equal([ORG_B]);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/logout`,
        kind: 'self',
        check: async () => {
          const a = await signIn((await member(ORG_A)).email);
          const b = await signIn((await member(ORG_B)).email);
          await call('post', `${V1}/auth/logout`, b.headers, {}).expect(204);
          await call('get', `${V1}/me`, b.headers).expect(401);
          await call('get', `${V1}/me`, a.headers).expect(200);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/password`,
        kind: 'self',
        check: async () => {
          // Only the caller's own password, and only a user has one.
          await call('post', `${V1}/auth/password`, asB, { current: 'x', next: 'y' }).expect(403);
          const ofB = await member(ORG_B);
          const b = await signIn(ofB.email);
          await call('post', `${V1}/auth/password`, b.headers, {
            current: PASSWORD,
            next: 'a brand new long password',
          }).expect(204);
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/sso/options`,
        kind: 'not-tenant-scoped',
        why: 'public; names an organisation by slug and answers only whether it offers SSO, the same for an unknown slug',
        check: async () => {
          const res = await call('get', `${V1}/auth/sso/options?org=org-a`, {}).expect(200);
          const unknown = await call('get', `${V1}/auth/sso/options?org=nope-${n}`, {}).expect(200);
          expect(res.body).to.deep.equal(unknown.body);
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/sso/start`,
        kind: 'not-tenant-scoped',
        why: 'public; an unknown slug and an organisation without SSO get the same refusal',
        check: async () => {
          const a = await call('get', `${V1}/auth/sso/start?org=org-a`, {}).expect(302);
          const b = await call('get', `${V1}/auth/sso/start?org=nope-${n}`, {}).expect(302);
          expect(a.headers.location).to.equal(b.headers.location);
          expect(a.headers.location).to.contain('/xenon/#/sso-denied?reason=unavailable');
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/sso/callback`,
        kind: 'not-tenant-scoped',
        why: 'public; the organisation comes from the server-side state row of the starting browser, never the request',
        check: async () => {
          const res = await call('get', `${V1}/auth/sso/callback?state=forged&code=x`, {}).expect(
            302,
          );
          expect(res.headers.location).to.equal('/xenon/#/sso-denied?reason=bad_state');
          expect(String(res.headers['set-cookie'] ?? '')).to.not.contain('xenon_session');
        },
      },
      {
        method: 'post',
        path: `${V1}/oauth/register`,
        kind: 'not-tenant-scoped',
        why: 'public; an agent client is global, like a user (ADR-0045): a name and redirect URIs, no organisation’s data',
        check: async () => {
          const res = await call('post', `${V1}/oauth/register`, asB, {
            client_name: 'matrix',
            redirect_uris: [AGENT_REDIRECT],
          }).expect(201);
          expect(Object.keys(res.body)).to.not.include('organizationId');
          expect(res.body).to.not.have.property('client_secret');
        },
      },
      {
        method: 'get',
        path: `${V1}/oauth/authorize`,
        kind: 'not-tenant-scoped',
        why: 'public; reads no credential, so it knows no organisation: the consent request belongs to nobody until a signed-in person opens it',
        check: async () => {
          const { id } = await consentRequest(await agentClient());
          const row = await db.oAuthAuthorization.findUnique({ where: { id } });
          expect(row.organizationId).to.equal(null);
          expect(row.userId).to.equal(null);
        },
      },
      {
        method: 'post',
        path: `${V1}/oauth/token`,
        kind: 'not-tenant-scoped',
        why: 'public; a code or refresh token names its own grant, and an organisation’s credential sent beside it is never read',
        check: async () => {
          const clientId = await agentClient();
          const res = await request(server)
            .post(`${V1}/oauth/token`)
            .set(asB)
            .type('form')
            .send({
              grant_type: 'authorization_code',
              client_id: clientId,
              code: 'x',
              code_verifier: 'y',
            })
            .expect(400);
          expect(res.body.error).to.equal('invalid_grant');
        },
      },
      {
        method: 'post',
        path: `${V1}/oauth/revoke`,
        kind: 'not-tenant-scoped',
        why: 'public; a token revokes only its own client’s grant, and anything else answers the same',
        check: async () => {
          const { grantId } = await agentGrantOfA();
          const other = await agentClient();
          const grant = await db.oAuthGrant.findUnique({ where: { id: grantId } });
          // Another client naming A's grant by any value changes nothing.
          await request(server)
            .post(`${V1}/oauth/revoke`)
            .type('form')
            .send({ client_id: other, token: grant.refreshHash })
            .expect(200);
          expect((await db.oAuthGrant.findUnique({ where: { id: grantId } })).revokedAt).to.equal(
            null,
          );
        },
      },
      {
        method: 'get',
        path: `${V1}/oauth/consent/:authorizationId`,
        kind: 'by-id',
        check: async () => {
          const { id } = await consentRequest(await agentClient());
          const a = (await signIn((await member(ORG_A)).email)).headers;
          await call('get', `${V1}/oauth/consent/${id}`, a).expect(200);
          const b = (await signIn((await member(ORG_B)).email)).headers;
          const onA = await call('get', `${V1}/oauth/consent/${id}`, b).expect(404);
          const onNothing = await call('get', `${V1}/oauth/consent/missing-${id}`, b).expect(404);
          expect(onA.body).to.deep.equal(onNothing.body);
          await call('get', `${V1}/oauth/consent/${id}`, a).expect(200);
        },
      },
      {
        method: 'post',
        path: `${V1}/oauth/consent/:authorizationId`,
        kind: 'by-id',
        check: async () => {
          const { id } = await consentRequest(await agentClient());
          const a = (await signIn((await member(ORG_A)).email)).headers;
          await call('get', `${V1}/oauth/consent/${id}`, a).expect(200);
          const b = (await signIn((await member(ORG_B)).email)).headers;
          const onA = await call('post', `${V1}/oauth/consent/${id}`, b, { allow: true }).expect(
            404,
          );
          const onNothing = await call('post', `${V1}/oauth/consent/missing-${id}`, b, {
            allow: true,
          }).expect(404);
          expect(onA.body).to.deep.equal(onNothing.body);
          const answer = await call('post', `${V1}/oauth/consent/${id}`, a, { allow: true }).expect(
            200,
          );
          expect(new URL(answer.body.redirectTo).searchParams.get('code')).to.be.a('string');
        },
      },
      {
        method: 'get',
        path: `${V1}/oauth/grants`,
        kind: 'collection',
        check: async () => {
          const { grantId, owner } = await agentGrantOfA();
          const b = (await signIn((await member(ORG_B)).email)).headers;
          const ofB = await call('get', `${V1}/oauth/grants`, b).expect(200);
          expect(ofB.body.items.map((g: any) => g.id)).to.not.include(grantId);
          const ofA = await call('get', `${V1}/oauth/grants`, owner).expect(200);
          expect(ofA.body.items.map((g: any) => g.id)).to.include(grantId);
        },
      },
      {
        method: 'delete',
        path: `${V1}/oauth/grants/:grantId`,
        kind: 'by-id',
        check: async () => {
          const { grantId } = await agentGrantOfA();
          await expectHiddenFromB('delete', (id) => `${V1}/oauth/grants/${id}`, grantId);
          await call('delete', `${V1}/oauth/grants/${grantId}`, asA).expect(204);
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/sso/config`,
        kind: 'self',
        check: async () => {
          // Each organisation reads only its own row; with none saved the answer is 404.
          const cfg = {
            tenantId: randomUUID(),
            clientId: 'c',
            clientSecretEnc: 'x',
            roleMap: {},
          };
          await db.ssoConfig.create({ data: { organizationId: ORG_A, ...cfg } });
          try {
            await call('get', `${V1}/auth/sso/config`, asB).expect(404);
            const mine = await call('get', `${V1}/auth/sso/config`, asA).expect(200);
            expect(mine.body.tenantId).to.equal(cfg.tenantId);
            expect(JSON.stringify(mine.body)).to.not.contain('clientSecretEnc');
          } finally {
            await db.ssoConfig.deleteMany({ where: { organizationId: ORG_A } });
          }
        },
      },
      {
        method: 'put',
        path: `${V1}/auth/sso/config`,
        kind: 'self',
        check: async () => {
          // Answers about the caller's organisation only; this Hub has no public address, so
          // saving is refused before anything is written.
          const res = await call('put', `${V1}/auth/sso/config`, asB, {}).expect(409);
          expect(res.body.error).to.equal('not_https');
          expect(await db.ssoConfig.count({ where: { organizationId: ORG_B } })).to.equal(0);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/sso/config/enable`,
        kind: 'self',
        check: async () => {
          await db.ssoConfig.create({
            data: {
              organizationId: ORG_A,
              tenantId: randomUUID(),
              clientId: 'c',
              clientSecretEnc: 'x',
              roleMap: {},
              testedAt: new Date(),
            },
          });
          try {
            await call('post', `${V1}/auth/sso/config/enable`, asB, {}).expect(404);
            expect(
              await db.ssoConfig.count({ where: { organizationId: ORG_A, enabled: true } }),
            ).to.equal(0);
          } finally {
            await db.ssoConfig.deleteMany({ where: { organizationId: ORG_A } });
          }
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/sso/config/disable`,
        kind: 'self',
        check: async () => {
          await db.ssoConfig.create({
            data: {
              organizationId: ORG_A,
              tenantId: randomUUID(),
              clientId: 'c',
              clientSecretEnc: 'x',
              roleMap: {},
              enabled: true,
            },
          });
          try {
            await call('post', `${V1}/auth/sso/config/disable`, asB, {}).expect(404);
            expect(
              await db.ssoConfig.count({ where: { organizationId: ORG_A, enabled: true } }),
            ).to.equal(1);
          } finally {
            await db.ssoConfig.deleteMany({ where: { organizationId: ORG_A } });
          }
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/sso/config/test`,
        kind: 'self',
        check: async () => {
          // A key has no browser session to bind the test to, so it is refused whoever holds it.
          const res = await call('post', `${V1}/auth/sso/config/test`, asB, {}).expect(403);
          expect(res.body.error).to.equal('bad_state');
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/token`,
        kind: 'not-tenant-scoped',
        why: 'inspects a one-time link; the link itself is the credential, no caller is involved',
        check: async () => {
          const token = await invite(ORG_A, `peek${++n}@example.com`);
          const res = await call('post', `${V1}/auth/token`, {}, { token }).expect(200);
          expect(res.body.organization.id).to.equal(ORG_A);
          await call('post', `${V1}/auth/token`, {}, { token: `${token}x` }).expect(404);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/accept-invite`,
        kind: 'not-tenant-scoped',
        why: 'redeems a one-time link; membership goes to the inviting organisation only',
        check: async () => {
          const email = `join${++n}@example.com`;
          const token = await invite(ORG_B, email);
          const res = await call(
            'post',
            `${V1}/auth/accept-invite`,
            {},
            { token, password: PASSWORD },
          );
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          const user = await db.user.findUnique({ where: { email } });
          const orgs = (await db.membership.findMany({ where: { userId: user.id } })).map(
            (m: any) => m.organizationId,
          );
          expect(orgs).to.deep.equal([ORG_B]);
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/reset-password`,
        kind: 'not-tenant-scoped',
        why: 'redeems a one-time link for one user; no organisation resource is addressed',
        check: async () => {
          const ofA = await member(ORG_A);
          const link = await call('post', `${V1}/members/${ofA.id}/reset-link`, asA, {}).expect(
            200,
          );
          const token = tokenOf(link.body.url);
          await call(
            'post',
            `${V1}/auth/reset-password`,
            {},
            {
              token,
              password: 'another long password here',
            },
          ).expect(200);
          await call(
            'post',
            `${V1}/auth/reset-password`,
            {},
            {
              token,
              password: 'another long password here',
            },
          ).expect(404);
        },
      },
      {
        method: 'get',
        path: `${V1}/auth/options`,
        kind: 'not-tenant-scoped',
        why: 'says whether the sign-in page offers an emailed reset; the same for everyone',
        check: async () => {
          const res = await call('get', `${V1}/auth/options`, {}).expect(200);
          // This Hub has no SMTP: no self-service reset.
          expect(res.body).to.deep.equal({ passwordResetByEmail: false });
        },
      },
      {
        method: 'post',
        path: `${V1}/auth/forgot-password`,
        kind: 'not-tenant-scoped',
        why: 'asks for a reset link by email address; answers the same for any address',
        check: async () => {
          const res = await call(
            'post',
            `${V1}/auth/forgot-password`,
            {},
            { email: 'x@example.com' },
          );
          expect([res.status, res.body.error]).to.deep.equal([503, 'reset_by_email_unavailable']);
        },
      },
    ];

    /**
     * Plugin-compatible routes outside /xenon/api/v1 that are organisation-scoped (exempt from the
     * legacy restriction, see legacyGuard.ts). Not walked by the guard: they sit outside v1.
     */
    const LEGACY_SCOPED: Row[] = [
      {
        method: 'post',
        path: '/xenon/api/reservation/:udid/reserve',
        kind: 'by-id',
        check: async () => {
          await expectHiddenFromB('post', (x) => `/xenon/api/reservation/${x}/reserve`, 'pixel-a', {
            duration: '1h',
          });
          await call('post', '/xenon/api/reservation/pixel-a/reserve', asA, {
            duration: '1h',
          }).expect(200);
          // Reserved in A is still "not found" to B, for reserve and release alike.
          await expectHiddenFromB(
            'post',
            (x) => `/xenon/api/reservation/${x}/release`,
            'pixel-a',
            {},
          );
          const listed = async (h: Headers) =>
            (await call('get', '/xenon/api/reservation', h).expect(200)).body.reservations.map(
              (r: any) => r.udid,
            );
          expect(await listed(asB)).to.deep.equal([]);
          expect(await listed(asA)).to.deep.equal(['pixel-a']);
          await call('post', '/xenon/api/reservation/pixel-a/release', asA, {}).expect(200);
        },
      },
    ];

    // Second factors (ADR-0052) are sealed with it; the Hub reads it at start.
    let savedSecretsKey: string | undefined;
    before(async () => {
      savedSecretsKey = process.env.XENON_SECRETS_KEY;
      process.env.XENON_SECRETS_KEY ??= 'i'.repeat(40);
      testDb = createTestDb('isolation_matrix_test');
      db = testDb.db;
      users = new UserService(db);
      keys = new ApiKeyService(db);
      await db.organization.create({ data: { id: ORG_A, name: 'Org A', slug: 'org-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
      asA = { 'X-Xenon-API-Key': (await keyOf(ORG_A)).key };
      asB = { 'X-Xenon-API-Key': (await keyOf(ORG_B)).key };

      // Keep the Express app createHubServer builds, so the guard can walk the routes.
      const createServer = http.createServer;
      (http as any).createServer = (handler: any) => {
        app = handler;
        return createServer(handler);
      };
      try {
        server = await createHubServer({
          port: 0,
          dbProvider: 'postgresql',
          databaseUrl: process.env.DATABASE_URL!,
          nodeToken: 'enroll-me',
          apiKey: `bootstrap-${randomUUID()}`, // set, never used: both orgs use real keys
          allowedOrigins: [],
          devMode: false,
          // The v1 webhook delivery row posts to a receiver on this machine.
          webhookAllowPrivate: true,
          // Presigning is offline, so a store nobody listens on is enough for the download row.
          artifacts: {
            bucket: 'matrix',
            region: 'us-east-1',
            endpoint: 'http://127.0.0.1:9',
            accessKeyId: 'matrix',
            secretAccessKey: 'matrix-secret',
            forcePathStyle: true,
            sse: 'AES256',
            uploadTtlSeconds: 60,
            downloadTtlSeconds: 60,
            maxBytes: 1024,
            createBucket: false,
          },
        });
      } finally {
        (http as any).createServer = createServer;
      }
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;

      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      // Each organisation enrolls its own Node with a token of its own (ADR-0016).
      await nodeA.connect({ name: 'mac-a', enrollmentToken: (await enrollmentTokenOf(asA)).token });
      await nodeB.connect({ name: 'mac-b', enrollmentToken: (await enrollmentTokenOf(asB)).token });
      // The same udid on both Nodes: a udid is unique only per host.
      nodeA.inventory([{ udid: 'pixel-a' }, { udid: 'shared' }]);
      nodeB.inventory([{ udid: 'pixel-b' }, { udid: 'shared' }]);
      await until('devices in their organisations', async () => {
        const [a, b] = await Promise.all([
          db.device.count({ where: { organizationId: ORG_A } }),
          db.device.count({ where: { organizationId: ORG_B } }),
        ]);
        return a === 2 && b === 2;
      });
    });

    after(async () => {
      await nodeA?.crash();
      await nodeB?.crash();
      const settled = async () =>
        (await db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
        (await db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
      for (let i = 0; i < 50 && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
      if (savedSecretsKey === undefined) delete process.env.XENON_SECRETS_KEY;
      else process.env.XENON_SECRETS_KEY = savedSecretsKey;
    });

    afterEach(async () => {
      // Every row starts from free devices.
      await until('no session left running', async () => {
        const open = await db.deviceLease.count({ where: { state: 'ACTIVE', kind: 'OWNERSHIP' } });
        return open === 0;
      });
      await db.deviceBooking.updateMany({
        where: { state: { in: ['scheduled', 'delayed'] } },
        data: { state: 'cancelled' },
      });
      // A row that failed half-way may leave a reservation behind.
      await db.deviceLease.updateMany({
        where: { state: 'ACTIVE', kind: 'RESERVATION' },
        data: { state: 'RELEASED', releasedAt: new Date() },
      });
      await db.device.updateMany({
        where: { lifecycleState: { in: ['RESERVED', 'MAINTENANCE', 'QUARANTINED'] } },
        data: { lifecycleState: 'AVAILABLE' },
      });
    });

    describe('guard', () => {
      it('lists every route mounted under /xenon/api/v1, and no route that is gone', () => {
        const mounted: string[] = [];
        walkRoutes(app._router.stack, '', mounted);
        const v1 = [...new Set(mounted.filter((r) => r.split(' ')[1].startsWith(`${V1}/`)))].sort();
        expect(v1.length, 'the walk is not vacuous').to.be.greaterThan(20);
        const listed = ROUTES.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort();
        expect(new Set(listed).size, 'no route listed twice').to.equal(listed.length);
        expect(v1, 'v1 routes without an isolation row (left) vs. rows for no route').to.deep.equal(
          listed,
        );
      });

      it('lists the organisation-scoped legacy-prefixed routes it claims to cover', () => {
        const mounted: string[] = [];
        walkRoutes(app._router.stack, '', mounted);
        for (const row of LEGACY_SCOPED) {
          expect(mounted).to.include(`${row.method.toUpperCase()} ${row.path}`);
        }
      });

      it('gives every not-tenant-scoped row a reason', () => {
        for (const row of ROUTES.filter((r) => r.kind === 'not-tenant-scoped')) {
          expect(row.why, `${row.method} ${row.path}`).to.be.a('string').and.not.equal('');
        }
      });
    });

    describe('REST /xenon/api/v1', () => {
      for (const row of ROUTES) {
        it(`${row.method.toUpperCase()} ${row.path} (${row.kind})`, () => row.check());
      }
    });

    describe('REST, legacy-prefixed but organisation-scoped', () => {
      for (const row of LEGACY_SCOPED) {
        it(`${row.method.toUpperCase()} ${row.path} (${row.kind})`, () => row.check());
      }
    });

    describe('/wd/hub', () => {
      const keyOfHeaders = (h: Headers) => h['X-Xenon-API-Key'];
      const basic = (h: Headers) =>
        `Basic ${Buffer.from(`xenon:${keyOfHeaders(h)}`).toString('base64')}`;
      const wd = (method: Method, path: string, h: Headers, body?: object) => {
        const r = (request(server) as any)[method](`/wd/hub${path}`).set('Authorization', basic(h));
        return body === undefined ? r : r.send(body);
      };
      const android = (extra: object = {}) => ({
        capabilities: { alwaysMatch: { platformName: 'Android', ...extra }, firstMatch: [{}] },
      });

      it('POST /wd/hub/session: a new session never lands on the other organisation’s device', async () => {
        const before = nodeA.tunnelRequests.length;
        const created = await wd(
          'post',
          '/session',
          asB,
          android({ 'appium:udid': 'pixel-a', 'xenon:queueTimeoutMs': 300 }),
        );
        expect(created.status, JSON.stringify(created.body)).to.equal(500);
        expect(created.body.value.error).to.equal('session not created');
        expect(nodeA.tunnelRequests.length).to.equal(before);

        const own = await wd('post', '/session', asB, android()).expect(200);
        expect(own.body.value.capabilities['appium:udid']).to.be.oneOf(['pixel-b', 'shared']);
        const lease = await db.deviceLease.findFirst({
          where: { state: 'ACTIVE', kind: 'OWNERSHIP' },
          include: { device: true },
        });
        expect(lease.organizationId).to.equal(ORG_B);
        expect(lease.device.host).to.equal('mac-b');
        await wd('delete', `/session/${own.body.value.sessionId}`, asB).expect(200);
      });

      it('/wd/hub/session/:id/*: another organisation’s session is an invalid session id', async () => {
        const created = await wd('post', '/session', asA, android()).expect(200);
        const id = created.body.value.sessionId;
        const seen = nodeA.tunnelRequests.length;

        for (const [method, path] of [
          ['get', `/session/${id}/source`],
          ['post', `/session/${id}/element`],
          ['delete', `/session/${id}`],
        ] as const) {
          const body = method === 'post' ? { using: 'id', value: 'x' } : undefined;
          const res = await wd(method, path, asB, body);
          const unknown = await wd(method, path.replace(id, `missing-${randomUUID()}`), asB, body);
          expect(res.status, `${method} ${path} as B`).to.equal(404);
          expect(res.body.value.error).to.equal('invalid session id');
          expect(res.body.value.error).to.equal(unknown.body.value.error);
        }
        // Nothing of B's reached A's Appium, and A's session runs on.
        expect(nodeA.tunnelRequests.length).to.equal(seen);
        await wd('get', `/session/${id}/source`, asA).expect(200);
        await wd('delete', `/session/${id}`, asA).expect(200);
      });
    });

    describe('network tunnel client WebSocket /xenon/api/v1/network-tunnels/:id/connect', () => {
      const attach = (id: string, h: Headers) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${V1}/network-tunnels/${id}/connect`, {
            headers: h,
          });
          ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
          ws.on('open', () => {
            ws.close();
            resolve('open');
          });
          ws.on('error', () => resolve('error'));
        });

      it("another organisation's tunnel is 404, like one that does not exist", async () => {
        const id = await tunnelOfA();
        expect(await attach(id, asB)).to.equal('404');
        expect(await attach(`missing-${randomUUID()}`, asB)).to.equal('404');
        expect(await attach(id, asA)).to.equal('open');
      });
    });

    describe('stream WebSocket /xenon/api/v1/devices/:udid/screen', () => {
      const screen = (udid: string, h: Headers) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${V1}/devices/${udid}/screen`, {
            headers: h,
          });
          ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
          ws.on('open', () => {
            ws.close();
            resolve('open');
          });
          ws.on('error', () => resolve('error'));
        });

      it("refuses the upgrade for another organisation's device, like an unknown one", async () => {
        expect(await screen('pixel-a', asB)).to.equal('404');
        expect(await screen(`missing-${randomUUID()}`, asB)).to.equal('404');
        expect(await screen('pixel-a', asA)).to.equal('open');
        expect(await screen('pixel-b', asA)).to.equal('404');
        expect(await screen('pixel-b', asB)).to.equal('open');
      });

      it("names an organisation's open streams in its own Lab health and metrics only", async () => {
        const idA = (
          await db.device.findFirst({ where: { organizationId: ORG_A, udid: 'pixel-a' } })
        ).id;
        const ws = new WebSocket(`ws://127.0.0.1:${port}${V1}/devices/pixel-a/screen`, {
          headers: asA,
        });
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
        try {
          const open = async (h: Headers) =>
            (await call('get', `${V1}/lab/health`, h).expect(200)).body.streams.open.map(
              (o: any) => o.deviceId,
            );
          await until('A sees its stream', async () => (await open(asA)).includes(idA));
          expect(await open(asB)).to.not.include(idA);
          // A scrape is cached for a few seconds (METRICS_CACHE_MS), so one made before this
          // stream opened may still say 0: wait for a fresh one instead of reading once.
          let metricsA = '';
          await until(
            'A’s metrics count its stream',
            async () => {
              metricsA = (await call('get', `${V1}/metrics`, asA).expect(200)).text;
              return /^xenon_streams_open [1-9]/m.test(metricsA);
            },
            400,
          );
          expect(metricsA).to.not.include('pixel-a');
        } finally {
          ws.close();
        }
      });

      it('opens the caller’s own device when both organisations have the udid', async () => {
        const opened = (node: FakeNode) =>
          node.commands.filter(
            (c) => c.command_type === 'stream.open' && c.device_udid === 'shared',
          ).length;
        const [beforeA, beforeB] = [opened(nodeA), opened(nodeB)];
        expect(await screen('shared', asB)).to.equal('open');
        await until('Node B asked to stream', async () => opened(nodeB) > beforeB);
        expect(opened(nodeA), "A's Node was asked to stream for B").to.equal(beforeA);
      });
    });

    describe('v1 webhook delivery (ADR-0028)', () => {
      let receiver: http.Server;
      const heard: Record<string, any[]> = { a: [], b: [] };

      before(async () => {
        receiver = http.createServer((req, res) => {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            heard[(req.url ?? '').slice(1)]?.push(JSON.parse(body));
            res.end();
          });
        });
        await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
      });

      after(async () => {
        receiver?.closeAllConnections?.();
        if (receiver) await new Promise((resolve) => receiver.close(resolve));
      });

      it("sends an organisation's device events to its own webhooks only", async () => {
        const base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
        const make = (h: Headers, who: string) =>
          call('post', `${V1}/webhooks`, h, { url: `${base}/${who}`, events: ['device_offline'] })
            .expect(201)
            .then((r: any) => r.body.webhook.id);
        const ofA = await make(asA, 'a');
        const ofB = await make(asB, 'b');
        const phone = await db.device.findFirst({ where: { organizationId: ORG_A } });
        const was = phone.connectionState;
        await db.device.update({
          where: { id: phone.id },
          data: { connectionState: 'DISCONNECTED' },
        });
        await db.device.update({ where: { id: phone.id }, data: { connectionState: was } });
        await until('A webhook called', async () => heard.a.length > 0);
        await sleep(1500);
        expect(heard.b, "B's webhook heard A's event").to.deep.equal([]);
        expect(heard.a[0]).to.deep.include({ event: 'device_offline' });
        expect(heard.a[0].payload.udid).to.equal(phone.udid);
        await call('delete', `${V1}/webhooks/${ofA}`, asA).expect(204);
        await call('delete', `${V1}/webhooks/${ofB}`, asB).expect(204);
      });
    });

    describe('nothing written through v1 fell back to the default organisation', () => {
      it('has no tenant rows in org_default', async () => {
        const where = { organizationId: DEFAULT_ORG_ID };
        const counts = {
          sessionRequests: await db.sessionRequest.count({ where }),
          deviceLeases: await db.deviceLease.count({ where }),
          sessions: await db.session.count({ where }),
          builds: await db.build.count({ where }),
          serviceAccounts: await db.serviceAccount.count({ where }),
          apiKeys: await db.apiKey.count({ where }),
          memberships: await db.membership.count({ where }),
          userTokens: await db.userToken.count({ where }),
          userSessions: await db.userSession.count({ where }),
          devices: await db.device.count({ where }),
          artifacts: await db.artifact.count({ where }),
          libraryApps: await db.libraryApp.count({ where }),
        };
        expect(counts).to.deep.equal({
          sessionRequests: 0,
          deviceLeases: 0,
          sessions: 0,
          builds: 0,
          serviceAccounts: 0,
          apiKeys: 0,
          memberships: 0,
          userTokens: 0,
          userSessions: 0,
          devices: 0,
          artifacts: 0,
          libraryApps: 0,
        });
        expect(await db.sessionRequest.count(), 'the matrix did create v1 rows').to.be.greaterThan(
          0,
        );
      });
    });
  },
);
