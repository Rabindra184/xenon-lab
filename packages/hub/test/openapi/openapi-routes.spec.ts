/**
 * The OpenAPI document (`packages/cli/openapi/xenon-v1.yaml`) against the Hub itself: every
 * route the Hub mounts under /xenon/api/v1 (and the reservation routes) has an operation, every
 * operation has a route, and each operation says who may call it. A route added without a spec
 * entry, or a spec entry left behind by a removed route, fails here.
 *
 * No database is needed: the Hub is built with the Node path on so the whole v1 surface mounts,
 * and nothing is requested from it.
 */
import { readFileSync } from 'fs';
import type http from 'http';
import path from 'path';
import { expect } from 'chai';
import { parse } from 'yaml';
import { disconnectDb } from '@xenon-device-management/core';
import type { HubConfig } from '../../src/config';
import { ALL_PERMISSIONS } from '../../src/auth/principal';
import { bootHub, walkRoutes } from '../support/routeWalk';

const SPEC_FILE = path.join(__dirname, '../../../cli/openapi/xenon-v1.yaml');
/** What the document covers: v1, and the organisation-scoped reservation routes beside it. */
const PREFIXES = ['/xenon/api/v1', '/xenon/api/reservation'];
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** Reachable with no credential: the same four the route inventory allows. */
const OPEN = [
  'POST /xenon/api/v1/auth/login',
  'POST /xenon/api/v1/auth/login/mfa',
  'POST /xenon/api/v1/auth/login/mfa/enroll',
  'POST /xenon/api/v1/auth/token',
  'POST /xenon/api/v1/auth/accept-invite',
  'POST /xenon/api/v1/auth/reset-password',
  'GET /xenon/api/v1/auth/options',
  'POST /xenon/api/v1/auth/forgot-password',
  'GET /xenon/api/v1/auth/sso/options',
  'GET /xenon/api/v1/auth/sso/start',
  'GET /xenon/api/v1/auth/sso/callback',
  'POST /xenon/api/v1/oauth/register',
  'GET /xenon/api/v1/oauth/authorize',
  'POST /xenon/api/v1/oauth/token',
  'POST /xenon/api/v1/oauth/revoke',
];

const config: HubConfig = {
  port: 0,
  dbProvider: 'postgresql',
  databaseUrl: 'postgresql://unused',
  // With the Node path on, the device, session, pool, lab and webhook routers mount too.
  nodeToken: 'spec-test-token',
  apiKey: 'k',
  allowedOrigins: [],
  devMode: false,
};

interface Operation {
  key: string;
  method: string;
  path: string;
  op: any;
}

function operationsOf(spec: any): Operation[] {
  const out: Operation[] = [];
  for (const [p, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const method of Object.keys(item)) {
      if (!METHODS.includes(method)) throw new Error(`unexpected key ${method} under ${p}`);
      out.push({ key: `${method.toUpperCase()} ${p}`, method, path: p, op: item[method] });
    }
  }
  return out;
}

function refsIn(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => refsIn(n, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') out.push(v);
      else refsIn(v, out);
    }
  }
  return out;
}

describe('OpenAPI document and the routes the Hub serves', function () {
  this.timeout(60_000);

  const spec = parse(readFileSync(SPEC_FILE, 'utf8'));
  const operations = operationsOf(spec);
  let server: http.Server;
  let served: string[];
  let mounts: Set<string>;
  let savedUrl: string | undefined;

  before(async () => {
    // The v1 wiring builds a Prisma client, which wants the variable to exist. Always a
    // placeholder nothing listens on, even when a Postgres suite left a real one behind: this
    // Hub starts its sweeps and workers, and they must not run against anyone's database.
    await disconnectDb();
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
    const booted = await bootHub(config);
    server = booted.server;
    const walked = walkRoutes(booted.app, PREFIXES);
    mounts = walked.mounts;
    served = walked.routes.map((r) => `${r.method} ${r.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    // Nothing listens at that address, and a sweep may be mid-connection: the disconnect then
    // rejects with the connection error, which says nothing about the routes.
    await disconnectDb().catch(() => undefined);
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  it('walks a Hub with the whole v1 surface mounted, so the comparison is not vacuous', () => {
    for (const expected of [
      '/xenon/api/v1/auth',
      '/xenon/api/v1/audit',
      '/xenon/api/v1/artifacts',
      '/xenon/api/v1/apps',
      '/xenon/api/v1/devices',
      '/xenon/api/v1/nodes',
      '/xenon/api/v1/sessions',
      '/xenon/api/v1/session-groups',
      '/xenon/api/v1/builds',
      '/xenon/api/v1/pools',
      '/xenon/api/v1/groups',
      '/xenon/api/v1/sdk',
      '/xenon/api/v1/network-tunnels',
      '/xenon/api/v1/healing',
      '/xenon/api/v1/lab',
      '/xenon/api/v1/metrics',
      '/xenon/api/v1/webhooks',
      '/xenon/api/reservation',
    ]) {
      expect([...mounts], `${expected} did not mount`).to.include(expected);
    }
    expect(served.length).to.be.greaterThan(100);
    expect(served.filter((r) => r.startsWith('ALL '))).to.deep.equal([]);
  });

  it('describes every route the Hub serves', () => {
    const described = new Set(operations.map((o) => o.key));
    const missing = [...new Set(served)].filter((r) => !described.has(r)).sort();
    expect(missing, 'routes with no operation in packages/cli/openapi/xenon-v1.yaml').to.deep.equal(
      [],
    );
  });

  it('describes nothing the Hub does not serve', () => {
    const real = new Set(served);
    const stale = operations
      .map((o) => o.key)
      .filter((k) => !real.has(k))
      .sort();
    expect(stale, 'operations with no route in the Hub').to.deep.equal([]);
  });

  it('stays inside what it says it covers', () => {
    for (const { path: p } of operations) {
      expect(
        PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`)),
        p,
      ).to.equal(true);
      expect(p.endsWith('/'), p).to.equal(false);
    }
  });

  it('gives every operation a unique id, a tag it declares and a summary', () => {
    const tags = new Set((spec.tags ?? []).map((t: any) => t.name));
    const ids = operations.map((o) => o.op.operationId);
    expect(
      ids.filter((id) => typeof id !== 'string' || !/^[a-z][A-Za-z0-9]+$/.test(id)),
    ).to.deep.equal([]);
    expect(
      ids.filter((id, i) => ids.indexOf(id) !== i),
      'repeated operationId',
    ).to.deep.equal([]);
    for (const { key, op } of operations) {
      expect(op.summary, key).to.be.a('string').and.not.equal('');
      expect(op.tags, key).to.be.an('array').with.length(1);
      expect([...tags], key).to.include(op.tags[0]);
    }
  });

  it('says on every operation which permissions it needs, by their real names', () => {
    for (const { key, op } of operations) {
      const needs = op['x-xenon-permissions'];
      expect(needs, `${key} x-xenon-permissions`).to.be.an('array');
      for (const perm of needs) expect(ALL_PERMISSIONS, key).to.include(perm);
    }
  });

  it('marks exactly the sign-in and one-time-link routes as needing no credential', () => {
    const open = operations.filter((o) => o.op['x-xenon-open'] === true);
    expect(open.map((o) => o.key).sort()).to.deep.equal([...OPEN].sort());
    for (const { key, op } of open) expect(op.security, key).to.deep.equal([]);
  });

  it('gives every other operation a 401, and the CSRF header beside the cookie when it writes', () => {
    expect(spec.security).to.deep.equal([{ ApiKey: [] }, { BearerKey: [] }, { SessionCookie: [] }]);
    for (const { key, method, op } of operations) {
      if (op['x-xenon-open'] === true) continue;
      expect(op.responses, key).to.have.property('401');
      if (method === 'get') {
        expect(op.security, `${key} security`).to.equal(undefined);
      } else {
        expect(op.security, `${key} security`).to.deep.equal([
          { ApiKey: [] },
          { BearerKey: [] },
          { SessionCookie: [], Csrf: [] },
        ]);
      }
    }
  });

  it('declares every parameter of a path, and no other', () => {
    for (const { key, path: p, op } of operations) {
      const inPath = [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();
      const declared = (op.parameters ?? [])
        .filter((x: any) => x.in === 'path')
        .map((x: any) => {
          expect(x.required, `${key} ${x.name}`).to.equal(true);
          return x.name;
        })
        .sort();
      expect(declared, key).to.deep.equal(inPath);
    }
  });

  it('points every reference at something it defines', () => {
    const missing = [...new Set(refsIn(spec))].filter((ref) => {
      const m = /^#\/components\/(schemas|responses|securitySchemes)\/([A-Za-z0-9_.-]+)$/.exec(ref);
      return !m || spec.components?.[m[1]]?.[m[2]] === undefined;
    });
    expect(missing).to.deep.equal([]);
    for (const name of new Set(
      operations.flatMap((o) => (o.op.security ?? []).flatMap(Object.keys)),
    )) {
      expect(spec.components.securitySchemes, String(name)).to.have.property(String(name));
    }
  });

  it('carries no example of a real-looking credential', () => {
    const text = readFileSync(SPEC_FILE, 'utf8');
    expect(text).to.not.match(/\b(xk|xne)_[A-Za-z0-9]{16,}/);
    expect(text).to.not.match(/xwd1\.[A-Za-z0-9_-]{16,}/);
  });
});
