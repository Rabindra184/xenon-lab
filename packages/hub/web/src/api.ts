/* REST client for the Xenon dashboard.
   Wraps `/xenon/api/*` calls with the credential of the current sign-in (session cookie plus an
   in-memory CSRF token, or a pasted API key) and exposes a tiny `useResource` hook for React data
   fetching. The pure rules live in auth.ts.

   Shape adapters normalise backend responses to the flatter shape the
   screens expect (see types.ts). */

import type { PoolBody, PoolMember } from './poolModel';
import type { NetworkTunnel } from './tunnelModel';
import type { SdkLeaseSummary } from './agentLeaseModel';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  authHeaders,
  classifyFailure,
  errorMessage,
  needsStreamToken,
  parseJson,
  withMediaQuery,
  type AuthMode,
  type AuthState,
  type FailureKind,
} from './auth';
import type {
  AppRecord,
  RecordingFile,
  V1Session,
  DashboardBuild,
  DashboardDevice,
  DashboardNode,
  DeviceHealth,
  HostHealth,
  NextBooking,
  NodeStatus,
  Platform,
  Reservation,
  Session,
  TestPage,
  SessionTestCase,
} from './types';
import {
  buildOfRun,
  runSessionOf,
  sessionOfRun,
  type BuildSummary,
  type RawRunSession,
  type RunCounts,
  type RunSession,
} from './runModel';
import type { BuildComparison } from './testInsightsModel';
export type { BuildDevice, BuildSummary, RunCounts, RunSession } from './runModel';
import type { Booking } from './bookingModel';

const API_BASE = '/xenon/api';
const API_KEY_STORAGE_KEY = 'xenon.apiKey';
const POLL_INTERVAL_MS = 5000;

// ───────── Stored API key (key sign-in only) ─────────
export function getApiKey(): string | null {
  try {
    return localStorage.getItem(API_KEY_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

export function setApiKey(key: string | null | undefined): void {
  try {
    if (key) localStorage.setItem(API_KEY_STORAGE_KEY, key);
    else localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    /* no-op in private mode */
  }
}

// ───────── Current sign-in ─────────
export interface OrgSummary {
  id: string;
  name: string;
  role?: string;
  slug?: string;
}

/** `GET /xenon/api/v1/me`. */
export interface Me {
  actor: { type: 'user' | 'service_account' | 'bootstrap'; id: string };
  email?: string;
  organization: OrgSummary;
  organizations: OrgSummary[];
  role: string;
  permissions: string[];
  csrfToken?: string;
}

let auth: AuthState = {
  mode: getApiKey() ? 'key' : 'cookie',
  apiKey: getApiKey(),
  csrfToken: null,
};
let currentMe: Me | null = null;

export const authState = (): AuthState => auth;
export const authMode = (): AuthMode => auth.mode;
export const currentUser = (): Me | null => currentMe;

/** Called by LoginGate once `/me` has answered; the CSRF token stays in memory only. */
export function setSignedIn(me: Me, mode: AuthMode): void {
  currentMe = me;
  auth = {
    mode,
    apiKey: mode === 'key' ? getApiKey() : null,
    csrfToken: mode === 'cookie' ? (me.csrfToken ?? null) : null,
  };
  // A cookie session never keeps a secret in localStorage.
  if (mode === 'cookie') setApiKey(null);
}

/** Switches the transport to a pasted key (before it is verified). */
export function setKeyTransport(key: string | null): void {
  setApiKey(key);
  auth = { mode: key ? 'key' : 'cookie', apiKey: key, csrfToken: null };
}

// Event name the LoginGate listens for to return to the sign-in form when the credential is no
// longer accepted (a 401 from REST or the live events). Only a 401 fires it, never a 403.
export const UNAUTH_EVENT = 'xenon:unauthorized';
/** The Hub says this caller's role, team or scopes changed: read who it is again. */
export const ACCESS_CHANGED_EVENT = 'xenon:access-changed';

export function clearApiKeyAndSignalUnauth(): void {
  if (auth.mode === 'key') setApiKey(null);
  try {
    window.dispatchEvent(new Event(UNAUTH_EVENT));
  } catch {
    /* ssr */
  }
}

export interface ApiError extends Error {
  status?: number;
  kind?: FailureKind;
  /** The permission the Hub named in a 403, e.g. `devices:control`. */
  permission?: string;
  /** The Hub's `error` field, e.g. `mfa_challenge_expired`. */
  code?: string;
  /** The Hub's `message` sentence, when it sent one beside the code. */
  detail?: string;
  /** The Node did not answer in time but may have acted (a 504's `outcomeUnknown`). */
  outcomeUnknown?: boolean;
}

export interface ApiFetchOptions extends RequestInit {
  /** Leave a 401 to the caller instead of returning to the sign-in form (sign-in endpoints). */
  quietUnauthorized?: boolean;
}

/** `fetch` against the Hub with the current credential. Returns the raw response. */
export function hubFetch(path: string, opts: RequestInit = {}): Promise<Response> {
  const headers = authHeaders(
    auth,
    opts.method,
    (opts.headers as Record<string, string> | undefined) ?? {},
  );
  return fetch(`${API_BASE}${path}`, { credentials: 'same-origin', ...opts, headers });
}

/**
 * `fetch` against the Hub's WebDriver endpoint (`/wd/hub`) with the current credential: the
 * cookie and CSRF token, or the key. The live inspector's Appium session goes through it
 * (docs/adr/0042).
 */
export function wdFetch(path: string, opts: RequestInit = {}): Promise<Response> {
  const headers = authHeaders(auth, opts.method, {
    'Content-Type': 'application/json',
    ...((opts.headers as Record<string, string> | undefined) ?? {}),
  });
  return fetch(`/wd/hub${path}`, { credentials: 'same-origin', ...opts, headers });
}

/** Throws an `ApiError` for a failed response; a 401 also signals the sign-in form. */
export async function failureOf(res: Response, quietUnauthorized = false): Promise<ApiError> {
  const raw = await res.text().catch(() => '');
  const body = parseJson(raw);
  const err: ApiError = new Error(errorMessage(res.status, res.statusText, raw));
  err.status = res.status;
  err.kind = classifyFailure(res.status);
  const permission = (body as { permission?: unknown } | null)?.permission;
  if (typeof permission === 'string') err.permission = permission;
  const code = (body as { error?: unknown } | null)?.error;
  if (typeof code === 'string') err.code = code;
  const detail = (body as { message?: unknown } | null)?.message;
  if (typeof detail === 'string' && detail) err.detail = detail;
  if ((body as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true) {
    err.outcomeUnknown = true;
  }
  if (err.kind === 'unauthenticated' && !quietUnauthorized) clearApiKeyAndSignalUnauth();
  return err;
}

export async function apiFetch<T = unknown>(path: string, opts: ApiFetchOptions = {}): Promise<T> {
  const { quietUnauthorized, ...init } = opts;
  const res = await hubFetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...((init.headers as Record<string, string> | undefined) || {}),
    },
  });
  if (!res.ok) throw await failureOf(res, quietUnauthorized);
  // 204 and other empty bodies (logout, deletes, password changes).
  const raw = await res.text();
  return (raw ? JSON.parse(raw) : undefined) as T;
}

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// ───────── Stream tokens (ADR-0015) ─────────
export type StreamTokenTarget = { target: 'screen'; udid: string };

export interface StreamTokenResult {
  token: string;
  expiresAt: string;
  target: StreamTokenTarget['target'];
  share: boolean;
  /** Share links only: `/xenon/#/watch/<token>`, absolute when the Hub knows its public URL. */
  url?: string;
}

/** A view-only token: one minute to open its viewer, or a share link with `ttlSeconds`. */
export const mintStreamToken = (
  target: StreamTokenTarget,
  share?: { ttlSeconds: number },
): Promise<StreamTokenResult> =>
  apiFetch<StreamTokenResult>(
    '/v1/stream-tokens',
    jsonBody('POST', share ? { ...target, share: true, ttlSeconds: share.ttlSeconds } : target),
  );

/** A time-limited, view-only link to one device's screen, for anyone (no account needed). */
export async function createShareLink(
  udid: string,
  ttlSeconds: number,
): Promise<StreamTokenResult> {
  const link = await mintStreamToken({ target: 'screen', udid }, { ttlSeconds });
  // A relative link (no XENON_PUBLIC_URL) is completed with the address this dashboard is on.
  if (link.url && link.url.startsWith('/')) link.url = `${window.location.origin}${link.url}`;
  return link;
}

/**
 * A URL an `<img>`/`<video>` loads by itself. Never a key: a cookie session sends its cookie;
 * key sign-in gets a fresh view-only token for `target`, good for one minute to start loading.
 */
export async function mediaUrl(path: string, target: StreamTokenTarget): Promise<string> {
  const token = needsStreamToken(auth) ? (await mintStreamToken(target)).token : null;
  return withMediaQuery(`${API_BASE}${path}`, { token });
}

/** `mediaUrl` for an element's `src`: null while a token is being minted (or if that failed). */
export function useMediaUrl(path: string, target: StreamTokenTarget): string | null {
  const [url, setUrl] = useState<string | null>(() =>
    needsStreamToken(auth) ? null : `${API_BASE}${path}`,
  );
  const key = JSON.stringify(target);
  useEffect(() => {
    if (!needsStreamToken(auth)) {
      setUrl(`${API_BASE}${path}`);
      return;
    }
    let live = true;
    setUrl(null);
    mediaUrl(path, target).then(
      (u) => live && setUrl(u),
      () => live && setUrl(null),
    );
    return () => {
      live = false;
    };
    // `key` stands for `target`.
  }, [path, key]);
  return url;
}

// ───────── Sign-in endpoints ─────────
export interface LoginResult {
  user: { id: string; email: string; name: string | null };
  organizations: OrgSummary[];
  csrfToken: string;
  /** Only after enrolling a second factor at sign-in: shown once (ADR-0052). */
  recoveryCodes?: string[];
}

/** A right password that still needs a second step (ADR-0052): no session yet. */
export interface MfaChallenge {
  challenge: string;
  kind: 'verify' | 'enroll';
  expiresAt: string;
}

/** What `/auth/login` and `/auth/accept-invite` answer: a session, or a second step to take. */
export type FirstStepResult = LoginResult | { mfa: MfaChallenge };

export const needsSecondStep = (r: FirstStepResult): r is { mfa: MfaChallenge } => 'mfa' in r;

export interface MfaEnrollment {
  secret: string;
  otpauthUrl: string;
}

export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesLeft: number;
  required: boolean;
  requiredElsewhere: boolean;
  available: boolean;
}

export const loginSecondStep = (
  challenge: string,
  answer: { code: string } | { recoveryCode: string },
): Promise<LoginResult> =>
  apiFetch<LoginResult>('/v1/auth/login/mfa', {
    ...jsonBody('POST', { challenge, ...answer }),
    quietUnauthorized: true,
  });

export const loginEnrollSecret = (challenge: string): Promise<MfaEnrollment> =>
  apiFetch<MfaEnrollment>('/v1/auth/login/mfa/enroll', {
    ...jsonBody('POST', { challenge }),
    quietUnauthorized: true,
  });

export const fetchOwnMfa = (): Promise<MfaStatus> => apiFetch<MfaStatus>('/v1/auth/mfa');
export const beginMfaEnrollment = (password: string): Promise<MfaEnrollment> =>
  apiFetch<MfaEnrollment>('/v1/auth/mfa/enroll', jsonBody('POST', { password }));
export const confirmMfaEnrollment = (code: string): Promise<{ recoveryCodes: string[] }> =>
  apiFetch<{ recoveryCodes: string[] }>('/v1/auth/mfa/confirm', jsonBody('POST', { code }));
export const regenerateRecoveryCodes = (code: string): Promise<{ recoveryCodes: string[] }> =>
  apiFetch<{ recoveryCodes: string[] }>('/v1/auth/mfa/recovery-codes', jsonBody('POST', { code }));
export const disableMfa = (
  password: string,
  answer: { code: string } | { recoveryCode: string },
): Promise<void> =>
  apiFetch<void>('/v1/auth/mfa/disable', jsonBody('POST', { password, ...answer }));
export const resetMemberMfa = (userId: string): Promise<{ removed: boolean }> =>
  apiFetch<{ removed: boolean }>(`/v1/members/${encodeURIComponent(userId)}/mfa`, {
    method: 'DELETE',
  });

export interface IpAllowlistEntry {
  cidr: string;
  label?: string;
}

export interface SecuritySettings {
  mfaRequired: boolean;
  mfaAvailable: boolean;
  /** ADR-0053: only these addresses may act as the organisation's principals while on. */
  ipAllowlistEnabled: boolean;
  ipAllowlist: IpAllowlistEntry[];
  /** The caller's address as the Hub sees it. */
  yourAddress: string;
  updatedAt: string | null;
}

export interface SecuritySettingsPatch {
  mfaRequired?: boolean;
  ipAllowlistEnabled?: boolean;
  ipAllowlist?: IpAllowlistEntry[];
}
export const fetchSecuritySettings = (): Promise<SecuritySettings> =>
  apiFetch<SecuritySettings>('/v1/security/settings');
export const saveSecuritySettings = (patch: SecuritySettingsPatch): Promise<SecuritySettings> =>
  apiFetch<SecuritySettings>('/v1/security/settings', jsonBody('PUT', patch));

export const fetchMe = (): Promise<Me> => apiFetch<Me>('/v1/me', { quietUnauthorized: true });

export const login = (email: string, password: string): Promise<FirstStepResult> =>
  apiFetch<FirstStepResult>('/v1/auth/login', {
    ...jsonBody('POST', { email, password }),
    quietUnauthorized: true,
  });

/** What the sign-in page may offer (public). */
export const fetchAuthOptions = (): Promise<{ passwordResetByEmail: boolean }> =>
  apiFetch<{ passwordResetByEmail: boolean }>('/v1/auth/options', { quietUnauthorized: true });

/** Whether an organisation (by slug) signs in with Microsoft Entra (public). */
export interface SsoOptions {
  enabled: boolean;
  /** Set when enabled: `entra`, or `oidc` for any OpenID Connect provider (ADR-0054). */
  provider?: 'entra' | 'oidc';
  /** What the sign-in button names: "Microsoft", or the admin's name for the provider. */
  label?: string;
}

export const fetchSsoOptions = (org: string): Promise<SsoOptions> =>
  apiFetch<SsoOptions>(`/v1/auth/sso/options?org=${encodeURIComponent(org)}`, {
    quietUnauthorized: true,
  });

/** Ask for a reset link by email; the answer is the same whether the address has an account. */
export const forgotPassword = (email: string): Promise<{ message: string }> =>
  apiFetch<{ message: string }>('/v1/auth/forgot-password', {
    ...jsonBody('POST', { email }),
    quietUnauthorized: true,
  });

export const logout = (): Promise<void> =>
  apiFetch<void>('/v1/auth/logout', { method: 'POST', quietUnauthorized: true });

export const changePassword = (current: string, next: string): Promise<void> =>
  apiFetch<void>('/v1/auth/password', jsonBody('POST', { current, next }));

export interface TokenInfo {
  purpose: 'invite' | 'password_reset';
  email: string;
  organization: { id: string; name: string } | null;
}

export const peekToken = (token: string): Promise<TokenInfo> =>
  apiFetch<TokenInfo>('/v1/auth/token', {
    ...jsonBody('POST', { token }),
    quietUnauthorized: true,
  });

export const acceptInvite = (
  token: string,
  password: string,
  name?: string,
): Promise<FirstStepResult> =>
  apiFetch<FirstStepResult>('/v1/auth/accept-invite', {
    ...jsonBody('POST', { token, password, ...(name ? { name } : {}) }),
    quietUnauthorized: true,
  });

export const resetPassword = (token: string, password: string): Promise<void> =>
  apiFetch<void>('/v1/auth/reset-password', {
    ...jsonBody('POST', { token, password }),
    quietUnauthorized: true,
  });

export const switchOrganization = (orgId: string): Promise<Me> =>
  apiFetch<Me>('/v1/session/organization', jsonBody('POST', { orgId }));

// ───────── Identity management ─────────
export interface ApiKeyRecord {
  id: string;
  orgId: string;
  owner: { type: 'user' | 'service_account'; id: string };
  name: string;
  prefix: string;
  scopes: string[] | 'all';
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt?: string;
  /** The one team the key is limited to (ADR-0038), or null. */
  teamId?: string | null;
}

export interface CreatedKey {
  /** The whole key: shown once, never stored. */
  key: string;
  record: ApiKeyRecord;
}

export const fetchApiKeys = (): Promise<ApiKeyRecord[]> =>
  apiFetch<{ keys: ApiKeyRecord[] }>('/v1/api-keys').then((r) => r.keys ?? []);

export const createApiKey = (body: {
  name: string;
  scopes: 'all' | string[];
  expiresAt?: string;
  serviceAccountId?: string;
  teamId?: string;
}): Promise<CreatedKey> => apiFetch<CreatedKey>('/v1/api-keys', jsonBody('POST', body));

// ── Teams (ADR-0038) ───
export interface TeamMemberRef {
  type: 'user' | 'service_account';
  id: string;
}

export interface Team {
  id: string;
  name: string;
  description: string | null;
  members: TeamMemberRef[];
  /** Pools that list the team: their devices are the team's. */
  pools: string[];
  /** Most devices the team may hold at once (ADR-0046); null is unlimited. */
  maxDevices: number | null;
  /** Devices the team holds now. */
  inUse: number;
  createdAt: string;
  updatedAt: string;
}

// ───────── Agent and SDK leases (ADR-0030) ─────────
export const fetchSdkLeases = (): Promise<SdkLeaseSummary[]> =>
  apiFetch<{ leases: SdkLeaseSummary[] }>('/v1/sdk/leases').then((r) => r.leases ?? []);

/**
 * Save the organisation's Nodes' capture CA certificates (`xenon-capture-ca.pem`), for a debug
 * build's network_security_config. Fetched with the current credential, then saved as a file.
 */
export async function downloadCaptureCa(): Promise<void> {
  const res = await hubFetch('/v1/network-capture/ca', {
    headers: { Accept: 'application/x-pem-file' },
  });
  if (!res.ok) throw await failureOf(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = 'xenon-capture-ca.pem';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ───────── Private-network tunnels (ADR-0025) ─────────
export const fetchTunnels = (): Promise<NetworkTunnel[]> =>
  apiFetch<{ tunnels: NetworkTunnel[] }>('/v1/network-tunnels').then((r) => r.tunnels ?? []);

export const createTunnel = (body: {
  name?: string;
  hosts: string[];
  expiresInMinutes?: number;
}): Promise<NetworkTunnel> =>
  apiFetch<NetworkTunnel>('/v1/network-tunnels', jsonBody('POST', body));

export const closeTunnel = (id: string): Promise<NetworkTunnel> =>
  apiFetch<NetworkTunnel>(`/v1/network-tunnels/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ───────── Device pools (ADR-0020) ─────────
export interface Pool {
  id: string;
  name: string;
  description: string | null;
  /** Udids, sorted. */
  devices: string[];
  members: { type: 'user' | 'service_account' | 'bootstrap' | 'team'; id: string }[];
  createdAt: string;
  updatedAt: string;
}

/** A pool refusal keeps the Hub's whole body: it names the clashing devices or members. */
export interface PoolError extends ApiError {
  body?: { error?: string; message?: string; devices?: string[]; members?: PoolMember[] };
}

async function poolRequest<T>(path: string, init: RequestInit): Promise<T> {
  const res = await hubFetch(path, {
    ...init,
    headers: { Accept: 'application/json', ...((init.headers as Record<string, string>) ?? {}) },
  });
  if (!res.ok) {
    const copy = res.clone();
    const err: PoolError = await failureOf(res);
    err.body = (await copy.json().catch(() => undefined)) as PoolError['body'];
    throw err;
  }
  const raw = await res.text();
  return (raw ? JSON.parse(raw) : undefined) as T;
}

export const fetchPools = (): Promise<Pool[]> =>
  apiFetch<{ pools: Pool[] }>('/v1/pools').then((r) => r.pools ?? []);

export const createPool = (body: PoolBody): Promise<Pool> =>
  poolRequest<Pool>('/v1/pools', jsonBody('POST', body));

export const updatePool = (id: string, body: Partial<PoolBody>): Promise<Pool> =>
  poolRequest<Pool>(`/v1/pools/${encodeURIComponent(id)}`, jsonBody('PATCH', body));

export const deletePool = (id: string): Promise<void> =>
  poolRequest<void>(`/v1/pools/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchTeams = (): Promise<Team[]> =>
  apiFetch<{ teams: Team[] }>('/v1/teams').then((r) => r.teams ?? []);

export const updateTeam = (
  id: string,
  body: { name?: string; description?: string | null; maxDevices?: number | null },
): Promise<Team> => apiFetch<Team>(`/v1/teams/${encodeURIComponent(id)}`, jsonBody('PATCH', body));

export const createTeam = (body: { name: string; description?: string }): Promise<Team> =>
  apiFetch<Team>('/v1/teams', jsonBody('POST', body));

export const deleteTeam = (id: string): Promise<void> =>
  apiFetch<void>(`/v1/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const addTeamMember = (id: string, member: TeamMemberRef): Promise<Team> =>
  apiFetch<Team>(`/v1/teams/${encodeURIComponent(id)}/members`, jsonBody('POST', member));

export const removeTeamMember = (id: string, member: TeamMemberRef): Promise<Team> =>
  apiFetch<Team>(
    `/v1/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(member.type)}/${encodeURIComponent(member.id)}`,
    { method: 'DELETE' },
  );

export const revokeApiKey = (id: string): Promise<void> =>
  apiFetch<void>(`/v1/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ───────── Agent sign-in (OAuth on /xenon/mcp, ADR-0045) ─────────
/** One of the caller's agent sign-ins; never a token. */
export interface OAuthGrant {
  id: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

/** What an agent's sign-in asks for, as the consent page shows it. */
export interface OAuthConsent {
  id: string;
  client: { id: string; name: string };
  redirectUri: string;
  redirectHost: string;
  scopes: string[];
  expiresAt: string;
}

export const fetchOAuthGrants = (): Promise<OAuthGrant[]> =>
  apiFetch<{ items: OAuthGrant[] }>('/v1/oauth/grants').then((r) => r.items ?? []);

export const revokeOAuthGrant = (id: string): Promise<void> =>
  apiFetch<void>(`/v1/oauth/grants/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchOAuthConsent = (id: string): Promise<OAuthConsent> =>
  apiFetch<OAuthConsent>(`/v1/oauth/consent/${encodeURIComponent(id)}`);

/** The answer is where the browser goes back to the agent. */
export const answerOAuthConsent = (id: string, allow: boolean): Promise<{ redirectTo: string }> =>
  apiFetch<{ redirectTo: string }>(`/v1/oauth/consent/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allow }),
  });

export interface Member {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  lastLoginAt: string | null;
  /** Keeps signing in with a password when SSO turns local passwords off. */
  breakGlass?: boolean;
}

/**
 * A one-time link: handed back to the admin, or (when the Hub emails links) sent to the person,
 * in which case there is no `url` here at all.
 */
export interface OneTimeLink {
  url?: string;
  /** True when the Hub emailed the link to `to`. */
  sent?: boolean;
  to?: string;
  expiresAt: string;
}

export const fetchMembers = (): Promise<Member[]> =>
  apiFetch<{ members: Member[] }>('/v1/members').then((r) => r.members ?? []);

export const inviteMember = (email: string, role: string): Promise<OneTimeLink> =>
  apiFetch<OneTimeLink>('/v1/members/invite', jsonBody('POST', { email, role }));

export const changeMemberRole = (userId: string, role: string): Promise<unknown> =>
  apiFetch(`/v1/members/${encodeURIComponent(userId)}`, jsonBody('PATCH', { role }));

export const removeMember = (userId: string): Promise<void> =>
  apiFetch<void>(`/v1/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });

export const memberResetLink = (userId: string): Promise<OneTimeLink> =>
  apiFetch<OneTimeLink>(`/v1/members/${encodeURIComponent(userId)}/reset-link`, {
    method: 'POST',
  });

// ───────── Audit log (ADR-0014) ─────────
export interface AuditRecord {
  id: string;
  orgId: string;
  occurredAt: string;
  actor: { type: string; id: string; keyId: string | null };
  action: string;
  target: { type: string; id: string } | null;
  outcome: 'success' | 'failure';
  reason: string | null;
  ip: string | null;
  detail: Record<string, string | number | boolean | null> | null;
}

export interface AuditFilter {
  action?: string;
  outcome?: '' | 'success' | 'failure';
  actorId?: string;
  /** ISO times; `to` is exclusive. */
  from?: string;
  to?: string;
}

const auditQuery = (f: AuditFilter, extra: Record<string, string> = {}): string => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...f, ...extra })) if (v) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
};

/** One page of the organisation's audit records, newest first. Needs `audit:read`. */
export const fetchAuditPage = (
  filter: AuditFilter,
  cursor?: string | null,
): Promise<{ events: AuditRecord[]; next: string | null }> =>
  apiFetch(`/v1/audit${auditQuery(filter, { limit: '100', ...(cursor ? { cursor } : {}) })}`);

/** Downloads the filtered records as NDJSON through the current credential (no key in a URL). */
export async function downloadAuditExport(filter: AuditFilter): Promise<void> {
  const res = await hubFetch(`/v1/audit/export${auditQuery(filter)}`, {
    headers: { Accept: 'application/x-ndjson' },
  });
  if (!res.ok) throw await failureOf(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `xenon-audit-${new Date().toISOString().slice(0, 10)}.ndjson`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export interface ServiceAccount {
  id: string;
  name: string;
  role: string;
  disabledAt: string | null;
  createdAt?: string;
}

export const fetchServiceAccounts = (): Promise<ServiceAccount[]> =>
  apiFetch<{ serviceAccounts: ServiceAccount[] }>('/v1/service-accounts').then(
    (r) => r.serviceAccounts ?? [],
  );

export const createServiceAccount = (name: string, role: string): Promise<ServiceAccount> =>
  apiFetch<{ serviceAccount: ServiceAccount }>(
    '/v1/service-accounts',
    jsonBody('POST', { name, role }),
  ).then((r) => r.serviceAccount);

export const updateServiceAccount = (
  id: string,
  change: { role?: string; disabled?: boolean },
): Promise<ServiceAccount> =>
  apiFetch<{ serviceAccount: ServiceAccount }>(
    `/v1/service-accounts/${encodeURIComponent(id)}`,
    jsonBody('PATCH', change),
  ).then((r) => r.serviceAccount);

// ───────── Shape adapters ─────────
/** One Node from GET /v1/nodes (the v1 path). */
interface RawV1Node {
  id: string;
  name: string;
  host?: string | null;
  hostPlatform?: string | null;
  agentVersion?: string | null;
  protocolVersion?: number | null;
  online: boolean;
  lastHeartbeatAt?: string | null;
  enrolledAt?: string | null;
  deviceCount?: number;
  devicesBusy?: number;
  drainedAt?: string | null;
  drainReason?: string | null;
  drained?: boolean;
  revokedAt?: string | null;
  /** The Hub's verdict (docs/adr/0023); absent from an older Hub. */
  status?: 'online' | 'degraded' | 'offline';
  degradedReasons?: string[];
  hostHealth?: HostHealth | null;
}

/** For an older Hub that sends no status: a connected Node this silent is degraded. */
const STALE_HEARTBEAT_SEC = 30;

const percentOf = (part?: number, whole?: number): number | null =>
  part != null && whole ? Math.round((part / whole) * 100) : null;

function adaptV1Node(raw: RawV1Node): DashboardNode {
  const last = raw.lastHeartbeatAt ? new Date(raw.lastHeartbeatAt).getTime() : 0;
  const ageSec = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : null;
  const status: NodeStatus = raw.status
    ? raw.status === 'online'
      ? 'healthy'
      : raw.status
    : !raw.online
      ? 'offline'
      : ageSec == null || ageSec > STALE_HEARTBEAT_SEC
        ? 'degraded'
        : 'healthy';
  const host = raw.hostHealth ?? null;
  return {
    id: raw.id,
    host: raw.name,
    region: null,
    heartbeat_age: ageSec ?? -1,
    device_count: raw.deviceCount ?? 0,
    devices_busy: raw.devicesBusy ?? null,
    uptime_hr: null,
    version: raw.agentVersion ?? null,
    // Load per CPU and memory in use, as percentages.
    cpu: percentOf(host?.load_1m, host?.cpu_count),
    mem:
      host?.memory_total_bytes != null && host.memory_available_bytes != null
        ? percentOf(host.memory_total_bytes - host.memory_available_bytes, host.memory_total_bytes)
        : null,
    status,
    connected_at: null,
    platform: raw.hostPlatform ?? null,
    drained_at: raw.drainedAt ?? null,
    drain_reason: raw.drainReason ?? null,
    drained: raw.drained ?? false,
    revoked_at: raw.revokedAt ?? null,
    protocol_version: raw.protocolVersion ?? null,
    enrolled_at: raw.enrolledAt ? new Date(raw.enrolledAt).getTime() : null,
    degraded_reasons: raw.degradedReasons ?? [],
    host_health: host,
  };
}

/** One device from GET /v1/devices (the v1 path). */
interface RawV1Device {
  id: string;
  udid: string;
  metadata?: Record<string, string> | null;
  name?: string | null;
  platform?: string | null;
  osVersion?: string | null;
  state: string;
  connectionState?: string | null;
  notReadyReason?: string | null;
  identityConflict?: boolean;
  nodeId?: string | null;
  nodeName?: string | null;
  nodeOnline?: boolean;
  tags?: string[] | null;
  batteryLevel?: number | null;
  thermalStatus?: string | null;
  model?: string | null;
  manufacturer?: string | null;
  deviceType?: 'real' | 'emulator' | 'simulator';
  health?: DeviceHealth | null;
  healthReportedAt?: string | null;
  healthWarnings?: string[];
  sessionId?: string | null;
  reservedBy?: string | null;
  reservedUntil?: string | null;
  nextBooking?: NextBooking | null;
}

/**
 * Buckets a device into the five statuses the filters and counts use. A device its Node cannot
 * reach or use is offline whatever its lifecycle; the card still shows both.
 */
function statusOfState(
  state: string,
  connection: string,
  identityConflict: boolean,
): DashboardDevice['status'] {
  if (connection !== 'CONNECTED') return 'offline';
  // Never granted while another Node also has the phone: counting it free would mislead.
  if (identityConflict && state === 'AVAILABLE') return 'blocked';
  switch (state) {
    case 'AVAILABLE':
      return 'free';
    case 'LEASED':
    case 'EXECUTING':
    case 'CLEANUP':
      return 'busy';
    case 'RESERVED':
      return 'reserved';
    case 'MAINTENANCE':
    case 'QUARANTINED':
      return 'blocked';
    default:
      return 'offline';
  }
}

function adaptV1Device(raw: RawV1Device): DashboardDevice {
  const platform = String(raw.platform ?? '').toLowerCase();
  const nodeOnline = raw.nodeOnline !== false;
  // The database says DISCONNECTED a moment after a Node drops; the live socket says it at once.
  const connection = nodeOnline ? (raw.connectionState ?? 'CONNECTED') : 'DISCONNECTED';
  return {
    id: raw.id,
    udid: raw.udid,
    name: raw.name || raw.udid,
    platform: (platform === 'ios' ? 'ios' : 'android') as Platform,
    version: raw.osVersion && raw.osVersion !== 'unknown' ? raw.osVersion : '',
    status: statusOfState(raw.state, connection, raw.identityConflict === true),
    state: raw.state,
    connection,
    not_ready_reason: raw.notReadyReason ?? null,
    identity_conflict: raw.identityConflict === true,
    node_id: raw.nodeId ?? null,
    node_host: raw.nodeName ?? null,
    battery: raw.batteryLevel ?? null,
    thermal: raw.thermalStatus ?? null,
    tags: raw.tags ?? [],
    metadata: raw.metadata ?? {},
    current_session: raw.sessionId ?? null,
    reserved_by: raw.reservedBy ?? null,
    reserved_until: raw.reservedUntil ?? null,
    next_booking: raw.nextBooking ?? null,
    model: raw.model ?? null,
    manufacturer: raw.manufacturer ?? null,
    device_type: raw.deviceType ?? 'real',
    health: raw.health ?? null,
    health_reported_at: raw.healthReportedAt ?? null,
    // A sample from before the device went away is history, not a current problem.
    health_warnings: connection === 'CONNECTED' ? (raw.healthWarnings ?? []) : [],
  };
}

interface RawReservation {
  udid: string;
  name?: string | null;
  platform?: string | null;
  version?: string | null;
  reservedBy: string;
  reservedByName?: string | null;
  reservedAt?: number | null;
  reservedUntil: number;
  reservationReason?: string | null;
  remainingMs?: number | null;
}

function adaptReservation(raw: RawReservation): Reservation {
  const platformStr = String(raw.platform ?? '').toLowerCase();
  const platform: Platform | null =
    platformStr === 'ios' ? 'ios' : platformStr === 'android' ? 'android' : null;
  const remainingMs = raw.remainingMs ?? Math.max(0, raw.reservedUntil - Date.now());
  return {
    udid: raw.udid,
    name: raw.name ?? raw.udid,
    platform,
    version: raw.version ?? null,
    reservedBy: raw.reservedBy,
    reservedByName: raw.reservedByName ?? null,
    // An older Hub does not say: the reservation then starts "now" as far as the page can tell.
    reservedAt: raw.reservedAt ?? Date.now(),
    reservedUntil: raw.reservedUntil,
    remainingMs,
    reservationReason: raw.reservationReason ?? null,
  };
}

/** An app of the v1 library (`/xenon/api/v1/apps`, XEN-111). */
interface RawAppRecord {
  id: string;
  name: string;
  platform: string;
  packageId: string;
  version: string | null;
  buildNumber: string | null;
  sizeBytes: number;
  sha256: string;
  signing?: AppRecord['signing'];
  buildTarget?: AppRecord['buildTarget'];
  createdAt: string;
  teamId?: string | null;
}

function adaptApp(raw: RawAppRecord): AppRecord {
  const platformStr = String(raw.platform ?? '').toLowerCase();
  const platform: Platform | null =
    platformStr === 'ios' ? 'ios' : platformStr === 'android' ? 'android' : null;
  return {
    id: raw.id,
    name: raw.name,
    platform,
    packageId: raw.packageId,
    version: raw.version ?? null,
    buildNumber: raw.buildNumber ?? null,
    size: raw.sizeBytes,
    sha256: raw.sha256,
    signing: raw.signing ?? null,
    buildTarget: raw.buildTarget === 'simulator' ? 'simulator' : 'device',
    createdAt: new Date(raw.createdAt).getTime(),
    teamId: raw.teamId ?? null,
  };
}

// ───────── Fetchers ─────────
export const fetchNodes = (): Promise<DashboardNode[]> =>
  apiFetch<RawV1Node[]>('/v1/nodes').then((r) => r.map(adaptV1Node));
export type NodeChange = 'drain' | 'undrain' | 'revoke' | 'restore';
/** Drain, undrain, revoke or restore one Node (docs/adr/0063). */
export const changeNode = (id: string, change: NodeChange, reason?: string): Promise<unknown> => {
  const path = `/v1/nodes/${encodeURIComponent(id)}`;
  if (change === 'undrain') return apiFetch(`${path}/drain`, { method: 'DELETE' });
  return apiFetch(`${path}/${change}`, jsonBody('POST', change === 'drain' ? { reason } : {}));
};
export const fetchDevices = (): Promise<DashboardDevice[]> =>
  apiFetch<RawV1Device[]>('/v1/devices').then((r) => r.map(adaptV1Device));

/** One change of a device's lifecycle or connection state (GET /v1/devices/:id/history). */
export interface DeviceHistoryEvent {
  id: string;
  at: string;
  kind: 'lifecycle' | 'connection';
  from: string | null;
  to: string;
  event: string | null;
  cause: string | null;
  actor: { type: string; id: string } | null;
  ref: string | null;
  reason: string | null;
}

export interface DeviceHistoryPage {
  events: DeviceHistoryEvent[];
  next: string | null;
}

/** A device's state history, newest first; pass `cursor` (a page's `next`) for older events. */
export const fetchDeviceHistory = (
  deviceId: string,
  options: { kind?: 'lifecycle' | 'connection'; cursor?: string; limit?: number } = {},
): Promise<DeviceHistoryPage> => {
  const q = new URLSearchParams();
  if (options.kind) q.set('kind', options.kind);
  if (options.cursor) q.set('cursor', options.cursor);
  if (options.limit) q.set('limit', String(options.limit));
  const qs = q.toString();
  return apiFetch<DeviceHistoryPage>(
    `/v1/devices/${encodeURIComponent(deviceId)}/history${qs ? `?${qs}` : ''}`,
  );
};
/** The newest `limit` sessions (`GET /v1/sessions`), narrowed to one status bucket if given. */
export const fetchSessions = (
  limit: number,
  status?: 'passed' | 'failed' | 'running',
): Promise<Session[]> =>
  apiFetch<{ sessions: RawRunSession[] }>(
    `/v1/sessions?limit=${limit}${status ? `&status=${status}` : ''}`,
  ).then((r) => r.sessions.map((s) => sessionOfRun(s)));
/** The `limit` most recently active builds (`GET /v1/builds`). */
export const fetchBuilds = (limit: number): Promise<DashboardBuild[]> =>
  apiFetch<{ builds: BuildSummary[] }>(`/v1/builds?limit=${limit}`).then((r) =>
    r.builds.map(buildOfRun),
  );
/** The organisation's v1 webhooks, for the sidebar count only (the screen reads adminApi). */
const fetchWebhookList = (): Promise<unknown[]> =>
  apiFetch<{ webhooks?: unknown[] }>('/v1/webhooks').then((r) => r.webhooks ?? []);

export const fetchReservations = (): Promise<Reservation[]> =>
  apiFetch<{ reservations: RawReservation[] }>('/reservation').then((r) =>
    (r.reservations ?? []).map(adaptReservation),
  );

export const fetchApps = (): Promise<AppRecord[]> =>
  apiFetch<{ items: RawAppRecord[] }>('/v1/apps?limit=200').then((r) => r.items.map(adaptApp));

// ───────── Sessions and recordings on v1 (ADR-0018) ─────────
export const fetchV1Sessions = (): Promise<V1Session[]> =>
  apiFetch<{ sessions: RawRunSession[] }>('/v1/sessions?limit=100').then((r) =>
    r.sessions.map(runSessionOf),
  );

// ───────── Session history (EXE-012, EXE-019) ─────────
export interface RunFilter {
  status?: 'passed' | 'failed' | 'running' | 'other';
  build?: string;
  tag?: string;
  /** One device, by udid. */
  device?: string;
  /** One failure category, exactly. */
  category?: string;
  /** Only recorded sessions. */
  recorded?: boolean;
  /** Only sessions over their performance limits. */
  overLimit?: boolean;
  q?: string;
  since?: string;
  /** Test runs (the Hub's default), kept manual sessions, or both. */
  origin?: 'test' | 'manual' | 'all';
}

export interface RunSummary {
  current: RunCounts & { medianDurationMs: number | null };
  previous: RunCounts | null;
  runningNow: number;
  /** Sessions per UTC day, oldest first; null for all time. */
  daily: { day: string; passed: number; failed: number }[] | null;
  /** The commonest failure categories of the failed sessions. */
  failureCategories: { category: string; count: number }[];
}

const runQuery = (filter: RunFilter, extra: Record<string, string> = {}): string => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...filter, ...extra })) if (v) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
};

export interface RunPage {
  sessions: RunSession[];
  next: { before: string; beforeId: string } | null;
}

export const fetchRunPage = (
  filter: RunFilter,
  cursor?: { before: string; beforeId: string } | null,
  limit = 50,
): Promise<RunPage> =>
  apiFetch<{ sessions: RawRunSession[]; nextBefore: string | null; nextBeforeId: string | null }>(
    `/v1/sessions${runQuery(filter, { limit: String(limit), ...(cursor ?? {}) })}`,
  ).then((r) => ({
    sessions: r.sessions.map(runSessionOf),
    next:
      r.nextBefore && r.nextBeforeId ? { before: r.nextBefore, beforeId: r.nextBeforeId } : null,
  }));

export const fetchRunSummary = (filter: RunFilter): Promise<RunSummary> =>
  apiFetch<RunSummary>(`/v1/sessions/summary${runQuery(filter)}`);

/** Every failed session the filter matches (up to the export limit). */
export const fetchFailedRuns = (
  filter: RunFilter,
): Promise<{ sessions: RunSession[]; truncated: boolean }> =>
  apiFetch<{ sessions: RawRunSession[]; truncated: boolean }>(
    `/v1/sessions/export${runQuery({ ...filter, status: 'failed' }, { format: 'json' })}`,
  ).then((r) => ({ sessions: r.sessions.map(runSessionOf), truncated: r.truncated }));

export const fetchV1Builds = (filter: { q?: string; since?: string }): Promise<BuildSummary[]> =>
  apiFetch<{ builds: BuildSummary[] }>(
    `/v1/builds${runQuery(filter as RunFilter, { limit: '200' })}`,
  ).then((r) => r.builds);

export interface BuildPage {
  builds: BuildSummary[];
  nextBefore: string | null;
  nextBeforeName: string | null;
}

/** A page of every build whose name holds `q`, most recently active first. */
export const fetchBuildPage = (
  q: string,
  after: Pick<BuildPage, 'nextBefore' | 'nextBeforeName'> | null,
  limit: number,
): Promise<BuildPage> => {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (q) qs.set('q', q);
  if (after?.nextBefore) qs.set('before', after.nextBefore);
  if (after?.nextBeforeName != null) qs.set('beforeName', after.nextBeforeName);
  return apiFetch<BuildPage>(`/v1/builds?${qs.toString()}`);
};

export const fetchV1Build = (name: string): Promise<BuildSummary> =>
  apiFetch<BuildSummary>(`/v1/builds/by-name?name=${encodeURIComponent(name)}`);

export const fetchBuildTests = (
  name: string,
  opts: { status?: string; q?: string; testCase?: string; cursor?: string | null; limit?: number },
): Promise<TestPage> => {
  const qs = new URLSearchParams({ name });
  if (opts.status) qs.set('status', opts.status);
  if (opts.q) qs.set('q', opts.q);
  if (opts.testCase !== undefined) qs.set('testCase', opts.testCase);
  if (opts.cursor) qs.set('cursor', opts.cursor);
  if (opts.limit) qs.set('limit', String(opts.limit));
  return apiFetch<TestPage>(`/v1/builds/test-cases?${qs.toString()}`);
};

/** The tests changed since the cursor was given: the list is read again from the start. */
export const testsChanged = (err: unknown): boolean =>
  (err as ApiError | null)?.status === 409 && (err as ApiError).code === 'tests_changed';

/** What changed in a build's tests since another build (docs/adr/0064). */
export const fetchComparison = (
  name: string,
  baseline: string,
  opts: {
    change?: string | null;
    q?: string;
    cursor?: string | null;
    limit?: number;
    allowDifferentRepository?: boolean;
  },
): Promise<BuildComparison> => {
  const qs = new URLSearchParams({ name, baseline });
  if (opts.change) qs.set('change', opts.change);
  if (opts.q) qs.set('q', opts.q);
  if (opts.cursor) qs.set('cursor', opts.cursor);
  if (opts.limit) qs.set('limit', String(opts.limit));
  if (opts.allowDifferentRepository) qs.set('allowDifferentRepository', 'true');
  return apiFetch<BuildComparison>(`/v1/builds/comparison?${qs.toString()}`);
};

/** The results changed since the cursor was given: the comparison is read again from the start. */
export const comparisonChanged = (err: unknown): boolean =>
  (err as ApiError | null)?.status === 409 && (err as ApiError).code === 'comparison_changed';

export const fetchSessionTestCases = (sessionId: string): Promise<SessionTestCase[]> =>
  apiFetch<{ testCases: SessionTestCase[] }>(
    `/v1/sessions/${encodeURIComponent(sessionId)}/test-cases`,
  ).then((r) => r.testCases);

/**
 * Download the filtered sessions as a file. Fetched rather than navigated to, so a dashboard
 * signed in with a key sends it. Resolves with how many rows and whether the Hub cut the list.
 */
export async function downloadRuns(
  filter: RunFilter,
  format: 'csv' | 'json',
): Promise<{ truncated: boolean }> {
  const res = await hubFetch(`/v1/sessions/export${runQuery(filter, { format })}`);
  if (!res.ok) throw await failureOf(res);
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ??
    `sessions.${format}`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { truncated: res.headers.get('X-Xenon-Truncated') === 'true' };
}

/** Why a session failed (docs/adr/0036): its category and, when diagnosis is on, the likely cause. */
export const fetchSessionFailure = (sessionId: string): Promise<import('./types').SessionFailure> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/failure`);

/** A session's crashes and ANRs (docs/adr/0058). Without artifacts:read the Hub answers 403: none. */
export const fetchSessionCrashes = (sessionId: string): Promise<import('./types').SessionCrash[]> =>
  apiFetch<{ crashes: import('./types').SessionCrash[] }>(
    `/v1/sessions/${encodeURIComponent(sessionId)}/crashes`,
  ).then(
    (r) => r.crashes,
    (err) => {
      if ((err as { status?: number })?.status === 403) return [];
      throw err;
    },
  );

/** Build and save a session's bug report ZIP (docs/adr/0036). */
export async function downloadBugReport(
  sessionId: string,
  mode: 'full' | 'slice',
  windowSec = 60,
): Promise<void> {
  const query = mode === 'slice' ? `?mode=slice&windowSec=${windowSec}` : '?mode=full';
  const res = await hubFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/bug-report${query}`, {
    method: 'POST',
  });
  if (!res.ok) throw await failureOf(res);
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ??
    `bugreport-${sessionId}.zip`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

// ───────── Recording marks, bookmarks and proof bundles (docs/adr/0037) ─────────

export const fetchSessionRecording = (
  sessionId: string,
): Promise<import('./types').RecordingView> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/recording`);

export const fetchGroupRecordings = (
  groupId: string,
): Promise<{ groupId: string; members: (import('./types').RecordingView & { role: string })[] }> =>
  apiFetch(`/v1/session-groups/${encodeURIComponent(groupId)}/recordings`);

export const addRecordingMark = (
  sessionId: string,
  mark: Omit<import('./types').RecordingMark, 'id' | 'endAt' | 'createdBy'>,
): Promise<import('./types').RecordingMark> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/marks`, jsonBody('POST', mark));

export const clearRecordingMarks = (sessionId: string, at: string): Promise<{ cleared: number }> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/marks/clear`, jsonBody('POST', { at }));

export const addRecordingBookmark = (
  sessionId: string,
  bookmark: { at: string; label: string; note?: string },
): Promise<import('./types').RecordingBookmark> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/bookmarks`, jsonBody('POST', bookmark));

export const removeRecordingItem = (
  sessionId: string,
  what: 'marks' | 'bookmarks',
  id: string,
): Promise<void> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/${what}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });

/** Build and save a proof bundle of a session or a session group. */
export async function downloadProofBundle(
  target: { sessionId: string } | { groupId: string },
): Promise<void> {
  const path =
    'groupId' in target
      ? `/v1/session-groups/${encodeURIComponent(target.groupId)}/proof-bundle`
      : `/v1/sessions/${encodeURIComponent(target.sessionId)}/proof-bundle`;
  const res = await hubFetch(path, { method: 'POST' });
  if (!res.ok) throw await failureOf(res);
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'proof.zip';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Start or stop recording a running session's device (ADR-0048). */
export const setSessionRecording = (
  sessionId: string,
  what: 'start' | 'stop',
): Promise<{
  sessionId: string;
  state: 'started' | 'already_recording' | 'stopped' | 'not_recording';
}> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/recording/${what}`, { method: 'POST' });

/** Save one part (from 1) of a session's recording with its marks burned in (ADR-0048). */
export async function downloadBurnedRecording(sessionId: string, part: number): Promise<void> {
  const res = await hubFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/recording/burned?part=${part}`,
  );
  if (!res.ok) throw await failureOf(res);
  const name =
    /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ??
    'recording-marked.mp4';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** A session's recording files, oldest first: one per part. */
export const fetchSessionRecordings = (sessionId: string): Promise<RecordingFile[]> =>
  apiFetch<{ items: { id: string; name: string | null; sizeBytes: number | string }[] }>(
    `/v1/artifacts?kind=video&sessionId=${encodeURIComponent(sessionId)}`,
  ).then((r) =>
    r.items
      .map((a) => ({ id: a.id, name: a.name ?? 'recording.mp4', size: Number(a.sizeBytes) }))
      .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true })),
  );

// ───────── Appium session timeline and evidence (docs/adr/0026) ─────────

/** Every timeline entry of a session, oldest first (the route pages by sequence number). */
export async function fetchSessionTimeline(
  sessionId: string,
): Promise<import('./types').TimelineEntry[]> {
  const out: import('./types').TimelineEntry[] = [];
  let after: number | null = null;
  // A long session is read in pages; 10 pages cover the first 10 000 commands.
  for (let page = 0; page < 10; page++) {
    const query: string = after === null ? '?limit=1000' : `?limit=1000&after=${after}`;
    const r: { items: import('./types').TimelineEntry[]; next: number | null } = await apiFetch(
      `/v1/sessions/${encodeURIComponent(sessionId)}/commands${query}`,
    );
    out.push(...r.items);
    if (r.next === null) break;
    after = r.next;
  }
  return out;
}

/** CPU and memory across sessions, per day or per build (PERF-012, docs/adr/0035). */
export const fetchPerformanceTrends = (
  filter: RunFilter,
  opts: { by: 'day' | 'build'; app?: string; platform?: string },
): Promise<import('./types').PerformanceTrends> =>
  apiFetch(
    `/v1/sessions/performance-trends${runQuery(filter, {
      by: opts.by,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.platform ? { platform: opts.platform } : {}),
    })}`,
  );

/** A session's CPU and memory samples (docs/adr/0035), newer than `after` (epoch ms) if given. */
export const fetchSessionMetrics = (
  sessionId: string,
  after?: number,
): Promise<import('./types').SessionMetrics> =>
  apiFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/metrics${after === undefined ? '' : `?after=${after}`}`,
  );

/** A session's stored files of one kind (`screenshot`, `device_log`), oldest first. */
export const fetchSessionArtifacts = (
  sessionId: string,
  kind: 'screenshot' | 'device_log' | 'network_capture',
): Promise<import('./types').SessionArtifact[]> =>
  apiFetch<{
    items: { id: string; name: string | null; sizeBytes: number | string; createdAt: string }[];
  }>(`/v1/artifacts?kind=${kind}&sessionId=${encodeURIComponent(sessionId)}`).then((r) =>
    r.items
      .map((a) => ({
        id: a.id,
        name: a.name ?? a.id,
        size: Number(a.sizeBytes),
        createdAt: Date.parse(a.createdAt),
      }))
      .sort((x, y) => x.createdAt - y.createdAt),
  );

/**
 * A network capture's HAR, read through the Hub (docs/adr/0034): the store's signed URLs are not
 * readable from a page. Needs `devices:control`; 413 over 50 MiB.
 */
/** A device log's end as the Hub reads it: the text, the whole log's size, and where it starts. */
export interface DeviceLogTail {
  text: string;
  size: number;
  from: number;
}

export async function fetchDeviceLog(id: string): Promise<DeviceLogTail> {
  const res = await hubFetch(`/v1/artifacts/${encodeURIComponent(id)}/log`, {
    headers: { Accept: 'text/plain' },
  });
  if (!res.ok) throw await failureOf(res);
  return {
    text: await res.text(),
    size: Number(res.headers.get('X-Xenon-Log-Size') ?? 0),
    from: Number(res.headers.get('X-Xenon-Log-From') ?? 0),
  };
}

export const fetchHar = (id: string): Promise<unknown> =>
  apiFetch<unknown>(`/v1/artifacts/${encodeURIComponent(id)}/har`);

/** A short-lived signed link to an artifact's bytes in storage. */
export const artifactDownloadUrl = (id: string): Promise<string> =>
  apiFetch<{ url: string }>(`/v1/artifacts/${encodeURIComponent(id)}/download`).then((r) => r.url);

// ───────── Global sidebar counts ─────────
// Polls every 5s while the page is visible. Endpoints that 4xx/5xx silently become null so the
// sidebar stays stable; a single failed fetch never crashes the shell. Sessions and builds have
// no count here: their totals are the Overview's and the history pages' to read.
export interface SidebarCounts {
  [route: string]: number | null;
  devices: number | null;
  nodes: number | null;
  reservations: number | null;
  apps: number | null;
  webhooks: number | null;
}

const EMPTY_COUNTS: SidebarCounts = {
  devices: null,
  nodes: null,
  reservations: null,
  apps: null,
  webhooks: null,
};

async function countOf<T>(fetcher: () => Promise<T[]>): Promise<number | null> {
  try {
    return (await fetcher()).length;
  } catch {
    return null;
  }
}

export function useSidebarCounts(
  pollMs = POLL_INTERVAL_MS,
  /** False without `webhooks:manage`: the v1 webhook list would only answer 403. */
  webhookCount = true,
): SidebarCounts {
  const [counts, setCounts] = useState<SidebarCounts>(EMPTY_COUNTS);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [devices, nodes, reservations, apps, webhooks] = await Promise.all([
        countOf(fetchDevices),
        countOf(fetchNodes),
        countOf(fetchReservations),
        countOf(fetchApps),
        webhookCount ? countOf(fetchWebhookList) : Promise.resolve(null),
      ]);
      if (!cancelled) setCounts({ devices, nodes, reservations, apps, webhooks });
    };
    const stop = pollWhileVisible(load, pollMs);
    return () => {
      cancelled = true;
      stop();
    };
  }, [pollMs, webhookCount]);

  return counts;
}

// ───────── The lab's health, read once for the whole page ─────────
// The top bar's running and waiting counts and the bell's alerts come from one
// `/v1/lab/health` read every 30 s, shared by every component that asks.
export interface LabHealthState {
  health: LabHealth | null;
  error: Error | null;
}

const LAB_POLL_MS = 30_000;
let labState: LabHealthState = { health: null, error: null };
const labListeners = new Set<(s: LabHealthState) => void>();
let labStop: (() => void) | null = null;

async function loadLabHealth(): Promise<void> {
  try {
    labState = { health: await fetchLabHealth(), error: null };
  } catch (err) {
    // Keeps the last health it had: one failed read does not blank the counts.
    labState = { ...labState, error: err instanceof Error ? err : new Error(String(err)) };
  }
  labListeners.forEach((l) => l(labState));
}

export function useLabHealth(): LabHealthState {
  const [state, setState] = useState<LabHealthState>(labState);
  useEffect(() => {
    labListeners.add(setState);
    setState(labState);
    if (!labStop) labStop = pollWhileVisible(loadLabHealth, LAB_POLL_MS);
    return () => {
      labListeners.delete(setState);
      if (labListeners.size === 0 && labStop) {
        labStop();
        labStop = null;
      }
    };
  }, []);
  return state;
}

// ───────── Mutations ─────────
export const reserveDevice = (
  udid: string,
  body: { reservedBy: string; duration: number; reason?: string | null },
): Promise<void> =>
  apiFetch(`/reservation/${encodeURIComponent(udid)}/reserve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(() => undefined);

// ───────── Bookings (XEN-132): a device for a future slot ─────────
export const fetchBookings = (
  from: number,
  to: number,
  opts: { deviceId?: string; mine?: boolean } = {},
): Promise<Booking[]> => {
  const q = new URLSearchParams({ from: String(from), to: String(to) });
  if (opts.deviceId) q.set('deviceId', opts.deviceId);
  if (opts.mine) q.set('mine', 'true');
  return apiFetch<{ bookings: Booking[] }>(`/v1/bookings?${q}`).then((r) => r.bookings ?? []);
};

export const createBooking = (body: {
  deviceId: string;
  startsAt: number;
  endsAt: number;
  note?: string;
}): Promise<{ booking: Booking; warnings: string[] }> =>
  apiFetch('/v1/bookings', jsonBody('POST', body));

export const cancelBooking = (id: string): Promise<Booking> =>
  apiFetch<{ booking: Booking }>(`/v1/bookings/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }).then((r) => r.booking);

export const releaseReservation = (udid: string): Promise<void> =>
  apiFetch(`/reservation/${encodeURIComponent(udid)}/release`, {
    method: 'POST',
  }).then(() => undefined);

/** Maintenance by `Device.id`. 409 while the device is leased or reserved. */
export const blockDevice = (id: string, reason?: string): Promise<void> =>
  apiFetch(`/v1/devices/${encodeURIComponent(id)}/block`, jsonBody('POST', { reason })).then(
    () => undefined,
  );

export const unblockDevice = (id: string): Promise<void> =>
  apiFetch(`/v1/devices/${encodeURIComponent(id)}/unblock`, jsonBody('POST', {})).then(
    () => undefined,
  );

/** Mark a device faulty with a reason; 409 while it is leased, executing or reserved. */
export const quarantineDevice = (id: string, reason: string): Promise<void> =>
  apiFetch(`/v1/devices/${encodeURIComponent(id)}/quarantine`, jsonBody('POST', { reason })).then(
    () => undefined,
  );

export const unquarantineDevice = (id: string): Promise<void> =>
  apiFetch(`/v1/devices/${encodeURIComponent(id)}/unquarantine`, jsonBody('POST', {})).then(
    () => undefined,
  );

/** Replace the metadata people keep on a device; answers what is now stored. */
export const replaceDeviceMetadata = (
  id: string,
  metadata: Record<string, string>,
): Promise<Record<string, string>> =>
  apiFetch<{ metadata: Record<string, string> }>(
    `/v1/devices/${encodeURIComponent(id)}/metadata`,
    jsonBody('PUT', { metadata }),
  ).then((r) => r.metadata);

export const fetchDeviceTags = (id: string): Promise<string[]> =>
  apiFetch<{ tags: string[] }>(`/v1/devices/${encodeURIComponent(id)}/tags`).then(
    (r) => r.tags ?? [],
  );

/** Replaces the device's tags with `tags` (the route does not merge). */
export const setDeviceTags = (id: string, tags: string[]): Promise<void> =>
  apiFetch(`/v1/devices/${encodeURIComponent(id)}/tags`, jsonBody('PUT', { tags })).then(
    () => undefined,
  );

/**
 * Ends a running v1 session and records it as failed. Only its creator (or an organisation admin)
 * may: another actor's session is 403, an unknown one 404.
 */
export const terminateSession = (id: string): Promise<void> =>
  apiFetch(
    `/v1/sessions/${encodeURIComponent(id)}?result=failed&reason=terminated_from_dashboard`,
    { method: 'DELETE' },
  ).then(() => undefined);

/** What the dashboard can do with a library app on a device a session holds (XEN-111). */
export type AppDeviceAction = 'install' | 'uninstall' | 'launch' | 'terminate';

/** Runs `action` for a library app on the device `sessionId` holds; only its creator may. */
export const appAction = (
  appId: string,
  action: AppDeviceAction,
  sessionId: string,
): Promise<void> =>
  apiFetch(`/v1/apps/${encodeURIComponent(appId)}/${action}`, jsonBody('POST', { sessionId })).then(
    () => undefined,
  );

export const deleteApp = (id: string): Promise<void> =>
  apiFetch(`/v1/apps/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

/** Hex SHA-256 of a file. `crypto.subtle` exists only on HTTPS pages and localhost. */
async function sha256Hex(file: File): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Uploading needs the dashboard over HTTPS (or on localhost).');
  }
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Upload an APK or IPA to the v1 library: the browser hashes it, PUTs it straight to object
 * storage through a presigned URL (the bucket must allow the dashboard's origin, CORS), and the
 * Hub then reads the app's identity from the stored file. The same bytes again are not re-sent.
 */
export async function uploadApp(file: File, teamId?: string): Promise<AppRecord> {
  const sha256 = await sha256Hex(file);
  const team = teamId ? { teamId } : {};
  const started = await apiFetch<
    | { app: RawAppRecord; upload: null }
    | {
        uploadId: string;
        upload: { url: string; method: 'PUT'; headers: Record<string, string> };
      }
  >(
    '/v1/apps/uploads',
    jsonBody('POST', { fileName: file.name, sizeBytes: file.size, sha256, ...team }),
  );
  if (started.upload === null) return adaptApp((started as { app: RawAppRecord }).app);
  const { uploadId, upload } = started as { uploadId: string; upload: any };
  let put: Response;
  try {
    // Exactly the signed headers; the browser adds Content-Length from the file.
    put = await fetch(upload.url, { method: upload.method, headers: upload.headers, body: file });
  } catch {
    throw new Error('Upload failed: object storage could not be reached (check its CORS rules).');
  }
  if (!put.ok) throw new Error(`Upload failed: object storage answered ${put.status}`);
  const done = await apiFetch<{ app: RawAppRecord }>(
    `/v1/apps/uploads/${encodeURIComponent(uploadId)}/complete`,
    { method: 'POST' },
  );
  return adaptApp(done.app);
}

/** A short-lived signed link to the app's file. */
export const appDownloadUrl = (id: string): Promise<string> =>
  apiFetch<{ url: string }>(`/v1/apps/${encodeURIComponent(id)}/download`).then((r) => r.url);

// ───────── Hook: useResource(fn, opts) ─────────
// Polls on interval, exposes { data, loading, error, refetch }.
// Falls back to [] on error so screens don't crash.

export interface UseResourceOptions<T> {
  pollMs?: number;
  enabled?: boolean;
  initial?: T[];
}

export interface UseResourceResult<T> {
  data: T[];
  loading: boolean;
  error: Error | null;
  refetch: () => void;
}

/** Window event that makes every `useResource` reload now (the top bar's Refresh button). */
export const REFRESH_EVENT = 'xenon:refresh';
export const refreshAll = (): void => {
  window.dispatchEvent(new Event(REFRESH_EVENT));
};

/**
 * Calls `load` now, every `pollMs` while the page is visible (nothing while the tab is hidden),
 * once when it becomes visible again, and on Refresh. Returns the function that stops it.
 */
export function pollWhileVisible(load: () => unknown, pollMs: number): () => void {
  const hidden = () => typeof document !== 'undefined' && document.hidden;
  const onVisible = () => {
    if (!hidden()) void load();
  };
  void load();
  window.addEventListener(REFRESH_EVENT, load as () => void);
  document.addEventListener('visibilitychange', onVisible);
  const t = pollMs > 0 ? setInterval(onVisible, pollMs) : undefined;
  return () => {
    window.removeEventListener(REFRESH_EVENT, load as () => void);
    document.removeEventListener('visibilitychange', onVisible);
    if (t) clearInterval(t);
  };
}

export function useResource<T>(
  fn: () => Promise<T[]>,
  { pollMs = POLL_INTERVAL_MS, enabled = true, initial = [] as T[] }: UseResourceOptions<T> = {},
): UseResourceResult<T> {
  const [data, setData] = useState<T[]>(initial);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<Error | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const result = await fnRef.current();
      setData(result);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    return pollWhileVisible(load, pollMs);
  }, [load, pollMs, enabled]);

  return { data, loading, error, refetch: load };
}

// ───────── Remote control (v1 path) ─────────
export interface FarmDevice {
  id: string;
  udid: string;
  name: string | null;
  platform: string | null;
  osVersion: string | null;
  /** Operational lifecycle state, e.g. AVAILABLE, LEASED, CLEANUP, MAINTENANCE. */
  state: string;
  stateReason: string | null;
  /** Whether the Node can reach and use the device: CONNECTED, NOT_READY or DISCONNECTED. */
  connectionState: string;
  connectionChangedAt: string | null;
  nodeName: string | null;
  nodeOnline: boolean;
  viewers: number;
  /** What the device's Node will attempt on it (ADR-0019); null when the Node is too old to say. */
  capabilities: string[] | null;
  /** real, emulator or simulator, as the Node reported it. */
  deviceType?: 'real' | 'emulator' | 'simulator';
}

/**
 * Whether the device's Node will attempt `capability` on it. When the Node does not say,
 * `fallback` decides, which is what the dashboard assumed before devices reported capabilities.
 */
export const deviceCan = (device: FarmDevice, capability: string, fallback: boolean): boolean =>
  device.capabilities ? device.capabilities.includes(capability) : fallback;

export const fetchFarmDevices = (): Promise<FarmDevice[]> => apiFetch<FarmDevice[]>('/v1/devices');

/**
 * Change settings of the device a session holds until its lease ends (ADR-0024); cleanup puts
 * every one back. `body` comes from `buildDeviceConfig` (`deviceConfigModel.ts`).
 */
export const configureSessionDevice = (
  sessionId: string,
  body: Record<string, unknown>,
): Promise<
  { applied?: string[]; orientation?: { requested: string; current: string } } & Record<
    string,
    unknown
  >
> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/device-config`, jsonBody('POST', body));

/** A held device's network profile or airplane mode (docs/adr/0032). */
export const changeSessionNetwork = (
  sessionId: string,
  body: Record<string, unknown>,
): Promise<import('./networkControlModel').NetworkAnswer> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/network`, jsonBody('POST', body));

export type ControlOutcome =
  | { ok: true; sessionId: string; expiresAt: string; manual: boolean }
  | { ok: false; reason: string };

/**
 * Lease one device for manual control. Gives up at once if it is in use. With `manual` (a person
 * signed in, `mayStartManual`) it is a manual session: no history unless the tester keeps it
 * (`keepSession`), deleted a grace period after it ends. Without, an ordinary session as before.
 */
export async function takeControl(
  udid: string,
  options: { manual: boolean },
): Promise<ControlOutcome> {
  const outcome = await apiFetch<any>('/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      capabilities: { 'appium:udid': udid, 'xenon:name': 'Manual control' },
      ttlMs: 120_000,
      queueTimeoutMs: 1_000,
      // Only asked for when the Hub would allow it: anyone else takes control as before.
      ...(options.manual ? { manual: true } : {}),
    }),
    // The Hub's sentence, not its code (`manual_not_allowed` for a key that is not a person's).
  }).catch((err: ApiError) => ({ status: 'FAILED', reason: err.detail ?? err.message }));
  if (outcome.status === 'ALLOCATED') {
    return {
      ok: true,
      sessionId: outcome.sessionId,
      expiresAt: outcome.expiresAt,
      manual: options.manual,
    };
  }
  if (outcome.status === 'QUEUED') await releaseControl(outcome.sessionId);
  return {
    ok: false,
    reason:
      outcome.status === 'QUEUED' ? 'The device is in use' : (outcome.reason ?? outcome.status),
  };
}

/** What the Hub stored about keeping a manual session. */
export interface KeptAnswer {
  kept: true;
  keptReason: import('./manualSessionModel').KeptReason;
  keptAt: string;
}

/**
 * Keep a manual session as history: only its tester may (403 `not_session_creator` for anyone
 * else). Answers the reason it was kept, which is the earlier one if it already was.
 */
export const keepSession = (sessionId: string): Promise<KeptAnswer> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/keep`, jsonBody('POST', {}));

/** One of the caller's unkept manual sessions; `purgeAt` is null while it runs. */
export type RecentManualSession = RunSession & { purgeAt: string | null };

/** The caller's own unkept manual sessions, and how many hours an ended one stays. */
export const fetchRecentManualSessions = (): Promise<{
  sessions: RecentManualSession[];
  graceHours: number | null;
}> =>
  apiFetch<{ sessions: (RawRunSession & { purgeAt: string | null })[]; graceHours?: number }>(
    '/v1/sessions/recent-manual',
  ).then((r) => ({
    sessions: r.sessions.map((s) => ({ ...runSessionOf(s), purgeAt: s.purgeAt ?? null })),
    graceHours: typeof r.graceHours === 'number' ? r.graceHours : null,
  }));

/** The clipboard of the device a session holds, as text (ADR-0029). */
export const readClipboard = (sessionId: string): Promise<{ text: string; truncated: boolean }> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/clipboard`);

/** Exchanges of a running session's capture changed after `since` (DBG-009, ADR-0034). */
export interface LiveNetworkPage {
  seq: number;
  dropped: number;
  more: boolean;
  /** HAR entries without bodies, `_id` naming each. */
  entries: unknown[];
}

/**
 * The live network view. A refusal's message is the Hub's code: `not_capturing`,
 * `live_unsupported` (an older Node) or `lease_not_held` (the session has ended).
 */
export const fetchLiveNetwork = (sessionId: string, since: number): Promise<LiveNetworkPage> =>
  apiFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/network/requests?since=${since}&limit=500`,
  );

/** One exchange of the live capture with its bodies. */
export const fetchLiveNetworkEntry = (sessionId: string, requestId: string): Promise<unknown> =>
  apiFetch<{ entry: unknown }>(
    `/v1/sessions/${encodeURIComponent(sessionId)}/network/requests/${encodeURIComponent(requestId)}`,
  ).then((r) => r.entry);

/** One line of a live device log: a record as the Node read it. */
export interface DeviceLogRecord {
  ts: number;
  level: 'V' | 'D' | 'I' | 'W' | 'E' | 'F';
  tag: string;
  pid: number;
  process?: string;
  message: string;
}

export type DeviceLogEvent =
  | { type: 'status'; state: 'streaming'; source: string }
  | { type: 'records'; records: DeviceLogRecord[]; dropped: number }
  | { type: 'ping' }
  | { type: 'ended'; reason: string };

export interface DeviceLogFilter {
  level?: string;
  process?: string;
  contains?: string;
}

/**
 * Follow the live log of a session's device until it ends or `signal` aborts. A fetch, not a
 * WebSocket, so it carries the key header or the cookie like every other call (ADR-0029).
 * Resolves with the reason it ended; throws an `ApiError` when the Hub refuses to open it.
 */
export async function followDeviceLog(
  sessionId: string,
  filter: DeviceLogFilter,
  onEvent: (event: DeviceLogEvent) => void,
  signal: AbortSignal,
): Promise<string> {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(filter)) if (v) query.set(k, v);
  const q = query.toString();
  const res = await hubFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/device-log/live${q ? `?${q}` : ''}`,
    { headers: { Accept: 'application/x-ndjson' }, signal },
  );
  if (!res.ok) throw await failureOf(res);
  if (!res.body) return 'This browser cannot read a streamed response';
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  let reason = 'The log ended';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return reason;
    buffered += value;
    let nl: number;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (!line) continue;
      const event = parseJson(line) as DeviceLogEvent | null;
      if (!event) continue;
      if (event.type === 'ended') reason = event.reason;
      onEvent(event);
    }
  }
}

/**
 * Capture the screen of the device the session holds; stored as a screenshot artifact. On an
 * unkept manual session this keeps it (the tester's own) or is refused 409 (anyone else's).
 */
export const takeScreenshot = (
  sessionId: string,
): Promise<{ id: string; name: string | null; width: number; height: number }> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/screenshots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });

export const renewControl = (sessionId: string): Promise<unknown> =>
  apiFetch(`/v1/sessions/${encodeURIComponent(sessionId)}/renew`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlMs: 120_000 }),
  });

export async function releaseControl(sessionId: string): Promise<void> {
  await hubFetch(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    keepalive: true, // also sent when the tab is closing
  }).catch(() => undefined);
}

/** WebSocket URL of a device's live screen with an optional stream token; never a key. */
export function screenSocketUrl(
  udid: string,
  extra: { session?: string | null; token?: string | null } = {},
): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const path = `${API_BASE}/v1/devices/${encodeURIComponent(udid)}/screen`;
  return `${scheme}://${window.location.host}${withMediaQuery(path, {
    session: extra.session ?? null,
    token: extra.token ?? null,
  })}`;
}

/**
 * Opens a device's live screen. `session` makes the viewer able to send input. A cookie session
 * authenticates the upgrade with its cookie. Key sign-in opens with a view-only stream token and,
 * to control, sends the key as the first message on the socket (ADR-0015), never in the URL.
 */
export async function openScreen(udid: string, session: string | null): Promise<WebSocket> {
  if (!needsStreamToken(auth)) return new WebSocket(screenSocketUrl(udid, { session }));
  const { token } = await mintStreamToken({ target: 'screen', udid });
  const ws = new WebSocket(screenSocketUrl(udid, { session, token }));
  const key = auth.apiKey;
  if (session && key) {
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', key })), {
      once: true,
    });
  }
  return ws;
}

// ───────── Self-healing and Selector Health (ADR-0031) ─────────
export type SelectorTab = 'fix' | 'verifying' | 'fixed' | 'muted';
export type SelectorAction = 'mark_fixed' | 'cancel_verification' | 'mute' | 'unmute';

export interface SelectorStateView {
  status: 'active' | 'pending' | 'resolved' | 'muted';
  cleanBuilds: number;
  fixedAt: string | null;
  resolvedAt: string | null;
  mutedAt: string | null;
  muteReason: string | null;
  brokeAgain: number;
}

export interface SelectorItem {
  appId: string;
  strategy: string;
  selector: string;
  heals: number;
  sessions: number;
  lastHealedAt: string | null;
  timeSpentMs: number;
  topMethod: string | null;
  suggestion: { selector: string; strategy: string } | null;
  state: SelectorStateView | null;
}

export interface SelectorList {
  tab: SelectorTab;
  days: number;
  page: number;
  pageSize: number;
  total: number;
  counts: Record<SelectorTab, number>;
  items: SelectorItem[];
  canAct: boolean;
}

export interface HealingPeriod {
  totalHeals: number;
  distinctSelectors: number;
  sessionsTouched: number;
  timeSpentMs: number;
}

export interface HealingSummary {
  windowDays: number;
  current: HealingPeriod;
  prior: HealingPeriod;
  resolvedCount: number;
  pendingCount: number;
  /** Heals per UTC day over the window, days with none left out. */
  trend: { t: string; heals: number }[];
}

export interface SelectorDetail {
  appId: string;
  strategy: string;
  selector: string;
  heals: number;
  sessions: number;
  firstHealedAt: string | null;
  lastHealedAt: string | null;
  suggestions: {
    selector: string;
    strategy: string;
    count: number;
    share: number;
    averageConfidence: number;
  }[];
  recent: {
    id: string;
    sessionId: string;
    deviceUdid: string;
    healedSelector: string;
    confidence: number;
    createdAt: string;
  }[];
  state: SelectorStateView | null;
  activity: {
    action: string;
    actor: { type: string; id: string } | null;
    reason: string | null;
    at: string;
  }[];
  canAct: boolean;
}

const selectorQuery = (k: { appId: string; strategy: string; selector: string }) =>
  new URLSearchParams({ appId: k.appId, strategy: k.strategy, selector: k.selector }).toString();

export const fetchSelectors = (query: {
  tab: SelectorTab;
  days: number;
  q: string;
  page: number;
}) =>
  apiFetch<SelectorList>(
    `/v1/healing/selectors?${new URLSearchParams({
      tab: query.tab,
      days: String(query.days),
      q: query.q,
      page: String(query.page),
    })}`,
  );

export const fetchHealingSummary = (windowDays: number) =>
  apiFetch<HealingSummary>(`/v1/healing/summary?windowDays=${windowDays}`);

export const fetchSelectorDetail = (
  k: { appId: string; strategy: string; selector: string },
  days: number,
) => apiFetch<SelectorDetail>(`/v1/healing/selectors/detail?${selectorQuery(k)}&days=${days}`);

/** Sends the Selector Health digest now to the webhooks that subscribe to it (ADR-0031). */
export const sendSelectorDigest = (windowDays: number) =>
  apiFetch<{ sent: number; windowDays: number; hotspotsIncluded: number }>(
    '/v1/healing/digest/send',
    jsonBody('POST', { windowDays }),
  );

export const actOnSelector = (
  k: { appId: string; strategy: string; selector: string },
  action: SelectorAction,
  reason?: string,
) =>
  apiFetch<{ state: SelectorStateView }>(
    '/v1/healing/selector/state',
    jsonBody('POST', {
      original_strategy: k.strategy,
      original_selector: k.selector,
      appId: k.appId,
      action,
      ...(reason ? { reason } : {}),
    }),
  );

/** The organisation's self-healing default (ADR-0031): `enabled` null means the Hub's applies. */
export interface HealingSettings {
  enabled: boolean | null;
  hubDefault: boolean;
  effective: boolean;
  updatedAt: string | null;
}

export const fetchHealingSettings = () => apiFetch<HealingSettings>('/v1/healing/settings');

/** Needs `healing:manage` (org admins). `null` goes back to the Hub's default. */
export const saveHealingSettings = (enabled: boolean | null) =>
  apiFetch<HealingSettings>('/v1/healing/settings', jsonBody('PUT', { enabled }));

// ───────── Retention (ADR-0051) ─────────
export const RETAINED_KINDS = [
  'screenshot',
  'video',
  'device_log',
  'network_capture',
  'other',
] as const;
export type RetainedKind = (typeof RETAINED_KINDS)[number];

/** Days; 0 keeps forever. `days` null: the Hub's value applies. */
export interface RetentionValue {
  days: number | null;
  hubDefault: number;
  effective: number;
}

export interface RetentionSettings {
  artifacts: Record<RetainedKind, RetentionValue>;
  audit: RetentionValue;
  legalHold: boolean;
  legalHoldReason: string | null;
  updatedAt: string | null;
}

export interface RetentionUpdate {
  artifacts?: Partial<Record<RetainedKind, number | null>>;
  auditDays?: number | null;
  legalHold?: boolean;
  legalHoldReason?: string | null;
}

export const fetchRetention = () => apiFetch<RetentionSettings>('/v1/retention');

/** Needs `retention:manage` (org admins). Only the fields sent change. */
export const saveRetention = (update: RetentionUpdate) =>
  apiFetch<RetentionSettings>('/v1/retention', jsonBody('PUT', update));

// ───────── Lab operations (ADR-0033) ─────────
export interface LabAttention {
  kind: string;
  subjectType: 'node' | 'device';
  id: string;
  name: string;
  since: string | null;
  detail: string | null;
}

export interface LabAlert {
  id: string;
  kind: 'node_offline' | 'device_offline' | 'queue_stalled';
  state: 'open' | 'resolved';
  subjectType: string;
  subjectId: string;
  subjectName: string | null;
  detail: string | null;
  openedAt: string;
  resolvedAt: string | null;
}

export interface LabHealth {
  generatedAt: string;
  nodes: { id: string; name: string; status: 'online' | 'degraded' | 'offline'; devices: number }[];
  devices: {
    total: number;
    byLifecycle: Record<string, number>;
    byConnection: Record<string, number>;
  };
  attention: LabAttention[];
  queue: { waiting: number; oldestQueuedAt: string | null; oldestWaitMs: number | null };
  last24h: {
    sessions: number;
    passed: number;
    failed: number;
    running: number;
    failureRate: number | null;
    quarantines: number;
    cleanupFailures: number;
  };
  alerts: LabAlert[];
  /** Device screen streams as this Hub saw them (STR-012); per Hub, reset at restart. */
  streams: LabStreams;
}

export interface LabStreams {
  /** False when the Hub runs no stream relay. */
  available: boolean;
  /** When the Hub that answered began counting; with several Hubs, each counts its own. */
  since: string | null;
  open: {
    deviceId: string;
    name: string;
    udid: string;
    platform: string | null;
    viewers: number;
    requestedAt: string;
    startupMs: number | null;
    fps: number;
    kbps: number;
    lastFrameAt: string | null;
  }[];
  lastHour: {
    starts: number;
    failedStarts: number;
    failedByCause: { node_refused: number; open_timeout: number };
    startupMsMedian: number | null;
    startupMsP95: number | null;
    dropped: number;
    slowViewers: number;
    failingDevices: {
      deviceId: string;
      name: string;
      failures: number;
      lastCause: 'node_refused' | 'open_timeout';
      lastAt: string;
    }[];
  } | null;
}

export interface UtilisationRow {
  id: string | null;
  name: string | null;
  udid?: string;
  platform?: string;
  devices?: number;
  knownMs: number;
  shares: Record<string, number>;
  utilisation: number | null;
  availability: number | null;
  sessions: number;
  failed: number;
  failureRate: number | null;
}

export interface AlertSettings {
  nodeOfflineMinutes: number;
  deviceOfflineMinutes: number;
  queueWaitMinutes: number;
  canChange?: boolean;
}

export const fetchLabHealth = () => apiFetch<LabHealth>('/v1/lab/health');

export const fetchUtilisation = (days: number, by: 'device' | 'node') =>
  apiFetch<{ items: UtilisationRow[]; days: number; by: string }>(
    `/v1/lab/utilisation?days=${days}&by=${by}`,
  );

export const fetchAlertSettings = () => apiFetch<AlertSettings>('/v1/lab/alert-settings');

export const saveAlertSettings = (settings: AlertSettings) =>
  apiFetch<AlertSettings>('/v1/lab/alert-settings', jsonBody('PUT', settings));

// ───────── One value polled while visible ─────────
/** `loading` until the first answer; `unavailable` when the first answers all failed. */
export type PolledState = 'loading' | 'ready' | 'unavailable';

export interface Polled<T> {
  data: T | null;
  state: PolledState;
  refetch: () => void;
}

/**
 * `fn` read now and every `pollMs` while the page is visible. A failed read keeps the last value
 * it had, so one bad poll does not blank a number; with none yet, the state says unavailable.
 */
export function usePolled<T>(fn: () => Promise<T>, pollMs: number): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<PolledState>('loading');
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const load = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setState('ready');
    } catch {
      setState((s) => (s === 'ready' ? s : 'unavailable'));
    }
  }, []);
  useEffect(() => pollWhileVisible(load, pollMs), [load, pollMs]);
  return { data, state, refetch: load };
}
