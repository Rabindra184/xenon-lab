import http from 'http';
import {
  HTTPS_EXCLUDE,
  ProxyWatch,
  PUBLIC_HTTPS_SETTING,
  enforceHttps,
  publicUrlIsHttps,
} from './http/enforceHttps';
import type { StreamHealthSnapshot } from './stream/StreamHealth';
import type https from 'https';
import path from 'path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createLogger, getDbClient } from '@xenon-device-management/core';
import type { HubConfig } from './config';
import { makeHealthRouter } from './routers/health.router';
import { Readiness } from './http/Readiness';
import { parsesOwnBody } from './http/ownBody';
import { bookingQuietMsFromEnv, QUIET_MS_DEFAULT } from './booking/window';
import { refuseUnclaimedUpgrades } from './http/upgradeClaim';
import { ApiKeyService } from './auth/ApiKeyService';
import { PrincipalResolver } from './auth/PrincipalResolver';
import { csrfGuard, requireAuth } from './auth/middleware';
import { LoginRateLimiter } from './auth/LoginRateLimiter';
import { UserSessionService } from './auth/UserSessionService';
import { UserService } from './auth/UserService';
import { UserTokenService } from './auth/UserTokenService';
import { Revocation, type LiveEventsCloser, type StreamRelayCloser } from './auth/Revocation';
import {
  makeAuthRouter,
  makeLoginRouter,
  makeTokenRouter,
  trustProxySetting,
} from './routers/auth.router';
import { makeIdentityRouter } from './routers/identity.router';
import { makeStreamTokenRouter } from './routers/stream-token.router';
import { LinkMailer } from './auth/LinkMailer';
import { makeV1TeamRouter } from './routers/v1-team.router';
import { TeamService } from './teams/TeamService';
import { TeamVisibility } from './teams/TeamVisibility';
import { StreamTokens } from './auth/StreamTokens';
import { restrictLegacyRoutes } from './auth/legacyGuard';
import { secretsFromEnv as mfaSecretsFromEnv, type Secrets } from './ai/secrets';
import { MfaService } from './auth/MfaService';
import { IpAllowlistPolicy, stampUpgradeAddress } from './auth/ipAllowlist';
import { SecuritySettingsService } from './auth/SecuritySettingsService';
import { makeMfaRouter, makeSecuritySettingsRouter } from './routers/v1-mfa.router';
import { AuditService } from './audit/AuditService';
import { ManualSessions } from './session/manualSessions';
import { ManualSessionSweeper } from './retention/ManualSessionSweeper';
import { bindAuditPrincipal, openAuditContext } from './audit/context';
import { makeAuditRouter } from './routers/audit.router';
import { OAuthService } from './oauth/OAuthService';
import { makeOAuthPublicRouter, makeOAuthRouter } from './routers/v1-oauth.router';
import {
  AUTHORIZATION_SERVER_PATH,
  PROTECTED_RESOURCE_PATH,
  RESOURCE_METADATA_PATH,
  authorizationServerMetadata,
  hubOrigin,
  protectedResourceMetadata,
} from './oauth/rules';

const log = createLogger('HubServer');

/** The mutual-TLS Node listener of each Hub that has one (ADR-0016); tests read its address. */
const nodeTlsServers = new WeakMap<http.Server, https.Server>();

export function nodeTlsServerOf(server: http.Server): https.Server | undefined {
  return nodeTlsServers.get(server);
}

/**
 * The Hub's HTTP server, not yet listening. `recoverOrphanedSessions` is run once by the
 * process entry point before it listens: it fails the `running` sessions a restart orphaned
 * (`SessionHistory.recoverOrphans`), through the v1 path's history when there is one so the
 * failures are analysed like any other.
 */
export type HubServer = http.Server & { recoverOrphanedSessions(): Promise<number> };

export async function createHubServer(config: HubConfig): Promise<HubServer> {
  const app = express();
  const server = http.createServer(app);
  // A WebSocket upgrade never passes through Express, so its client address (by the same
  // XENON_TRUST_PROXY rule as `req.ip`) is worked out here, before any channel sees it (ADR-0053).
  server.prependListener('upgrade', (req: http.IncomingMessage) =>
    stampUpgradeAddress(req, config.trustProxy === true),
  );
  // Everything started below that outlives a request (intervals, sweeps, listeners) is
  // undone here when the server closes, so a closed Hub leaves nothing running in the process.
  const closers: Array<() => void> = [];
  server.on('close', () => {
    for (const close of closers.splice(0).reverse()) {
      try {
        close();
      } catch (err) {
        log.warn(`Shutting down a Hub component failed: ${(err as Error)?.message}`);
      }
    }
  });

  // ── Middleware ───
  // XENON_TRUST_PROXY: only then are X-Forwarded-For/-Proto believed (req.ip, req.secure).
  app.set('trust proxy', trustProxySetting(config.trustProxy === true));
  app.use(helmet({ contentSecurityPolicy: false, hsts: false }));
  // HTTPS behind a proxy, before any router. helmet's own HSTS is off: hstsHeader() is the only
  // one, never sent on plain HTTP. Node channels, /wd/hub, MCP and health have their own TLS model
  // or are probed directly: left alone.
  const proxyWatch = new ProxyWatch(
    publicUrlIsHttps(config.publicUrl) && config.trustProxy === true,
  );
  if (publicUrlIsHttps(config.publicUrl)) app.set(PUBLIC_HTTPS_SETTING, true);
  app.use(
    enforceHttps({
      publicUrl: config.publicUrl ?? null,
      trustProxy: config.trustProxy === true,
      exclude: HTTPS_EXCLUDE,
      watch: proxyWatch,
      warn: (m) => log.warn(m),
    }),
  );
  // The WebDriver endpoint parses its own bodies with a much larger limit (apps, files), and the
  // test report upload reads its own (XML or JSON, 10 MiB, after its permission is checked).
  const jsonBody = express.json();
  app.use((req, res, next) =>
    req.path.startsWith('/wd/hub') || parsesOwnBody(req.path) ? next() : jsonBody(req, res, next),
  );
  app.use(
    cors({
      origin: config.allowedOrigins.length > 0 ? config.allowedOrigins : false,
    }),
  );

  // ── Dashboard static bundle (served at /xenon/) ───
  // Prefer the built Vite bundle at web/dist; fall back to web/ itself for dev.
  // Resolves relative to compiled dist/: ../web/dist points at packages/hub/web/dist.
  const fs = await import('fs');
  const distRoot = path.resolve(__dirname, '..', 'web', 'dist');
  const devRoot = path.resolve(__dirname, '..', 'web');
  const webRoot = fs.existsSync(path.join(distRoot, 'index.html')) ? distRoot : devRoot;
  log.info(`Dashboard serving from ${webRoot}`);
  // Always revalidate index.html so a rebuild immediately evicts the stale
  // HTML pointing at old asset hashes (otherwise browsers hold the cached
  // body under Last-Modified + ETag 304s even with max-age=0).
  app.use('/xenon', (req, res, next) => {
    if (req.path === '/' || req.path === '' || req.path === '/index.html') {
      res.set('Cache-Control', 'no-store, max-age=0, must-revalidate');
    }
    next();
  });
  app.use(
    '/xenon',
    express.static(webRoot, { index: 'index.html', fallthrough: true, etag: false }),
  );
  // Redirect bare /xenon to /xenon/ so relative asset paths resolve.
  app.get('/xenon', (_req, res) => res.redirect('/xenon/'));

  // ── Auth: one resolver for every surface (REST, /wd/hub, MCP, stream viewers, event streams) ───
  // The database client is created on first use, so a Hub started without one still serves the
  // bootstrap key.
  // Resolves the Prisma client on each property access, so nothing connects before first use.
  // Methods ($transaction, $queryRaw, ...) are bound to the client: they rely on `this`.
  const lazyDb: any = new Proxy(
    {},
    {
      get: (_target, prop) => {
        const client = getDbClient() as any;
        const value = client[prop];
        return typeof value === 'function' ? value.bind(client) : value;
      },
    },
  );
  // Set below, once the user services exist; until then revoking only ends sessions.
  const revocationRef: { current?: Revocation } = {};
  // One audit trail for every service (ADR-0014); records are written through the lazy client.
  const audit = new AuditService(lazyDb, { retentionDays: config.auditRetentionDays });
  audit.startRetentionSweep();
  closers.push(() => audit.stopRetentionSweep());
  // One keep rule for take-control sessions: the routes that store evidence and the Node uploads.
  const manualGraceMs = (config.manualSessionGraceHours ?? 24) * 3_600_000;
  const manualSessions = new ManualSessions(lazyDb, audit, manualGraceMs);
  // Unkept ones are purged once the grace has passed, on every Hub, with or without artifact
  // storage (their artifacts are only made due; the artifact sweep deletes them).
  const manualSweeper = new ManualSessionSweeper({ db: lazyDb, audit, graceMs: manualGraceMs });
  manualSweeper.start();
  // Closers are synchronous and the process exits right after them (index.ts), so a batch in
  // flight that commits during shutdown may go without its `session.manual_purge` record (counts
  // only; the access records it never touches stay). Awaiting it would need async closers.
  closers.push(() => void manualSweeper.stop());
  // One instance for verification and the key management API (it keeps the last-used throttle).
  const apiKeys = new ApiKeyService(lazyDb, {
    onRevoke: (keyId) => revocationRef.current?.forKey(keyId),
    audit,
  });
  const userSessions = new UserSessionService(lazyDb, { audit });
  // Agents' OAuth sign-ins on /xenon/mcp (ADR-0045). Their leases are ended through the SDK lease
  // service once the v1 wiring below has made it.
  const oauth = new OAuthService(lazyDb, {
    audit,
    refreshIdleDays: config.mcpRefreshIdleDays,
    refreshMaxDays: config.mcpRefreshMaxDays,
  });
  oauth.start();
  closers.push(() => oauth.stop());
  /** A user who left an organisation, or every one, keeps no agent sign-in or agent lease there. */
  const reconcileAgents = (userId: string) =>
    oauth.reconcileUser(userId).catch((err: Error) => {
      log.error(`Ending the agents of user ${userId} failed: ${err?.message}`);
    });
  const userService = new UserService(lazyDb, {
    audit,
    onRevoke: async (userId, reason, opts) => {
      if (revocationRef.current) await revocationRef.current.forUser(userId, { reason, ...opts });
      else await userSessions.revokeAllForUser(userId, opts?.exceptSessionId);
      // `role` too: withdrawing the platform-admin flag leaves the organisations the user is no
      // member of, and their agent leases there must end.
      if (reason === 'membership' || reason === 'status' || reason === 'role') {
        await reconcileAgents(userId);
      }
    },
    onSessionsRevoked: (ids) => revocationRef.current?.forSessions(ids),
    onServiceAccountChanged: (orgId, id, how) =>
      revocationRef.current?.forActorInOrg(orgId, { type: 'service_account', id }, how),
  });
  // Signed, view-only stream tokens for what browsers load without headers (ADR-0015).
  const streamTokens = new StreamTokens(config.streamTokenSecrets ?? null);
  // Per-organisation IP allowlists (ADR-0053), checked wherever a principal is resolved.
  const ipPolicy = new IpAllowlistPolicy(lazyDb, { ttlMs: config.ipPolicyTtlMs });
  const resolver = new PrincipalResolver({
    ipPolicy,
    bootstrapKey: config.apiKey ?? null,
    devMode: config.devMode,
    keys: apiKeys,
    sessions: userSessions,
    streamTokens,
    minters: {
      keyById: (keyId) => apiKeys.verifyById(keyId),
      sessionById: (sessionId) => userSessions.verifyById(sessionId),
      user: (userId, orgId, issuedAt) => userSessions.principalForUser(userId, orgId, issuedAt),
      grantById: (grantId) => oauth.principalOfGrant(grantId),
    },
    oauth,
    // Open dev mode lasts only while nobody could sign in as an admin (a CLI-created one included).
    adminExists:
      config.adminExists ??
      (async () => (await apiKeys.hasUsableAdminKey()) || (await userService.hasUsableAdminUser())),
    openCheckTtlMs: config.openCheckTtlMs,
  });
  if (!config.apiKey && config.devMode) {
    // Decide at boot, so the log says straight away whether this Hub is open.
    resolver.isOpen().then(
      (open) => {
        if (open) {
          log.warn(
            'Open dev mode: no XENON_API_KEY and no admin yet, so every request is the default ' +
              "organisation's admin until an admin key or admin user is created.",
          );
        }
      },
      (err: Error) =>
        log.warn(`Open dev mode could not be checked (requests refused): ${err?.message}`),
    );
  }
  // Exposed so admin surfaces and tests change users through the instance that closes sockets.
  (server as any).userService = userService;
  const userTokens = new UserTokenService(lazyDb, {
    users: userService,
    publicUrl: config.publicUrl,
    audit,
  });
  (server as any).userTokens = userTokens;
  // Invitation and reset links by email, only with SMTP and the public address both set.
  const linkMailer = new LinkMailer({
    smtpUrl: config.smtpUrl,
    from: config.smtpFrom,
    publicUrl: config.publicUrl,
  });
  const loginLimiter = config.loginLimiter ?? new LoginRateLimiter();
  // Second factors for password sign-in (ADR-0052), sealed with XENON_SECRETS_KEY; without it
  // nobody can enroll and no organisation can require one (a bad key is logged, not fatal).
  let mfaSecrets: Secrets;
  try {
    mfaSecrets = mfaSecretsFromEnv(process.env);
  } catch (err: any) {
    log.error(`Two-step sign-in is off: ${err.message}`);
    mfaSecrets = mfaSecretsFromEnv({});
  }
  const mfa = new MfaService(lazyDb, mfaSecrets, {
    recordForUser: (userId, event) => userService.recordForUser(userId, event),
  });
  // Wrong second-factor codes, per user: one instance for the sign-in step and in-session checks.
  const mfaLimiter = config.mfaLimiter ?? new LoginRateLimiter();
  const authDeps = {
    db: lazyDb,
    sessions: userSessions,
    users: userService,
    limiter: loginLimiter,
    onLogout: (sessionId: string) => revocationRef.current?.forSessions([sessionId]),
    mfa,
    mfaLimiter,
    ipPolicy,
  };
  // Entra sign-in (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md). Stored client
  // secrets need XENON_SECRETS_KEY; without it saving settings answers 503 and nothing else is lost.
  const { secretsFromEnv: ssoSecretsFromEnv } = await import('./ai/secrets');
  let ssoSecrets: import('./ai/secrets').Secrets;
  try {
    ssoSecrets = ssoSecretsFromEnv(process.env);
  } catch (err: any) {
    log.error(`Stored SSO secrets are off: ${err.message}`);
    ssoSecrets = ssoSecretsFromEnv({});
  }
  const { SsoConfigService, isSecurePublicUrl, ssoOnlyWithoutHttpsWarning } =
    await import('./sso/SsoConfigService');
  const { SsoLoginService } = await import('./sso/SsoLoginService');
  const ssoConfig = new SsoConfigService(
    lazyDb,
    ssoSecrets,
    config.publicUrl ?? null,
    audit,
    undefined,
    config.ssoAuthorityBase,
    (ids) => revocationRef.current?.forSessions(ids),
    config.ssoAllowPrivate === true,
  );
  if (!isSecurePublicUrl(config.publicUrl)) {
    // Only here can an organisation that relies on SSO alone be locked out (`start` refuses).
    ssoOnlyWithoutHttpsWarning(lazyDb, config.publicUrl).then(
      (warning) => {
        if (warning) log.warn(warning);
      },
      // A Hub without its database says so elsewhere; this check is not worth a second line.
      () => undefined,
    );
  }
  const ssoLogin = new SsoLoginService({
    ipPolicy,
    allowPrivate: config.ssoAllowPrivate === true,
    db: lazyDb,
    config: ssoConfig,
    sessions: userSessions,
    publicUrl: config.publicUrl ?? null,
    audit,
    authorityBase: config.ssoAuthorityBase,
    onMembershipChanged: (orgId, userId, how) => {
      revocationRef.current?.forActorInOrg(orgId, { type: 'user', id: userId }, how);
      if (how === 'removed') void reconcileAgents(userId);
    },
  });
  const { makeSsoPublicRouter, makeSsoAdminRouter } = await import('./routers/v1-sso.router');
  const csrf = csrfGuard(userSessions);
  // Signing in needs no principal yet: the one route mounted ahead of the guard. Logout and
  // password change are mounted behind it (and behind csrfGuard) below.
  // Every /xenon/api request runs in an audit context: anonymous here, the principal once known.
  app.use('/xenon/api', openAuditContext(audit));
  app.use('/xenon/api/v1/auth', makeLoginRouter(authDeps));
  // Sign in with Entra: navigations the browser makes before it has a session. They have their
  // own limiter (an SSO probe never delays password sign-in) and a bound on starts per address;
  // the binding cookie (not a CSRF header) ties a callback to its start.
  app.use(
    '/xenon/api/v1/auth',
    makeSsoPublicRouter({
      config: ssoConfig,
      login: ssoLogin,
      publicUrl: config.publicUrl ?? null,
      limiter: config.ssoLimiter,
      startWindow: config.ssoStartWindow,
    }),
  );
  // The one-time-link endpoints (invite, reset) are public too: the token is the credential.
  app.use(
    '/xenon/api/v1/auth',
    makeTokenRouter({
      db: lazyDb,
      sessions: userSessions,
      users: userService,
      tokens: userTokens,
      accountLimiter: loginLimiter,
      limiter: config.tokenLimiter,
      mailer: linkMailer,
      mfa,
      ipPolicy,
    }),
  );
  // Agent sign-in (ADR-0045): register, authorize, token and revoke need no principal (an agent
  // holds nothing but its PKCE verifier). Consent and the grant list are mounted behind the guard.
  app.use(
    '/xenon/api/v1/oauth',
    makeOAuthPublicRouter({
      oauth,
      publicUrl: config.publicUrl ?? null,
      limiters: config.oauthLimiters,
    }),
  );
  // Mounted on the whole prefix before any router and outside every try block, so a lazily
  // imported router that fails to load can never leave a /xenon/api route open. No API key is read
  // from a URL; a signed stream token (`?token=`) counts only on the media paths a browser loads
  // without headers (STREAM_TOKEN_PATHS in auth/credentials.ts, ADR-0015).
  const apiAuth = requireAuth(resolver);
  app.use('/xenon/api', apiAuth);
  app.use('/xenon/api', bindAuditPrincipal);
  // Paths outside the organisation-scoped surfaces need `legacy:access` (platform admins, who
  // then get the 404 of a removed legacy route); unknown paths are restricted by default.
  app.use('/xenon/api', restrictLegacyRoutes);
  // Cookie-authenticated POST/PUT/PATCH/DELETE need X-Xenon-CSRF; API-key requests are exempt.
  app.use('/xenon/api', csrf);
  app.use('/xenon/api/v1/auth', makeAuthRouter(authDeps));
  app.use('/xenon/api/v1/auth', makeSsoAdminRouter(ssoConfig, ssoLogin));
  // The caller's own second factor, and the organisation's rule (ADR-0052).
  app.use(
    '/xenon/api/v1/auth',
    makeMfaRouter({
      db: lazyDb,
      mfa,
      sessions: userSessions,
      limiter: mfaLimiter,
      accountLimiter: loginLimiter,
    }),
  );
  app.use(
    '/xenon/api/v1/security',
    makeSecuritySettingsRouter(
      new SecuritySettingsService(lazyDb, () => mfa.available, {
        audit,
        onSessionsRevoked: (ids) => revocationRef.current?.forSessions(ids),
        ipPolicy,
      }),
    ),
  );
  // Identity management (/me, organisation switch, keys, members, service accounts, organisations).
  app.use(
    '/xenon/api/v1',
    makeIdentityRouter({
      db: lazyDb,
      sessions: userSessions,
      users: userService,
      tokens: userTokens,
      keys: apiKeys,
      mailer: linkMailer,
      mfa,
      audit,
      ipPolicy,
    }),
  );
  // The audit trail: read and export only (audit:read), never change.
  app.use('/xenon/api/v1/audit', makeAuditRouter(audit));
  // An agent sign-in's consent (the dashboard's cookie only) and the caller's own grants.
  app.use('/xenon/api/v1/oauth', makeOAuthRouter(oauth));
  // Single-use Node enrollment tokens of the caller's organisation (nodes:enroll, ADR-0016).
  try {
    const { NodeEnrollmentService } = await import('./node-gateway/NodeEnrollment');
    const { makeNodeEnrollmentTokenRouter } =
      await import('./routers/node-enrollment-token.router');
    app.use(
      '/xenon/api/v1/node-enrollment-tokens',
      makeNodeEnrollmentTokenRouter(new NodeEnrollmentService(lazyDb, { audit })),
    );
  } catch (err: any) {
    log.warn('Node enrollment token routes not mounted: ' + err.message);
  }
  // Teams (ADR-0038): who a team pool's devices belong to, and what is hidden from everyone else.
  const visibility = new TeamVisibility(lazyDb);
  app.use('/xenon/api/v1/teams', makeV1TeamRouter(new TeamService(lazyDb, audit)));
  // Stream tokens (ADR-0015) for the media a browser loads without headers.
  app.use(
    '/xenon/api/v1/stream-tokens',
    makeStreamTokenRouter({
      visibility,
      db: lazyDb,
      tokens: streamTokens,
      bootstrapKeySet: !!config.apiKey,
      publicUrl: config.publicUrl,
      audit,
    }),
  );

  // ── Revocation: what a change of access closes at once ───
  // The stream relay (v1 wiring, below) fills this in; revocation closes its viewers through it.
  let streamRelay:
    | { closeForActor: StreamRelayCloser; healthSnapshot: () => StreamHealthSnapshot }
    | undefined;
  // The live events stream (v1 wiring, below) fills this in; revocation ends its viewers at once.
  let liveEventsCloser: LiveEventsCloser | undefined;
  revocationRef.current = new Revocation({
    sessions: userSessions,
    streams: { closeForActor: (...args) => streamRelay?.closeForActor(...args) ?? 0 },
    events: { closeWhere: (...args) => liveEventsCloser?.(...args) ?? 0 },
  });

  // ── Health (open, outside /xenon/api): live, and ready to take work ───
  // Parts wired below that own a dependency add their own checks.
  const readiness = new Readiness();
  // Closing (a shutdown) stops listening at once, well before open connections end.
  readiness.add('accepting', () => server.listening, { required: true });
  readiness.add(
    'database',
    async () => {
      await getDbClient().$queryRawUnsafe('SELECT 1');
      return true;
    },
    { required: true },
  );
  app.use('/xenon/health', makeHealthRouter(readiness));

  // ── OAuth discovery for /xenon/mcp (RFC 9728, RFC 8414; ADR-0045), open, on the root ───
  const discovery =
    (doc: (origin: string) => object): express.RequestHandler =>
    (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(doc(hubOrigin(req, config.publicUrl)));
    };
  app.get([RESOURCE_METADATA_PATH, PROTECTED_RESOURCE_PATH], discovery(protectedResourceMetadata));
  app.get(AUTHORIZATION_SERVER_PATH, discovery(authorizationServerMetadata));

  // ── Artifacts: rows in Postgres, bytes in S3/MinIO (docs/adr/0012) ───
  // Mounted whether or not storage is configured: reads answer from the database, downloads 503.
  let artifactService: import('./artifacts/ArtifactService').ArtifactService | undefined;
  try {
    const { ArtifactService } = await import('./artifacts/ArtifactService');
    const { makeV1ArtifactRouter } = await import('./routers/v1-artifact.router');
    let store: import('./artifacts/ArtifactStore').ArtifactStore | null = null;
    if (config.artifacts) {
      const { ArtifactStore } = await import('./artifacts/ArtifactStore');
      const storage = config.artifacts;
      const opened = new ArtifactStore(storage);
      store = opened;
      closers.push(() => opened.close());
      // Optional: the Hub runs without its store (downloads and uploads fail), so degraded only.
      readiness.add('storage', () => opened.bucketReachable(), { required: false });
      // Not awaited: an unreachable store must not stop the Hub from starting.
      opened
        .checkBucket()
        .then((ok) => {
          if (ok) log.info(`Artifact storage ready (bucket ${storage.bucket})`);
          else log.warn(`Artifact bucket ${storage.bucket} does not exist; uploads will fail`);
        })
        .catch((err) => log.warn(`Artifact storage not reachable: ${err?.message ?? err}`));
    } else {
      log.info('Artifact storage not configured (XENON_S3_BUCKET unset); downloads answer 503');
    }
    // Retention (docs/adr/0051): settings and their routes whether or not storage is configured.
    const { RetentionSettingsService } = await import('./retention/RetentionSettings');
    const { parseArtifactRetention } = await import('./retention/policy');
    const { makeV1RetentionRouter } = await import('./routers/v1-retention.router');
    const retention = new RetentionSettingsService({
      db: lazyDb,
      artifactDefaults: config.artifactRetention ?? parseArtifactRetention({}),
      auditDays: config.auditRetentionDays ?? 365,
      audit,
    });
    app.use('/xenon/api/v1/retention', makeV1RetentionRouter(retention));
    artifactService = new ArtifactService(
      lazyDb,
      store,
      config.artifacts ?? null,
      retention,
      manualSessions,
    );
    app.use('/xenon/api/v1/artifacts', makeV1ArtifactRouter(artifactService, visibility));
    if (store && config.artifacts) {
      const { ArtifactRetentionSweeper } = await import('./retention/ArtifactRetentionSweeper');
      const sweeper = new ArtifactRetentionSweeper({
        db: lazyDb,
        store,
        uploadTtlMs: config.artifacts.uploadTtlSeconds * 1000,
        audit,
      });
      sweeper.start();
      closers.push(() => sweeper.stop());
    }
  } catch (err: any) {
    log.warn('Artifact routes not mounted: ' + err.message);
  }

  // ── App library on artifacts (XEN-111); device actions join once the v1 path is up ───
  let appLibrary: import('./apps/AppLibraryService').AppLibraryService | undefined;
  if (artifactService) {
    try {
      const { AppLibraryService } = await import('./apps/AppLibraryService');
      const { makeV1AppRouter } = await import('./routers/v1-app.router');
      const { MAX_BYTES_DEFAULT } = await import('./artifacts/config');
      appLibrary = new AppLibraryService({
        db: lazyDb,
        artifacts: artifactService,
        maxBytes: config.artifacts?.maxBytes ?? MAX_BYTES_DEFAULT,
        audit,
        visibility,
      });
      app.use('/xenon/api/v1/apps', makeV1AppRouter(appLibrary));
    } catch (err: any) {
      log.warn('App library routes not mounted: ' + err.message);
    }
  }

  // The v1 path's session history, if it is wired, for startup recovery.
  let sessionHistoryForRecovery: import('./session/SessionHistory').SessionHistory | null = null;

  // The booking quiet window (XEN-132), read once: every LeaseService below refuses grants for
  // the same bookings, and BookingService books with the same window.
  const bookingQuietMs = bookingQuietMsFromEnv(process.env);
  const quietRaw = process.env.XENON_BOOKING_QUIET_MINUTES?.trim();
  if (quietRaw && Number(quietRaw) * 60_000 !== bookingQuietMs) {
    log.warn(
      `XENON_BOOKING_QUIET_MINUTES must be whole minutes from 0 to 120; using ${QUIET_MS_DEFAULT / 60_000}`,
    );
  }

  // ── Node protocol v1: lease-backed allocation over /ws/nodes (docs/adr/0003, 0004) ───
  // Always on: the dashboard and every client read v1 only. Nodes enroll with an organisation's
  // single-use token; XENON_NODE_TOKEN only adds the shared one into the default organisation.
  {
    // Not ready until the whole path is wired: a failed lazy import otherwise only logs.
    const v1Wired = readiness.flag('api');
    try {
      const { getDbClient } = await import('@xenon-device-management/core');
      const { LeaseService } = await import('./lease/LeaseService');
      const { NodeGateway } = await import('./node-gateway/NodeGateway');
      const { LeasedSessionService } = await import('./session/LeasedSessionService');
      const { SessionQueue } = await import('./session/SessionQueue');
      const { DeviceAdminService } = await import('./device/DeviceAdminService');
      const { DeviceCleanupService } = await import('./device/DeviceCleanupService');
      const { SessionHistory } = await import('./session/SessionHistory');
      const { StreamRelay } = await import('./stream/StreamRelay');
      const { makeV1DeviceRouter } = await import('./routers/v1-device.router');
      const { makeV1NodeRouter } = await import('./routers/v1-node.router');
      const { NodeAdminService } = await import('./node-gateway/NodeAdminService');
      const { AutomationService } = await import('./automation/AutomationService');
      const { makeWebDriverRouter } = await import('./routers/webdriver.router');
      const { makeV1SessionRouter } = await import('./routers/v1-session.router');
      const { makeV1SessionGroupRouter } = await import('./routers/v1-session-group.router');
      const { DeviceSetService } = await import('./device/DeviceSetService');
      const { makeV1DeviceSetRouter } = await import('./routers/v1-device-set.router');
      const { TestCaseService } = await import('./testcases/TestCaseService');
      const db = getDbClient();
      // Sessions that name a test become its test cases: linked and settled by the history,
      // `not_run` where a request settles without a device.
      const testCases = new TestCaseService({ db, audit });
      const { TestCaseReads } = await import('./testcases/TestCaseReads');
      const testCaseReads = new TestCaseReads(db);
      const leases = new LeaseService(db as any, { bookingQuietMs });
      // Pools and groups (ADR-0020): kept here, enforced by the lease query.
      const deviceSets = new DeviceSetService(db, audit);
      // Node channels on a mutual-TLS listener of their own (ADR-0016); the main one refuses them.
      let nodeServer: http.Server | undefined;
      if (config.nodeTls) {
        const { createNodeTlsServer } = await import('./node-gateway/NodeTls');
        const tls = config.nodeTls;
        const listener = createNodeTlsServer(tls);
        nodeServer = listener as unknown as http.Server;
        nodeTlsServers.set(server, listener);
        server.on('listening', () => {
          listener.listen(tls.port, tls.host, () =>
            log.info(`Node channels (mutual TLS) listening on :${tls.port}`),
          );
        });
        // A Hub whose Node listener cannot bind must not run as if it had one.
        listener.on('error', (err) => server.emit('error', err));
        closers.push(() => {
          listener.close();
          listener.closeAllConnections?.();
        });
      } else {
        log.warn(
          'Node channels are served without mutual TLS; set XENON_NODE_TLS_PORT, ' +
            'XENON_NODE_TLS_CERT and XENON_NODE_TLS_KEY (docs/adr/0016-node-mtls-and-enrollment.md)',
        );
      }
      // Clearing an iPhone app's data by reinstalling its build from the app library (ADR-0013).
      let reinstalls: import('./apps/CleanupReinstall').CleanupReinstallService | undefined;
      if (artifactService && appLibrary && process.env.XENON_CLEANUP_REINSTALL !== '0') {
        const { CleanupReinstallService } = await import('./apps/CleanupReinstall');
        reinstalls = new CleanupReinstallService({ db, artifacts: artifactService });
      }
      // CPU and memory of Appium sessions (ADR-0035), kept from the Nodes' batches.
      const { SessionMetricsService } = await import('./session/SessionMetricsService');
      // Thresholds and trends (PERF-011/012): one rolled-up row per session.
      const { SessionPerformance } = await import('./session/SessionPerformance');
      const sessionPerformance = new SessionPerformance({ db });
      sessionPerformance.start();
      closers.push(() => sessionPerformance.stop());
      const sessionMetrics = new SessionMetricsService({
        db,
        retentionDays: config.metricsRetentionDays,
        performance: sessionPerformance,
      });
      sessionMetrics.start();
      closers.push(() => sessionMetrics.stop());
      // App crashes and ANRs of Appium sessions (ADR-0058), kept from the Nodes' reports.
      const { SessionCrashService } = await import('./session/SessionCrashService');
      const sessionCrashes = new SessionCrashService({ db });
      const gateway = new NodeGateway({
        db,
        enrollmentToken: config.nodeToken,
        artifacts: artifactService,
        reinstalls,
        metrics: sessionMetrics,
        crashes: sessionCrashes,
        audit,
        trustProxy: config.trustProxy === true,
      });
      gateway.attach(server, nodeServer);
      leases.startSweep();
      // Wipes each device after its lease ends (ADR-0013).
      const cleanup = new DeviceCleanupService({
        db: db as any,
        gateway,
        timeoutMs: Number(process.env.XENON_CLEANUP_TIMEOUT_MS) || undefined,
        reinstall: reinstalls !== undefined,
      });
      cleanup.start();
      const { parseRecordingLimits } = await import('./session/recordingConfig');
      const { capabilitiesReader } = await import('./device/capabilities');
      // A bad recording setting turns recording off, not the whole v1 path with it.
      let recordingLimits: ReturnType<typeof parseRecordingLimits> | null = null;
      try {
        if (config.artifacts) {
          recordingLimits = parseRecordingLimits(process.env, config.artifacts.maxBytes);
        }
      } catch (err) {
        log.error(`Session recording is off: ${(err as Error).message}`);
      }
      const sessionHistory = new SessionHistory(db, { testCases });
      sessionHistory.audit = audit;
      sessionHistoryForRecovery = sessionHistory;
      // Heals, fingerprints and selector states (ADR-0031), read by its routes and MCP tools.
      let selectorHealth: import('./healing/SelectorHealthService').SelectorHealthService | null =
        null;
      try {
        const { SelectorHealthService } = await import('./healing/SelectorHealthService');
        const service = new SelectorHealthService({
          db,
          audit,
          retentionDays: config.healingRetentionDays,
        });
        service.start();
        closers.push(() => service.stop());
        selectorHealth = service;
      } catch (err: any) {
        log.warn('Selector Health not started: ' + err.message);
      }
      const sessionQueue = new SessionQueue(db as any);
      // SDK leases (ADR-0030): devices held for a pipeline or an agent, waiting in the same line.
      const { SdkLeaseService } = await import('./lease/SdkLeaseService');
      const sdkLeases = new SdkLeaseService({ db, leases, queue: sessionQueue, audit });
      const sessions = new LeasedSessionService({
        leases,
        selection: deviceSets,
        queue: sessionQueue,
        sdkLeases,
        deviceAdmin: new DeviceAdminService(db as any, { audit }),
        history: sessionHistory,
        testCases,
        audit,
        gateway,
        cleanup,
        // Sessions are recorded only where the recording has somewhere to go (ADR-0018).
        recording: () => recordingLimits,
        capabilitiesOf: capabilitiesReader(db),
      });
      sessions.start(gateway);
      sdkLeases.setDispatch(() => sessions.dispatch());
      sdkLeases.start();
      // A revoked agent sign-in, or a user who left, ends the agent's leases (ADR-0045).
      oauth.setLeaseEnder(sdkLeases);
      sdkLeases.setGrantCheck(async (grantId) => (await oauth.principalOfGrant(grantId)) !== null);
      {
        const { makeSdkLeaseRouter } = await import('./routers/v1-sdk-lease.router');
        const { HUB_VERSION } = await import('./version');
        const sdkRouter = makeSdkLeaseRouter(sdkLeases, HUB_VERSION);
        app.use('/xenon/api/v1/sdk', sdkRouter);
        // The plugin's own path, for its SDKs and Xenon Studio.
        app.use('/xenon/api/sdk', sdkRouter);
      }
      // A cleaned device is free again: serve whoever is waiting for one.
      cleanup.on('cleaned', () => {
        void sessions.dispatch().catch((err) => log.error(`Dispatch after cleanup failed: ${err}`));
      });
      const relay = new StreamRelay({
        db,
        gateway,
        leases,
        resolver,
        allowedOrigins: config.allowedOrigins,
        trustProxy: config.trustProxy === true,
        audit,
        visibility,
      });
      relay.attach(server, nodeServer);
      streamRelay = relay;
      const { NetworkTunnelService } = await import('./network/NetworkTunnelService');
      const { makeV1NetworkTunnelRouter } = await import('./routers/v1-network-tunnel.router');
      // Private-network tunnels for Appium sessions (ADR-0025).
      const networkTunnels = new NetworkTunnelService({
        db,
        resolver,
        audit,
        trustProxy: config.trustProxy === true,
      });
      networkTunnels.attach(server, nodeServer);
      app.use('/xenon/api/v1/network-tunnels', makeV1NetworkTunnelRouter(networkTunnels));
      const { CommandTimeline } = await import('./automation/CommandTimeline');
      const timeline = new CommandTimeline(db);
      // Why failed sessions failed (ADR-0036): filed after the failed end is committed.
      const { FailureAnalysis } = await import('./failures/FailureAnalysis');
      // The AI provider each organisation chose on the dashboard, else the operator's
      // (XENON_AI_PROVIDER), else none (docs/adr/0043).
      const { AiSettingsService, aiFromEnv } = await import('./ai/AiSettingsService');
      const { secretsFromEnv } = await import('./ai/secrets');
      let envAi: import('./ai/AiSettingsService').ResolvedAi | null = null;
      try {
        envAi = aiFromEnv(process.env);
      } catch (err: any) {
        log.error(`The AI provider in the environment is ignored: ${err.message}`);
      }
      let secrets: import('./ai/secrets').Secrets;
      try {
        secrets = secretsFromEnv(process.env);
      } catch (err: any) {
        log.error(`Stored AI keys are off: ${err.message}`);
        secrets = secretsFromEnv({});
      }
      const aiSettings = new AiSettingsService({
        db,
        secrets,
        audit,
        env: envAi,
        allowPrivate: /^(1|true|yes)$/i.test(process.env.XENON_AI_ALLOW_PRIVATE ?? ''),
      });
      const { FailureDiagnosis } = await import('./failures/FailureDiagnosis');
      const diagnoser = new FailureDiagnosis({ db, ai: aiSettings, audit });
      if (envAi) log.info(`AI provider from the environment: ${envAi.target.provider}`);
      const failures = new FailureAnalysis({
        db,
        flushTimeline: () => timeline.flush(),
        diagnoser,
        fileByCrashes: true,
      });
      sessionHistory.onFailed = (id) => failures.submit(id);
      // A crash arriving after its session's failure was filed re-files it (ADR-0058).
      sessionCrashes.onRecorded((id, row) => failures.refile(id, row));
      // Marks, bookmarks and proof bundles of recordings (ADR-0037).
      const { RecordingMarks } = await import('./recordings/RecordingMarks');
      const { ProofBundleService } = await import('./recordings/ProofBundleService');
      const recordingMarks = new RecordingMarks({ db, audit, manual: manualSessions });
      // Recording started and stopped mid-session, and marks burned into a copy (ADR-0048).
      const { RecordingControl } = await import('./recordings/RecordingControl');
      const { BurnInService } = await import('./recordings/BurnIn');
      const recordingControl = new RecordingControl({
        db,
        sessions,
        leases,
        gateway,
        limits: () => recordingLimits,
        capabilitiesOf: capabilitiesReader(db),
        audit,
        manual: manualSessions,
      });
      const burnIn = new BurnInService({
        marks: recordingMarks,
        artifacts: artifactService ?? null,
        audit,
      });
      const proofBundles = new ProofBundleService({
        marks: recordingMarks,
        artifacts: artifactService ?? null,
        timeline,
        audit,
        hubVersion: (await import('./version')).HUB_VERSION,
        groupMembers: async (orgId, groupId) => {
          const group = await sessions.getGroup(groupId, orgId);
          return group
            ? group.members.map((m) => ({ sessionId: m.sessionId, role: m.role }))
            : null;
        },
      });
      const { BugReportService } = await import('./failures/BugReportService');
      const bugReports = new BugReportService({
        db,
        artifacts: artifactService ?? null,
        timeline,
        metrics: sessionMetrics,
        failures,
        crashes: sessionCrashes,
        audit,
        hubVersion: (await import('./version')).HUB_VERSION,
      });
      // One OCR reader (ADR-0041) for the vision commands and the OCR healing tier (ADR-0047).
      // Its own try: without it, both refuse OCR and the rest of /wd/hub still runs.
      let ocr: import('./vision/ocr').OcrReader | null = null;
      try {
        const { TesseractOcr } = await import('./vision/ocr');
        const reader = new TesseractOcr();
        closers.push(() => reader.close());
        ocr = reader;
      } catch (err: any) {
        log.warn('OCR not started: ' + err.message);
      }
      // Self-healing and Selector Health (ADR-0031, 0047). Its own try: without it, /wd/hub
      // still runs.
      let healing: { engine: any; store: any; settings?: any } | undefined;
      try {
        if (!selectorHealth) throw new Error('Selector Health did not load');
        const { SelfHealing } = await import('./healing/SelfHealing');
        const { makeHealingRouter, makeHealingSettingsRouter } =
          await import('./routers/v1-healing.router');
        const { HealingSettingsService } = await import('./healing/HealingSettings');
        // The organisation's own default, between a session's choice and the Hub's.
        const healingSettings = new HealingSettingsService({
          db,
          audit,
          hubDefault: config.selfHealing !== false,
        });
        healing = {
          engine: new SelfHealing(selectorHealth, db, config.selfHealing !== false, {
            ocr,
            resolver: aiSettings,
            audit,
          }),
          store: selectorHealth,
          settings: healingSettings,
        };
        // v1 only: the plugin's path has no settings route.
        app.use('/xenon/api/v1/healing', makeHealingSettingsRouter(healingSettings));
        app.use('/xenon/api/v1/healing', makeHealingRouter(selectorHealth, visibility));
        // The plugin's own path, for its clients and Xenon Studio, with its older reads too.
        app.use(
          '/xenon/api/healing',
          makeHealingRouter(selectorHealth, visibility, { pluginAliases: true }),
        );
      } catch (err: any) {
        log.warn('Self-healing not started: ' + err.message);
      }
      // The plugin's OCR and AI vision commands (ADR-0041): OCR is local; AI only when the
      // operator sends screenshots (XENON_AI_SCREENSHOTS=send). Its own try: without it, the
      // commands are refused and /wd/hub still runs.
      let vision: import('./vision/VisionCommands').VisionCommands | null = null;
      try {
        if (!ocr) throw new Error('OCR did not start');
        const { VisionCommands } = await import('./vision/VisionCommands');
        vision = new VisionCommands({ ocr, ai: null, aiOff: '', resolver: aiSettings, audit });
      } catch (err: any) {
        log.warn('Vision commands not started: ' + err.message);
      }
      const automation = new AutomationService({
        db,
        gateway,
        sessions,
        networkTunnels,
        timeline,
        history: sessionHistory,
        healing,
        vision,
        audit,
        marks: recordingMarks,
        performance: sessionPerformance,
        recording: recordingControl,
        // `appium:app: xenon://<id>` (ADR-0060); without artifact storage such a session is refused.
        apps: appLibrary,
        // `xenon: startTest` / `endTest`, and a failed test failing its session at the quit.
        testCases,
      });
      // Notes of starts and stops from the API and MCP go on the Appium session's own timeline.
      recordingControl.note = (orgId, sessionId, name, detail) =>
        automation.noteForSession(orgId, sessionId, name, detail);
      automation.attach(server, nodeServer);
      app.use('/wd/hub', makeWebDriverRouter(automation, resolver, userSessions, config.publicUrl));
      // The lab's tools for AI agents (ADR-0030); outside /xenon/api, with its own sign-in. Its own
      // try: a failure to load it must not leave /wd/hub and the v1 routes below unmounted.
      // After /wd/hub: xenon_execute_script runs its commands through the same service.
      try {
        const { makeMcpRouter } = await import('./mcp/McpEndpoint');
        const { makeMcpTools } = await import('./mcp/tools');
        const { sessionFinder } = await import('./mcp/runReports');
        const { RunHistory } = await import('./session/RunHistory');
        const { HUB_VERSION } = await import('./version');
        app.use(
          '/xenon/mcp',
          makeMcpRouter({
            resolver,
            audit,
            hubVersion: HUB_VERSION,
            publicUrl: config.publicUrl,
            allowedOrigins: config.allowedOrigins,
            tools: makeMcpTools({
              db,
              sdkLeases,
              healing: selectorHealth,
              // What a session gets unless it chooses: off when healing did not load.
              selfHealingDefault: !!healing && config.selfHealing !== false,
              automation,
              recording: recordingControl,
              // xenon_list_apps: only with artifact storage, as `xenon://` sessions need it.
              apps: appLibrary ?? null,
              // The build and session reports. Artifacts are the one reader that may be
              // missing here; without healing a report lists no heals.
              reports: artifactService
                ? {
                    runs: new RunHistory(db),
                    visibility,
                    sessions: sessionFinder(db),
                    timeline,
                    crashes: sessionCrashes,
                    artifacts: artifactService,
                    healing: selectorHealth,
                    testCases: testCaseReads,
                  }
                : null,
              tokens: streamTokens,
              bootstrapKeySet: !!config.apiKey,
              hubVersion: HUB_VERSION,
            }),
          }),
        );
      } catch (err: any) {
        log.warn('MCP endpoint not mounted: ' + err.message);
      }
      app.use(
        '/xenon/api/v1/devices',
        makeV1DeviceRouter(db, gateway, relay, {
          sets: deviceSets,
          audit,
          visibility,
          admin: new DeviceAdminService(db as any, { audit }),
        }),
      );
      app.use('/xenon/api/v1/pools', makeV1DeviceSetRouter(deviceSets, 'pool'));
      app.use('/xenon/api/v1/groups', makeV1DeviceSetRouter(deviceSets, 'group'));
      app.use(
        '/xenon/api/v1/nodes',
        makeV1NodeRouter(db, gateway, new NodeAdminService(db as any, leases, gateway, audit)),
      );
      {
        const { makeNetworkCaptureRouter } = await import('./routers/v1-network-capture.router');
        app.use('/xenon/api/v1/network-capture', makeNetworkCaptureRouter(db));
      }
      // Lab health, utilisation, metrics and alerts (ADR-0033). Its own try: the rest runs
      // without it.
      try {
        const { LabService } = await import('./lab/LabService');
        const { AlertService } = await import('./lab/AlertService');
        const { RunHistory } = await import('./session/RunHistory');
        const { makeLabRouter, makeMetricsRouter } = await import('./routers/v1-lab.router');
        // Stream health comes from the relay when the v1 Node path built one (STR-012).
        const lab = new LabService(
          db,
          new RunHistory(db),
          () => (streamRelay ? streamRelay.healthSnapshot() : null),
          () => (proxyWatch.expectsForwardedProto ? proxyWatch.status() : null),
        );
        const labAlerts = new AlertService(db, audit);
        labAlerts.start();
        closers.push(() => labAlerts.stop());
        app.use('/xenon/api/v1/lab', makeLabRouter(lab, labAlerts, visibility));
        app.use('/xenon/api/v1/metrics', makeMetricsRouter(lab, labAlerts));
      } catch (err: any) {
        log.warn('Lab operations not mounted: ' + err.message);
      }
      // The organisation's AI provider and key (ADR-0043). Its own try, like the lab's.
      try {
        const { makeAiRouter } = await import('./routers/v1-ai.router');
        app.use('/xenon/api/v1/ai', makeAiRouter(aiSettings));
      } catch (err: any) {
        log.warn('AI settings not mounted: ' + err.message);
      }
      const { ScreenshotService } = await import('./session/ScreenshotService');
      // Without artifact storage the route answers 503; with it, the Node stores the image.
      const screenshots = artifactService
        ? new ScreenshotService({
            sessions,
            leases,
            gateway,
            artifacts: artifactService,
            capabilitiesOf: capabilitiesReader(db),
            audit,
            manual: manualSessions,
          })
        : undefined;
      const { DeviceConfigService } = await import('./session/DeviceConfigService');
      const deviceConfig = new DeviceConfigService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        automation,
        audit,
      });
      // The Sessions and Builds pages: history, totals and export (EXE-012, EXE-019).
      const { RunHistory } = await import('./session/RunHistory');
      const { makeV1BuildRouter } = await import('./routers/v1-build.router');
      const runs = new RunHistory(db);
      // Live device logs and clipboard reads of a session's device (ADR-0029).
      const { DeviceLogService } = await import('./session/DeviceLogService');
      const { ClipboardService } = await import('./session/ClipboardService');
      const deviceLogs = new DeviceLogService({
        db,
        sessions,
        leases,
        gateway,
        resolver,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      deviceLogs.attach(server, nodeServer);
      closers.push(() => void deviceLogs.close());
      const clipboard = new ClipboardService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      // The live inspector attached to a running test, read only (ADR-0042, amended 2026-11-29).
      const { SessionInspector } = await import('./automation/SessionInspector');
      const sessionInspector = new SessionInspector({ sessions, automation, audit });
      // A session's capture while it runs (DBG-009, ADR-0034).
      const { NetworkLiveService } = await import('./session/NetworkLiveService');
      const network = new NetworkLiveService({ sessions, leases, gateway, audit });
      const { NetworkControlService } = await import('./session/NetworkControlService');
      const networkControl = new NetworkControlService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        automation,
        audit,
      });
      app.use(
        '/xenon/api/v1/sessions',
        makeV1SessionRouter(sessions, screenshots, deviceConfig, timeline, {
          deviceLogs,
          clipboard,
          networkControl,
          inspector: sessionInspector,
          network,
          runs,
          metrics: sessionMetrics,
          crashes: sessionCrashes,
          performance: sessionPerformance,
          failures,
          bugReports,
          marks: recordingMarks,
          proofBundles,
          recordingControl,
          burnIn,
          visibility,
          manual: manualSessions,
          testCases,
          testCaseReads,
        }),
      );
      // Reports and build information write test cases (sessions:create); reads are the runs'.
      const { TestInsights } = await import('./testcases/TestInsights');
      const { comparisonLimitsFromEnv } = await import('./testcases/comparison');
      const comparison = comparisonLimitsFromEnv(process.env);
      for (const line of comparison.refused) log.warn(line);
      app.use(
        '/xenon/api/v1/builds',
        makeV1BuildRouter(
          runs,
          visibility,
          { testCases },
          testCaseReads,
          new TestInsights(db, comparison.limits),
        ),
      );
      // What happens in the organisation, as it happens (ADR-0040): device states and sessions,
      // without what team pools hide from the viewer (ADR-0038).
      const { LiveEvents } = await import('./events/LiveEvents');
      const { makeV1EventsRouter } = await import('./routers/v1-events.router');
      const liveEvents = new LiveEvents(db, visibility);
      closers.push(() => liveEvents.close());
      liveEventsCloser = (match, reason) => liveEvents.closeWhere(match, reason);
      // Tests wait on its viewers (a stream is subscribed before they revoke).
      (server as any).liveEvents = liveEvents;
      app.use('/xenon/api/v1/events', makeV1EventsRouter(liveEvents, resolver));
      app.use(
        '/xenon/api/v1/session-groups',
        makeV1SessionGroupRouter(sessions, proofBundles, visibility),
      );
      // v1 webhooks (ADR-0028): events are queued by the changes they report (the device-event
      // trigger, SessionHistory); this worker sends them.
      const { WebhookEndpointService } = await import('./webhooks/v1/WebhookEndpointService');
      const { WebhookWorker } = await import('./webhooks/v1/WebhookWorker');
      const { makeV1WebhookRouter } = await import('./routers/v1-webhook.router');
      const allowPrivate = config.webhookAllowPrivate === true;
      app.use(
        '/xenon/api/v1/webhooks',
        makeV1WebhookRouter(new WebhookEndpointService(db, { audit, allowPrivate })),
      );
      const webhookWorker = new WebhookWorker({
        db,
        audit,
        allowPrivate,
        retentionDays: config.webhookRetentionDays,
      });
      webhookWorker.start();
      closers.push(() => void webhookWorker.stop());
      appLibrary?.attachDevices({
        leases,
        gateway,
        creatorOf: (sessionId, orgId) => sessions.creatorOf(sessionId, orgId),
      });
      closers.push(() => {
        leases.stopSweep();
        cleanup.stop();
        sessions.stop();
        sdkLeases.stop();
        void relay.close();
        void automation.close();
        void networkTunnels.close();
        void gateway.close();
      });
      v1Wired(true);
      log.info('Node protocol v1 gateway listening on /ws/nodes');
    } catch (err: any) {
      log.warn('Node protocol v1 gateway not started: ' + err.message);
    }
  }

  // ── Reservations (/xenon/api/reservation, plugin-compatible) and their expiry sweep ───
  try {
    const { LeaseService: ReservationLeases } = await import('./lease/LeaseService');
    const { ReservationManager } = await import('./reservation/ReservationManager');
    const { createReservationRouter } = await import('./routers/reservation.router');
    const prisma: any = getDbClient();
    const reservationManager = new ReservationManager(
      new ReservationLeases(prisma as any, { bookingQuietMs }),
      prisma,
      undefined,
      audit,
    );
    reservationManager.startSweep();
    closers.push(() => reservationManager.stopSweep());
    app.use('/xenon/api/reservation', createReservationRouter(reservationManager, visibility));

    // Bookings (XEN-132): mounted only once their sweep runs, or slots would be accepted and
    // never start. An active booking's cancel gives its reservation back by lease id.
    try {
      const { BookingService } = await import('./booking/BookingService');
      const { BookingSweeper } = await import('./booking/BookingSweeper');
      const { makeV1BookingRouter } = await import('./routers/v1-booking.router');
      const bookingSweeper = new BookingSweeper({
        db: prisma,
        leases: new ReservationLeases(prisma, { bookingQuietMs }),
        audit,
      });
      bookingSweeper.start();
      closers.push(() => bookingSweeper.stop());
      app.use(
        '/xenon/api/v1/bookings',
        makeV1BookingRouter(
          new BookingService({
            db: prisma,
            visibility,
            audit,
            quietMs: bookingQuietMs,
            releaseLease: (orgId, leaseId, actor) =>
              reservationManager.releaseLease(orgId, leaseId, actor),
          }),
        ),
      );
    } catch (err: any) {
      log.warn('Bookings not available (routes and sweep): ' + err.message);
    }
  } catch (err: any) {
    log.warn('Reservation routes and bookings not mounted: ' + err.message);
  }

  // Last of the upgrade listeners, on every listener: an upgrade no channel claimed is refused at
  // once, and a claimed one that never answers is dropped (the Socket.io engine used to close
  // unclaimed upgrades). Registered here, after every channel, whatever loaded.
  refuseUnclaimedUpgrades(server);
  const tlsListener = nodeTlsServers.get(server);
  if (tlsListener) refuseUnclaimedUpgrades(tlsListener as unknown as http.Server);

  return Object.assign(server, {
    recoverOrphanedSessions: async (): Promise<number> => {
      const { SessionHistory } = await import('./session/SessionHistory');
      let history = sessionHistoryForRecovery;
      if (!history) {
        // The recovered sessions' test cases are settled even when the v1 path did not load.
        const { TestCaseService } = await import('./testcases/TestCaseService');
        const db = getDbClient();
        history = new SessionHistory(db, { testCases: new TestCaseService({ db }) });
        history.audit = audit;
      }
      return history.recoverOrphans();
    },
  });
}
