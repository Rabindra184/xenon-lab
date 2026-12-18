/**
 * What self-healing stores and what Selector Health reads (docs/adr/0031): fingerprints, heals,
 * and each selector's state (`active`, `pending`, `resolved`, `muted`). Every read and write takes
 * the organisation; a selector is keyed by app, strategy and selector within it.
 *
 * A heal is written with its webhook in one transaction, and moves a selector marked fixed back to
 * `active` (`broke_again`). A selector marked fixed is `resolved` once three distinct builds found
 * it with no heal since the fix; the finds are recorded only for selectors being verified, so a
 * find costs a database write only then.
 */
import { createLogger } from '@xenon-device-management/core';
import { audited, type AuditAction, type AuditSink } from '../audit/AuditService';
import { actorOf, SYSTEM_ACTOR } from '../audit/context';
import type { Principal } from '../auth/principal';
import { enqueueWebhook } from '../webhooks/v1/enqueue';
import type { Fingerprint, Platform } from './locatorMatch';

const log = createLogger('SelectorHealth');

/** The tier names a heal is recorded under, as the plugin labels them (docs/adr/0031, 0047). */
export const HEAL_TIERS = ['Fuzzy XML', 'OCR', 'Visual AI', 'LLM'] as const;
export type HealTier = (typeof HEAL_TIERS)[number];
/** The tier of a heal stored without one: the only tier there was before XEN-186's tiers. */
export const HEAL_TIER: HealTier = 'Fuzzy XML';
/** Tiers that asked the organisation's AI provider: `aiHeals` counts these, as the plugin does. */
export const AI_HEAL_TIERS: readonly HealTier[] = ['Visual AI', 'LLM'];
/** Builds that must find a fixed selector with no heal before it is `resolved`. */
export const CLEAN_BUILDS_TO_RESOLVE = 3;
const PENDING_CACHE_MS = 30_000;
const VERIFY_INTERVAL_MS = 15 * 60_000;
const RETENTION_SWEEP_MS = 60 * 60_000;

export type SelectorStatus = 'active' | 'pending' | 'resolved' | 'muted';
export type SelectorAction = 'mark_fixed' | 'cancel_verification' | 'mute' | 'unmute';
export const SELECTOR_ACTIONS: SelectorAction[] = [
  'mark_fixed',
  'cancel_verification',
  'mute',
  'unmute',
];
export type SelectorTab = 'fix' | 'verifying' | 'fixed' | 'muted';
const TAB_STATUS: Record<SelectorTab, SelectorStatus> = {
  fix: 'active',
  verifying: 'pending',
  fixed: 'resolved',
  muted: 'muted',
};

export interface SelectorKey {
  appId: string;
  strategy: string;
  selector: string;
}

/** Which selectors `hotspots` lists by their state; anything else is `active`. */
export type HotspotStatus = 'active' | 'pending' | 'resolved' | 'muted' | 'all';
const HOTSPOT_STATUSES: HotspotStatus[] = ['active', 'pending', 'resolved', 'muted', 'all'];
export const hotspotStatus = (value: unknown): HotspotStatus =>
  HOTSPOT_STATUSES.includes(value as HotspotStatus) ? (value as HotspotStatus) : 'active';

export interface HotspotOptions {
  windowDays: number;
  limit: number;
  tier?: string | null;
  platform?: string | null;
  /** A build's name (or id, as the plugin sent): only heals in its sessions. */
  build?: string | null;
  minHealCount?: number;
  status?: HotspotStatus;
}

/** One selector that keeps healing, in the plugin's field names, with `appId` added. */
export interface Hotspot {
  appId: string;
  originalStrategy: string;
  originalSelector: string;
  healCount: number;
  sessionCount: number;
  topTier: string | null;
  suggestedRewrite: string | null;
  suggestedStrategy: string | null;
  suggestedRewriteShare: number | null;
  averageConfidence: number | null;
  firstHealedAt: string;
  lastHealedAt: string;
  /** The plugin's snake_case state fields, with the Hub's camelCase ones too. */
  state: PluginStateView;
}

export interface HotspotAggregation {
  /** Heals in the window under the filters, whatever their count or state. */
  totalHeals: number;
  distinctSelectors: number;
  sessionsTouched: number;
  hotspots: Hotspot[];
}

export interface HealInput extends SelectorKey {
  orgId: string;
  sessionId: string;
  commandId: string | null;
  platform: Platform;
  deviceUdid: string;
  command: string;
  healedStrategy: string;
  healedSelector: string;
  confidence: number;
  durationMs: number;
  /** Which tier healed it; Fuzzy XML when not said. */
  tier?: HealTier;
}

export class SelectorStateError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
    readonly currentStatus?: SelectorStatus,
  ) {
    super(message);
  }
}

const iso = (d: Date | string | null | undefined) =>
  d ? (d instanceof Date ? d : new Date(d)).toISOString() : null;
const keyOf = (orgId: string, k: SelectorKey) =>
  `${orgId}\u0000${k.appId}\u0000${k.strategy}\u0000${k.selector}`;
const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/**
 * The heals `hotspots` reads at most, the window's most recent first, as the plugin's
 * `aggregateHotspots` did (`take: 5000`): every count it answers covers these heals only.
 */
export const HOTSPOT_SCAN_LIMIT = 5000;

interface StateRow {
  id: string;
  status: SelectorStatus;
  fixed_at: Date | null;
  fixed_by_type: string | null;
  fixed_by_id: string | null;
  resolved_at: Date | null;
  muted_at: Date | null;
  muted_by_type: string | null;
  muted_by_id: string | null;
  mute_reason: string | null;
  regression_count: number;
  last_event_at?: Date | null;
  clean_builds?: number | bigint | null;
}

/** A selector's state as the API shows it; null when no one has acted on it. */
export function stateView(row: StateRow | null | undefined) {
  if (!row?.id) return null;
  return {
    status: row.status,
    cleanBuilds: Number(row.clean_builds ?? 0),
    fixedAt: iso(row.fixed_at),
    fixedBy: row.fixed_by_id ? { type: row.fixed_by_type, id: row.fixed_by_id } : null,
    resolvedAt: iso(row.resolved_at),
    mutedAt: iso(row.muted_at),
    mutedBy: row.muted_by_id ? { type: row.muted_by_type, id: row.muted_by_id } : null,
    muteReason: row.mute_reason,
    brokeAgain: row.regression_count,
  };
}

/**
 * A selector's state as the plugin's `SelectorState` row named it (snake_case, a contract for its
 * clients), with the Hub's camelCase view and `appId`, `fixed_by`, `muted_by` and `mute_reason`
 * added. The Hub records who acted, not with which key, so `*_by_api_key` is always null; the
 * plugin's `createdAt` and `updatedAt` have no column here and are left out. Null for no state.
 */
export function pluginStateView(
  row: (StateRow & { app_id?: string }) | null | undefined,
  key: { strategy: string; selector: string; appId?: string },
) {
  const view = stateView(row);
  if (!row || !view) return null;
  return {
    ...view,
    id: row.id,
    original_strategy: key.strategy,
    original_selector: key.selector,
    status: row.status,
    fixed_at: iso(row.fixed_at),
    fixed_by_api_key: null,
    resolved_at: iso(row.resolved_at),
    muted_at: iso(row.muted_at),
    muted_by_api_key: null,
    regression_count: row.regression_count,
    clean_builds_count: Number(row.clean_builds ?? 0),
    last_event_at: iso(row.last_event_at),
    appId: row.app_id ?? key.appId ?? '',
    fixed_by: view.fixedBy,
    muted_by: view.mutedBy,
    mute_reason: row.mute_reason,
  };
}
export type PluginStateView = ReturnType<typeof pluginStateView>;

const STATE_COLUMNS = `st.id, st.status, st.fixed_at, st.fixed_by_type, st.fixed_by_id, st.resolved_at,
  st.muted_at, st.muted_by_type, st.muted_by_id, st.mute_reason, st.regression_count, st.last_event_at,
  (SELECT count(*) FROM selector_finds f WHERE f.state_id = st.id AND f.found_at >= st.fixed_at)
    AS clean_builds`;

export interface SelectorHealthOptions {
  db: any;
  audit?: AuditSink;
  /** Days a heal is kept; 0 keeps them forever. */
  retentionDays?: number;
}

export class SelectorHealthService {
  private readonly db: any;
  private readonly audit?: AuditSink;
  private readonly retentionDays: number;
  private readonly pending = new Map<string, { at: number; ids: Map<string, string> }>();
  private timers: NodeJS.Timeout[] = [];

  constructor(options: SelectorHealthOptions) {
    this.db = options.db;
    this.audit = options.audit;
    this.retentionDays = options.retentionDays ?? 90;
  }

  start(): void {
    if (this.timers.length) return;
    const every = (ms: number, fn: () => Promise<unknown>) => {
      const t = setInterval(() => void fn().catch((e) => log.warn(`${(e as Error).message}`)), ms);
      t.unref();
      this.timers.push(t);
    };
    every(VERIFY_INTERVAL_MS, () => this.verify());
    every(RETENTION_SWEEP_MS, () => this.sweep());
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  // ── Fingerprints ──────────────────────────────────────────────────────────

  async fingerprint(
    orgId: string,
    platform: Platform,
    key: SelectorKey,
  ): Promise<(Fingerprint & { updatedAt: Date; createdAt: Date }) | null> {
    const row = await this.db.locatorFingerprint.findUnique({
      where: {
        organizationId_appId_platform_strategy_selector: {
          organizationId: orgId,
          appId: key.appId,
          platform,
          strategy: key.strategy,
          selector: key.selector,
        },
      },
    });
    return row
      ? {
          nodeName: row.nodeName,
          attributes: row.attributes ?? {},
          updatedAt: row.updatedAt,
          createdAt: row.createdAt,
        }
      : null;
  }

  async saveFingerprint(
    orgId: string,
    platform: Platform,
    key: SelectorKey,
    fp: Fingerprint,
  ): Promise<void> {
    const where = {
      organizationId_appId_platform_strategy_selector: {
        organizationId: orgId,
        appId: key.appId,
        platform,
        strategy: key.strategy,
        selector: key.selector,
      },
    };
    await this.db.locatorFingerprint.upsert({
      where,
      create: {
        organizationId: orgId,
        platform,
        ...key,
        nodeName: fp.nodeName,
        attributes: fp.attributes,
      },
      update: { nodeName: fp.nodeName, attributes: fp.attributes },
    });
  }

  // ── Heals and clean finds ─────────────────────────────────────────────────

  /** Store a heal, reopen a selector that was marked fixed, and queue its webhook, atomically. */
  async recordHeal(input: HealInput): Promise<string> {
    const id = await this.db.$transaction(async (tx: any) => {
      const row = await tx.healingEvent.create({
        data: {
          organizationId: input.orgId,
          sessionId: input.sessionId,
          commandId: input.commandId,
          appId: input.appId,
          platform: input.platform,
          deviceUdid: input.deviceUdid,
          command: input.command,
          strategy: input.strategy,
          selector: input.selector,
          healedStrategy: input.healedStrategy,
          healedSelector: input.healedSelector,
          confidence: input.confidence,
          tier: input.tier ?? HEAL_TIER,
          durationMs: Math.max(0, Math.round(input.durationMs)),
        },
      });
      const reopened: { id: string }[] = await tx.$queryRawUnsafe(
        `UPDATE selector_states SET status = 'active', fixed_at = NULL, fixed_by_type = NULL,
           fixed_by_id = NULL, resolved_at = NULL, regression_count = regression_count + 1,
           last_event_at = now()
         WHERE organization_id = $1 AND app_id = $2 AND strategy = $3 AND selector = $4
           AND status IN ('pending', 'resolved')
         RETURNING id`,
        input.orgId,
        input.appId,
        input.strategy,
        input.selector,
      );
      for (const state of reopened) {
        await tx.selectorEvent.create({
          data: {
            stateId: state.id,
            action: 'broke_again',
            actorType: SYSTEM_ACTOR.type,
            actorId: SYSTEM_ACTOR.id,
            reason: `healed in session ${input.sessionId}`,
          },
        });
      }
      const session = await tx.session.findFirst({
        where: { id: input.sessionId, organizationId: input.orgId },
        select: { deviceName: true },
      });
      await enqueueWebhook(tx, input.orgId, 'healing_event', {
        sessionId: input.sessionId,
        udid: input.deviceUdid,
        deviceName: session?.deviceName ?? '',
        platform: input.platform,
        command: input.command,
        originalStrategy: input.strategy,
        originalSelector: input.selector,
        healedStrategy: input.healedStrategy,
        healedSelector: input.healedSelector,
        tier: input.tier ?? HEAL_TIER,
        confidence: input.confidence,
        appId: input.appId,
        time: row.createdAt.toISOString(),
      });
      return row.id as string;
    });
    this.pending.delete(input.orgId);
    return id;
  }

  private async pendingIds(orgId: string): Promise<Map<string, string>> {
    const cached = this.pending.get(orgId);
    if (cached && Date.now() - cached.at < PENDING_CACHE_MS) return cached.ids;
    const rows = await this.db.selectorState.findMany({
      where: { organizationId: orgId, status: 'pending' },
      select: { id: true, appId: true, strategy: true, selector: true },
    });
    const ids = new Map<string, string>(rows.map((r: any) => [keyOf(orgId, r), r.id]));
    this.pending.set(orgId, { at: Date.now(), ids });
    return ids;
  }

  /** A find with no heal, in a build: counts toward verifying a selector marked fixed. */
  async recordCleanFind(orgId: string, key: SelectorKey, buildId: string): Promise<void> {
    const stateId = (await this.pendingIds(orgId)).get(keyOf(orgId, key));
    if (!stateId) return;
    await this.db.$executeRawUnsafe(
      `INSERT INTO selector_finds (state_id, build_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      stateId,
      buildId,
    );
    await this.verify(stateId);
  }

  /** `pending` selectors found clean in enough builds become `resolved`. */
  async verify(stateId?: string): Promise<number> {
    const rows: { id: string }[] = await this.db.$queryRawUnsafe(
      `UPDATE selector_states st SET status = 'resolved', resolved_at = now(), last_event_at = now()
       WHERE st.status = 'pending' ${stateId ? 'AND st.id = $2' : ''}
         AND (SELECT count(*) FROM selector_finds f
              WHERE f.state_id = st.id AND f.found_at >= st.fixed_at) >= $1
       RETURNING st.id, st.organization_id`,
      CLEAN_BUILDS_TO_RESOLVE,
      ...(stateId ? [stateId] : []),
    );
    for (const row of rows as any[]) {
      await this.db.selectorEvent.create({
        data: {
          stateId: row.id,
          action: 'verified',
          actorType: SYSTEM_ACTOR.type,
          actorId: SYSTEM_ACTOR.id,
          reason: `${CLEAN_BUILDS_TO_RESOLVE} builds found it with no heal`,
        },
      });
      this.pending.delete(row.organization_id);
    }
    return rows.length;
  }

  async sweep(): Promise<number> {
    if (this.retentionDays <= 0) return 0;
    return this.db.healingEvent
      .deleteMany({
        where: { createdAt: { lt: new Date(Date.now() - this.retentionDays * 86_400_000) } },
      })
      .then((r: any) => r.count);
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  /** A session's heals, or the organisation's latest; with how many healed today (UTC). */
  async events(
    orgId: string,
    options: { sessionId?: string; limit?: unknown },
    hidden: Iterable<string> = [],
  ) {
    const limit = clampInt(options.limit, 1, 200, 50);
    const where: any = { organizationId: orgId };
    if (options.sessionId) where.sessionId = options.sessionId;
    const notOn = [...hidden];
    if (notOn.length) where.deviceUdid = { notIn: notOn };
    const [rows, todayCount] = await Promise.all([
      this.db.healingEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
      this.db.healingEvent.count({
        where: { ...where, createdAt: { gte: new Date(new Date().toISOString().slice(0, 10)) } },
      }),
    ]);
    const ids = [...new Set(rows.map((r: any) => r.sessionId))];
    const sessions = ids.length
      ? await this.db.session.findMany({
          where: { id: { in: ids }, organizationId: orgId },
          select: { id: true, deviceName: true },
        })
      : [];
    const names = new Map(sessions.map((s: any) => [s.id, s.deviceName]));
    return {
      events: rows.map((r: any) => ({
        id: r.id,
        sessionId: r.sessionId,
        commandId: r.commandId,
        deviceUdid: r.deviceUdid,
        deviceName: names.get(r.sessionId) ?? null,
        devicePlatform: r.platform,
        appId: r.appId,
        commandName: r.command,
        originalStrategy: r.strategy,
        originalSelector: r.selector,
        healedStrategy: r.healedStrategy,
        healedSelector: r.healedSelector,
        confidence: r.confidence,
        tier: r.tier,
        isSuccess: true,
        durationMs: r.durationMs,
        createdAt: r.createdAt.toISOString(),
      })),
      todayCount,
    };
  }

  /** Whether the organisation has this session; the MCP tool answers not found otherwise. */
  async hasSession(orgId: string, sessionId: string): Promise<boolean> {
    return !!(await this.db.session.findFirst({
      where: { id: sessionId, organizationId: orgId },
      select: { id: true },
    }));
  }

  /** The plugin's `selector-health`: selectors that healed in the last year, most healed first. */
  async selectorHealth(
    orgId: string,
    options: { selector?: string; appId?: string; limit?: unknown },
    hidden: Iterable<string> = [],
  ) {
    const limit = clampInt(options.limit, 1, 200, 50);
    const params: unknown[] = [orgId, limit, [...hidden]];
    let filter = '';
    if (options.selector) {
      params.push(`%${options.selector.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      filter += ` AND h.selector ILIKE $${params.length}`;
    }
    if (options.appId) {
      params.push(options.appId);
      filter += ` AND h.app_id = $${params.length}`;
    }
    const rows: any[] = await this.db.$queryRawUnsafe(
      `WITH heals AS (
         SELECT h.app_id, h.strategy, h.selector, count(*)::int AS heal_count,
           mode() WITHIN GROUP (ORDER BY h.tier) AS top_tier,
           mode() WITHIN GROUP (ORDER BY h.healed_selector)
             FILTER (WHERE h.healed_strategy = 'xpath') AS suggested,
           max(h.created_at) AS last_healed_at
         FROM healing_events h
         WHERE h.organization_id = $1 AND h.created_at > now() - interval '365 days'
           AND h.device_udid <> ALL($3::text[]) ${filter}
         GROUP BY h.app_id, h.strategy, h.selector
         ORDER BY heal_count DESC, last_healed_at DESC LIMIT $2)
       SELECT heals.*, ${STATE_COLUMNS},
         (SELECT max(fp.updated_at) FROM locator_fingerprints fp
          WHERE fp.organization_id = $1 AND fp.app_id = heals.app_id
            AND fp.strategy = heals.strategy AND fp.selector = heals.selector) AS learnt_at
       FROM heals LEFT JOIN selector_states st ON st.organization_id = $1
         AND st.app_id = heals.app_id AND st.strategy = heals.strategy
         AND st.selector = heals.selector
       ORDER BY heals.heal_count DESC, heals.last_healed_at DESC`,
      ...params,
    );
    return rows.map((r) => ({
      selector: r.selector,
      strategy: r.strategy,
      appId: r.app_id,
      healCount: r.heal_count,
      topTier: r.top_tier,
      suggestedRewrite: r.suggested,
      state: stateView(r),
      lastHealedAt: iso(r.last_healed_at),
      ...(r.learnt_at ? { etalonAge: Date.now() - new Date(r.learnt_at).getTime() } : {}),
    }));
  }

  /** Heals over a window and the one before it, and a daily trend. */
  async summary(orgId: string, options: { windowDays?: unknown }, hidden: Iterable<string> = []) {
    const windowDays = clampInt(options.windowDays, 1, 365, 30);
    const notOn = [...hidden];
    // A window that reaches today has no upper bound: a heal carries its Hub's clock, which may run
    // ahead of Postgres's.
    const period = async (fromDays: number, toDays: number) => {
      const [row]: any[] = await this.db.$queryRawUnsafe(
        `SELECT count(*)::int AS total, count(DISTINCT (app_id, strategy, selector))::int AS selectors,
           count(DISTINCT session_id)::int AS sessions, coalesce(sum(duration_ms), 0)::bigint AS spent
         FROM healing_events WHERE organization_id = $1
           AND created_at > now() - make_interval(days => $2::int)
           AND ($3::int = 0 OR created_at <= now() - make_interval(days => $3::int))
           AND device_udid <> ALL($4::text[])`,
        orgId,
        fromDays,
        toDays,
        notOn,
      );
      const tiers: any[] = await this.db.$queryRawUnsafe(
        `SELECT tier, count(*)::int AS n FROM healing_events WHERE organization_id = $1
           AND created_at > now() - make_interval(days => $2::int)
           AND ($3::int = 0 OR created_at <= now() - make_interval(days => $3::int))
           AND device_udid <> ALL($4::text[]) GROUP BY tier`,
        orgId,
        fromDays,
        toDays,
        notOn,
      );
      return {
        totalHeals: row.total,
        distinctSelectors: row.selectors,
        sessionsTouched: row.sessions,
        byTier: Object.fromEntries(tiers.map((t) => [t.tier, t.n])),
        timeSpentMs: Number(row.spent),
      };
    };
    const [current, prior, counts, trend] = await Promise.all([
      period(windowDays, 0),
      period(windowDays * 2, windowDays),
      this.db.$queryRawUnsafe(
        `SELECT status, count(*)::int AS n FROM selector_states WHERE organization_id = $1
         GROUP BY status`,
        orgId,
      ),
      this.db.$queryRawUnsafe(
        `SELECT date_trunc('day', created_at) AS t, count(*)::int AS heals,
           (count(*) FILTER (WHERE tier = ANY($3::text[])))::int AS ai_heals
         FROM healing_events WHERE organization_id = $1
           AND created_at > now() - make_interval(days => $2::int)
           AND device_udid <> ALL($4::text[])
         GROUP BY 1 ORDER BY 1`,
        orgId,
        windowDays,
        [...AI_HEAL_TIERS],
        notOn,
      ),
    ]);
    const count = (s: string) => (counts as any[]).find((c) => c.status === s)?.n ?? 0;
    return {
      windowDays,
      current,
      prior,
      resolvedCount: count('resolved'),
      pendingCount: count('pending'),
      // Visual AI and LLM heals, as the plugin counts them (`AI_METHODS`).
      trend: (trend as any[]).map((r) => ({
        t: iso(r.t),
        heals: r.heals,
        aiHeals: r.ai_heals ?? 0,
      })),
    };
  }

  /**
   * The plugin's hotspots (`aggregateHotspots`): selectors healed at least `minHealCount` times in
   * the window, most healed first, in one query. Heals on `hidden` devices (team pools the caller
   * may not see, ADR-0038) are left out of every number, not only the rows. Unlike the plugin,
   * the state filter applies before the limit, so a muted selector never takes a place. As in the
   * plugin, only the window's `HOTSPOT_SCAN_LIMIT` most recent heals are read.
   */
  async hotspots(
    orgId: string,
    options: HotspotOptions,
    hidden: Iterable<string> = [],
  ): Promise<HotspotAggregation> {
    const params: unknown[] = [orgId, options.windowDays, [...hidden]];
    let join = '';
    let filter = '';
    if (options.tier) {
      params.push(options.tier);
      filter += ` AND h.tier = $${params.length}`;
    }
    if (options.platform) {
      params.push(options.platform.toLowerCase());
      filter += ` AND h.platform = $${params.length}`;
    }
    if (options.build) {
      params.push(options.build);
      join = `JOIN "Session" s ON s.id = h.session_id AND s.organization_id = h.organization_id
        JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id`;
      filter += ` AND (b.name = $${params.length} OR b.id = $${params.length})`;
    }
    const status = hotspotStatus(options.status);
    let statusFilter = '';
    if (status === 'active') statusFilter = `AND (st.status IS NULL OR st.status = 'active')`;
    else if (status !== 'all') {
      params.push(status);
      statusFilter = `AND st.status = $${params.length}`;
    }
    params.push(Math.max(1, options.minHealCount ?? 1), options.limit, HOTSPOT_SCAN_LIMIT);
    const minAt = params.length - 2;
    const limitAt = params.length - 1;
    const scanAt = params.length;
    const rows: any[] = await this.db.$queryRawUnsafe(
      `WITH h AS (
         SELECT h.app_id, h.strategy, h.selector, h.session_id, h.tier, h.healed_selector,
           h.healed_strategy, h.confidence, h.created_at
         FROM healing_events h ${join}
         WHERE h.organization_id = $1 AND h.created_at > now() - make_interval(days => $2::int)
           AND h.device_udid <> ALL($3::text[]) ${filter}
         ORDER BY h.created_at DESC LIMIT $${scanAt}::int),
       totals AS (
         SELECT count(*)::int AS total_heals,
           count(DISTINCT (app_id, strategy, selector))::int AS distinct_selectors,
           count(DISTINCT session_id)::int AS sessions_touched FROM h),
       groups AS (
         SELECT app_id, strategy, selector, count(*)::int AS heal_count,
           count(DISTINCT session_id)::int AS session_count,
           mode() WITHIN GROUP (ORDER BY tier) AS top_tier,
           mode() WITHIN GROUP (ORDER BY healed_selector) AS suggested,
           mode() WITHIN GROUP (ORDER BY healed_strategy) AS suggested_strategy,
           avg(confidence) AS average_confidence, min(created_at) AS first_at,
           max(created_at) AS last_at
         FROM h GROUP BY app_id, strategy, selector HAVING count(*) >= $${minAt}::int),
       rewrites AS (
         SELECT app_id, strategy, selector, healed_selector, count(*)::int AS n
         FROM h GROUP BY app_id, strategy, selector, healed_selector),
       top AS (
         SELECT g.*, ${STATE_COLUMNS} FROM groups g
         LEFT JOIN selector_states st ON st.organization_id = $1 AND st.app_id = g.app_id
           AND st.strategy = g.strategy AND st.selector = g.selector
         WHERE true ${statusFilter}
         ORDER BY g.heal_count DESC, g.last_at DESC, g.selector LIMIT $${limitAt}::int)
       SELECT totals.*, top.*, rw.n AS suggested_count
       FROM totals LEFT JOIN top ON true
       LEFT JOIN rewrites rw ON rw.app_id = top.app_id AND rw.strategy = top.strategy
         AND rw.selector = top.selector AND rw.healed_selector = top.suggested
       ORDER BY top.heal_count DESC NULLS LAST, top.last_at DESC, top.selector`,
      ...params,
    );
    const totals = rows[0] ?? {};
    return {
      totalHeals: totals.total_heals ?? 0,
      distinctSelectors: totals.distinct_selectors ?? 0,
      sessionsTouched: totals.sessions_touched ?? 0,
      hotspots: rows
        .filter((r) => r.heal_count !== null && r.heal_count !== undefined)
        .map((r) => ({
          appId: r.app_id,
          originalStrategy: r.strategy,
          originalSelector: r.selector,
          healCount: r.heal_count,
          sessionCount: r.session_count,
          topTier: r.top_tier ?? null,
          suggestedRewrite: r.suggested ?? null,
          suggestedStrategy: r.suggested_strategy ?? null,
          suggestedRewriteShare: r.suggested ? r.suggested_count / r.heal_count : null,
          averageConfidence: r.average_confidence === null ? null : Number(r.average_confidence),
          firstHealedAt: iso(r.first_at)!,
          lastHealedAt: iso(r.last_at)!,
          state: pluginStateView(r, {
            strategy: r.strategy,
            selector: r.selector,
            appId: r.app_id,
          }),
        })),
    };
  }

  /**
   * The plugin's `POST /healing/digest/send`: the organisation's hotspots still to fix, queued
   * for each webhook that subscribes to `selector_health_digest` in one transaction, and audited.
   * Heals on `hidden` devices are left out: the caller's team pools (ADR-0038), held to a key's
   * team even for an admin, since the caller can point the webhooks anywhere.
   */
  async sendDigest(
    principal: Principal,
    options: { windowDays: number; limit: number; minHealCount: number },
    hidden: Iterable<string> = [],
  ): Promise<{ sent: number; windowDays: number; hotspotsIncluded: number }> {
    const orgId = principal.orgId;
    const asked = {
      windowDays: options.windowDays,
      limit: options.limit,
      minHealCount: options.minHealCount,
    };
    return audited(
      this.audit,
      {
        orgId,
        action: 'selector.digest_sent',
        actor: actorOf(principal),
        target: null,
        detail: asked,
      },
      async () => {
        const agg = await this.hotspots(orgId, { ...options, status: 'active' }, hidden);
        const sent: number = await this.db.$transaction((tx: any) =>
          enqueueWebhook(tx, orgId, 'selector_health_digest', {
            windowDays: options.windowDays,
            totalHeals: agg.totalHeals,
            distinctSelectors: agg.distinctSelectors,
            hotspots: agg.hotspots,
          }),
        );
        return { sent, windowDays: options.windowDays, hotspotsIncluded: agg.hotspots.length };
      },
      (result) => ({
        detail: { ...asked, sent: result.sent, hotspots: result.hotspotsIncluded },
      }),
    );
  }

  // ── The plugin's own reads (`/xenon/api/healing` only) ────────────────────

  /**
   * The plugin's `GET /healing/selector?value=`: one selector's heals by its text alone (any
   * strategy or app), with alternates and per-tier, platform and build counts, at most 1000 heals.
   * Heals on `hidden` devices are left out.
   */
  async pluginSelector(
    orgId: string,
    value: string,
    windowDays: number,
    hidden: Iterable<string> = [],
  ) {
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT h.id, h.session_id, h.device_udid, h.platform, h.command, h.healed_selector,
         h.confidence, h.tier, h.created_at, s.build_id, s.device_name
       FROM healing_events h
       LEFT JOIN "Session" s ON s.id = h.session_id AND s.organization_id = h.organization_id
       WHERE h.organization_id = $1 AND h.selector = $2
         AND h.created_at > now() - make_interval(days => $3::int)
         AND h.device_udid <> ALL($4::text[])
       ORDER BY h.created_at DESC LIMIT 1000`,
      orgId,
      value,
      windowDays,
      [...hidden],
    );
    const sessions = new Set<string>();
    const alternates = new Map<string, { count: number; sum: number; tiers: Set<string> }>();
    const byTier: Record<string, number> = {};
    const byPlatform: Record<string, number> = {};
    const byBuild: Record<string, number> = {};
    for (const r of rows) {
      sessions.add(r.session_id);
      const a = alternates.get(r.healed_selector) ?? { count: 0, sum: 0, tiers: new Set() };
      a.count += 1;
      a.sum += r.confidence;
      a.tiers.add(r.tier);
      alternates.set(r.healed_selector, a);
      byTier[r.tier] = (byTier[r.tier] ?? 0) + 1;
      byPlatform[r.platform] = (byPlatform[r.platform] ?? 0) + 1;
      const build = r.build_id ?? 'unattached';
      byBuild[build] = (byBuild[build] ?? 0) + 1;
    }
    return {
      originalSelector: value,
      windowDays,
      healCount: rows.length,
      sessionCount: sessions.size,
      byTier,
      byPlatform,
      byBuild: Object.entries(byBuild)
        .map(([buildId, count]) => ({ buildId, count }))
        .sort((a, b) => b.count - a.count),
      alternates: [...alternates.entries()]
        .map(([healedSelector, a]) => ({
          healedSelector,
          count: a.count,
          share: a.count / rows.length,
          averageConfidence: a.sum / a.count,
          tiers: [...a.tiers],
        }))
        .sort((a, b) => b.count - a.count),
      timeline: rows.slice(0, 100).map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        buildId: r.build_id ?? null,
        deviceUdid: r.device_udid,
        deviceName: r.device_name ?? null,
        devicePlatform: r.platform,
        commandName: r.command,
        healedSelector: r.healed_selector,
        confidence: r.confidence,
        tier: r.tier,
        isSuccess: true,
        createdAt: iso(r.created_at),
      })),
    };
  }

  /**
   * The plugin's `GET /healing/state/muted`: muted selectors, most recently muted first, each
   * with its latest heal the caller may see (none on `hidden` devices).
   */
  async pluginMuted(
    orgId: string,
    options: { limit: number; offset: number },
    hidden: Iterable<string> = [],
  ) {
    const [rows, [{ total }]]: any[][] = await Promise.all([
      this.db.$queryRawUnsafe(
        `SELECT st.*, (SELECT max(h.created_at) FROM healing_events h
             WHERE h.organization_id = st.organization_id AND h.app_id = st.app_id
               AND h.strategy = st.strategy AND h.selector = st.selector
               AND h.device_udid <> ALL($4::text[])) AS last_healed_at
         FROM selector_states st WHERE st.organization_id = $1 AND st.status = 'muted'
         ORDER BY st.muted_at DESC NULLS LAST, st.id LIMIT $2::int OFFSET $3::int`,
        orgId,
        options.limit,
        options.offset,
        [...hidden],
      ),
      this.db.$queryRawUnsafe(
        `SELECT count(*)::int AS total FROM selector_states
         WHERE organization_id = $1 AND status = 'muted'`,
        orgId,
      ),
    ]);
    return {
      muted: rows.map((r) => ({
        original_strategy: r.strategy,
        original_selector: r.selector,
        muted_at: iso(r.muted_at),
        // The plugin named the API key; the Hub records who acted, not with which key.
        muted_by_api_key: null,
        last_healed_at: iso(r.last_healed_at),
        regression_count: r.regression_count,
        appId: r.app_id,
        muted_by: r.muted_by_id ? { type: r.muted_by_type, id: r.muted_by_id } : null,
        mute_reason: r.mute_reason,
      })),
      total,
      limit: options.limit,
      offset: options.offset,
    };
  }

  /**
   * The plugin's `GET /healing/state/:strategy/:value`: the selector's state in the plugin's
   * field names, or null (the selector is `active`). The plugin's row was lab-wide; here a state
   * is per app, so without `appId` the app whose state changed last answers.
   */
  async pluginState(orgId: string, strategy: string, selector: string, appId?: string) {
    const params: unknown[] = [orgId, strategy, selector];
    if (appId !== undefined) params.push(appId);
    const [r]: any[] = await this.db.$queryRawUnsafe(
      `SELECT ${STATE_COLUMNS}, st.app_id, st.strategy, st.selector
       FROM selector_states st WHERE st.organization_id = $1 AND st.strategy = $2
         AND st.selector = $3 ${appId !== undefined ? 'AND st.app_id = $4' : ''}
       ORDER BY st.last_event_at DESC LIMIT 1`,
      ...params,
    );
    return { state: r ? pluginStateView(r, { strategy: r.strategy, selector: r.selector }) : null };
  }

  /** Selector Health's list: one tab of selectors, with their heals over `days`. */
  async selectors(
    orgId: string,
    options: {
      tab?: unknown;
      days?: unknown;
      q?: unknown;
      platform?: unknown;
      sort?: unknown;
      page?: unknown;
      pageSize?: unknown;
    },
    hidden: Iterable<string> = [],
  ) {
    const tab: SelectorTab =
      typeof options.tab === 'string' && options.tab in TAB_STATUS
        ? (options.tab as SelectorTab)
        : 'fix';
    const days = clampInt(options.days, 1, 365, 30);
    const page = clampInt(options.page, 1, 100_000, 1);
    const pageSize = clampInt(options.pageSize, 1, 100, 25);
    const sort = options.sort === 'recent' ? 'recent' : options.sort === 'time' ? 'time' : 'heals';
    const params: unknown[] = [orgId, days, [...hidden]];
    let healFilter = ' AND h.device_udid <> ALL($3::text[])';
    if (typeof options.platform === 'string' && options.platform) {
      params.push(options.platform.toLowerCase());
      healFilter += ` AND h.platform = $${params.length}`;
    }
    let keyFilter = '';
    if (typeof options.q === 'string' && options.q.trim()) {
      params.push(`%${options.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      keyFilter = ` AND k.selector ILIKE $${params.length}`;
    }
    // Keys: every selector that healed in the window, and every one someone acted on.
    const base = `WITH heals AS (
        SELECT h.app_id, h.strategy, h.selector, count(*)::int AS heals,
          count(DISTINCT h.session_id)::int AS sessions, max(h.created_at) AS last_healed_at,
          coalesce(sum(h.duration_ms), 0)::bigint AS spent,
          mode() WITHIN GROUP (ORDER BY h.tier) AS top_method,
          mode() WITHIN GROUP (ORDER BY h.healed_selector) AS suggestion,
          mode() WITHIN GROUP (ORDER BY h.healed_strategy) AS suggestion_strategy
        FROM healing_events h WHERE h.organization_id = $1
          AND h.created_at > now() - make_interval(days => $2::int) ${healFilter}
        GROUP BY h.app_id, h.strategy, h.selector),
      keyed AS (
        SELECT coalesce(heals.app_id, st.app_id) AS app_id,
          coalesce(heals.strategy, st.strategy) AS strategy,
          coalesce(heals.selector, st.selector) AS selector,
          coalesce(st.status, 'active') AS tab_status, heals.heals, heals.sessions,
          heals.last_healed_at, heals.spent, heals.top_method, heals.suggestion,
          heals.suggestion_strategy, st.id AS state_id
        FROM heals FULL JOIN (SELECT * FROM selector_states WHERE organization_id = $1) st
          ON st.app_id = heals.app_id AND st.strategy = heals.strategy AND st.selector = heals.selector
        WHERE heals.selector IS NOT NULL OR st.status <> 'active')
      SELECT * FROM keyed k WHERE true ${keyFilter}`;
    const [counts, rows]: [any[], any[]] = await Promise.all([
      this.db.$queryRawUnsafe(
        `SELECT tab_status, count(*)::int AS n FROM (${base}) x GROUP BY tab_status`,
        ...params,
      ),
      this.db.$queryRawUnsafe(
        `SELECT x.*, ${STATE_COLUMNS} FROM (${base}) x
         LEFT JOIN selector_states st ON st.id = x.state_id
         WHERE x.tab_status = $${params.length + 1}
         ORDER BY ${sort === 'recent' ? 'x.last_healed_at DESC NULLS LAST' : sort === 'time' ? 'x.spent DESC NULLS LAST' : 'x.heals DESC NULLS LAST'},
           x.selector
         LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        ...params,
        TAB_STATUS[tab],
      ),
    ]);
    const n = (s: SelectorStatus) => counts.find((c) => c.tab_status === s)?.n ?? 0;
    const tabCounts = {
      fix: n('active'),
      verifying: n('pending'),
      fixed: n('resolved'),
      muted: n('muted'),
    };
    return {
      tab,
      days,
      page,
      pageSize,
      total: tabCounts[tab],
      counts: tabCounts,
      items: rows.map((r) => ({
        appId: r.app_id,
        strategy: r.strategy,
        selector: r.selector,
        heals: r.heals ?? 0,
        sessions: r.sessions ?? 0,
        lastHealedAt: iso(r.last_healed_at),
        timeSpentMs: Number(r.spent ?? 0),
        topMethod: r.top_method ?? null,
        suggestion: r.suggestion
          ? { selector: r.suggestion, strategy: r.suggestion_strategy, share: null }
          : null,
        state: stateView(r),
      })),
    };
  }

  /** One selector: its heals, what it healed to, where, and what was decided. Null if unknown. */
  async detail(
    orgId: string,
    key: SelectorKey,
    options: { days?: unknown },
    hidden: Iterable<string> = [],
  ) {
    const days = clampInt(options.days, 1, 365, 30);
    const notOn = [...hidden];
    const args = [orgId, key.appId, key.strategy, key.selector];
    // $5 is the udids hidden from the caller, $6 the window.
    const where = `h.organization_id = $1 AND h.app_id = $2 AND h.strategy = $3 AND h.selector = $4
      AND h.device_udid <> ALL($5::text[])`;
    const [[totals], daily, suggestions, platforms, recent, [state]]: any[][] = await Promise.all([
      this.db.$queryRawUnsafe(
        `SELECT count(*)::int AS heals, count(DISTINCT session_id)::int AS sessions,
           coalesce(sum(duration_ms), 0)::bigint AS spent, min(created_at) AS first_at,
           max(created_at) AS last_at
         FROM healing_events h WHERE ${where} AND h.created_at > now() - make_interval(days => $6::int)`,
        ...args,
        notOn,
        days,
      ),
      this.db.$queryRawUnsafe(
        `SELECT date_trunc('day', created_at) AS day, count(*)::int AS heals FROM healing_events h
         WHERE ${where} AND h.created_at > now() - make_interval(days => $6::int) GROUP BY 1 ORDER BY 1`,
        ...args,
        notOn,
        days,
      ),
      this.db.$queryRawUnsafe(
        `SELECT healed_selector, healed_strategy, count(*)::int AS n, avg(confidence) AS confidence,
           array_agg(DISTINCT tier) AS methods
         FROM healing_events h WHERE ${where} AND h.created_at > now() - make_interval(days => $6::int)
           -- A place on the screen (OCR, Visual AI) is no locator to paste into a test.
           AND h.healed_strategy = 'xpath'
         GROUP BY 1, 2 ORDER BY n DESC LIMIT 10`,
        ...args,
        notOn,
        days,
      ),
      this.db.$queryRawUnsafe(
        `SELECT platform, count(*)::int AS n FROM healing_events h
         WHERE ${where} AND h.created_at > now() - make_interval(days => $6::int) GROUP BY 1`,
        ...args,
        notOn,
        days,
      ),
      this.db.$queryRawUnsafe(
        `SELECT id, session_id, command_id, device_udid, platform, healed_selector, healed_strategy,
           confidence, tier, created_at FROM healing_events h WHERE ${where}
         ORDER BY created_at DESC LIMIT 20`,
        ...args,
        notOn,
      ),
      this.db.$queryRawUnsafe(
        `SELECT ${STATE_COLUMNS} FROM selector_states st WHERE st.organization_id = $1
           AND st.app_id = $2 AND st.strategy = $3 AND st.selector = $4`,
        ...args,
      ),
    ]);
    if (!state && recent.length === 0) return null;
    const activity = state
      ? await this.db.selectorEvent.findMany({
          where: { stateId: state.id },
          orderBy: { createdAt: 'desc' },
          take: 50,
        })
      : [];
    const total = totals.heals || 1;
    return {
      ...key,
      days,
      heals: totals.heals,
      sessions: totals.sessions,
      timeSpentMs: Number(totals.spent),
      firstHealedAt: iso(totals.first_at),
      lastHealedAt: iso(totals.last_at),
      daily: daily.map((d) => ({ day: iso(d.day), heals: d.heals })),
      suggestions: suggestions.map((s) => ({
        selector: s.healed_selector,
        strategy: s.healed_strategy,
        count: s.n,
        share: s.n / total,
        methods: s.methods,
        averageConfidence: Number(s.confidence),
      })),
      platforms: Object.fromEntries(platforms.map((p) => [p.platform, p.n])),
      recent: recent.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        commandId: r.command_id,
        deviceUdid: r.device_udid,
        platform: r.platform,
        healedSelector: r.healed_selector,
        healedStrategy: r.healed_strategy,
        confidence: r.confidence,
        tier: r.tier,
        createdAt: iso(r.created_at),
      })),
      state: stateView(state),
      activity: activity.map((e: any) => ({
        action: e.action,
        actor: e.actorId ? { type: e.actorType, id: e.actorId } : null,
        reason: e.reason,
        at: e.createdAt.toISOString(),
      })),
    };
  }

  /** What was learnt for a selector: its type and which identity attributes, never their values. */
  async fingerprintView(orgId: string, key: SelectorKey, platform?: string) {
    const rows = await this.db.locatorFingerprint.findMany({
      where: {
        organizationId: orgId,
        appId: key.appId,
        strategy: key.strategy,
        selector: key.selector,
        ...(platform ? { platform } : {}),
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!rows.length) return null;
    const row = rows[0];
    const identity = Object.keys(row.attributes ?? {}).filter(
      (k) => !['x', 'y', 'width', 'height'].includes(k),
    );
    return {
      platform: row.platform,
      appId: row.appId,
      strategy: row.strategy,
      selector: row.selector,
      learntAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      type: row.nodeName,
      hasIdentity: identity.length > 0,
      identityAttributes: identity,
      platforms: rows.map((r: any) => r.platform),
    };
  }

  // ── Decisions ─────────────────────────────────────────────────────────────

  /** Mark fixed, cancel the verification, mute or unmute, audited; 409 from the wrong state. */
  async act(principal: Principal, key: SelectorKey, action: SelectorAction, reason: string | null) {
    const orgId = principal.orgId;
    const actor = actorOf(principal);
    return audited(
      this.audit,
      {
        orgId,
        action: `selector.${action}` as AuditAction,
        actor,
        target: { type: 'selector', id: `${key.strategy} ${key.selector}`.slice(0, 200) },
        detail: { appId: key.appId || null, note: reason },
      },
      async () => {
        const view = await this.db.$transaction(async (tx: any) => {
          const known = await tx.healingEvent.findFirst({
            where: { organizationId: orgId, ...key },
            select: { id: true },
          });
          const existing = await tx.selectorState.findUnique({
            where: { organizationId_appId_strategy_selector: { organizationId: orgId, ...key } },
            select: { id: true },
          });
          if (!known && !existing) {
            throw new SelectorStateError(404, 'not_found', 'Selector not found');
          }
          await tx.$executeRawUnsafe(
            `INSERT INTO selector_states (id, organization_id, app_id, strategy, selector)
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            orgId,
            key.appId,
            key.strategy,
            key.selector,
          );
          const [row]: StateRow[] = await tx.$queryRawUnsafe(
            `SELECT * FROM selector_states WHERE organization_id = $1 AND app_id = $2
               AND strategy = $3 AND selector = $4 FOR UPDATE`,
            orgId,
            key.appId,
            key.strategy,
            key.selector,
          );
          const from = row.status;
          const allowed: Record<SelectorAction, SelectorStatus[]> = {
            mark_fixed: ['active', 'resolved'],
            cancel_verification: ['pending'],
            mute: ['active', 'pending', 'resolved'],
            unmute: ['muted'],
          };
          if (!allowed[action].includes(from)) {
            throw new SelectorStateError(
              409,
              'invalid_transition',
              `Cannot ${action.replace('_', ' ')} a selector that is ${from}`,
              from,
            );
          }
          // Postgres's clock, as `selector_finds.found_at`: a fix stamped by a Hub running ahead
          // would not count the clean builds right after it.
          const [{ now }]: { now: Date }[] = await tx.$queryRawUnsafe(
            `SELECT now() AT TIME ZONE 'utc' AS now`,
          );
          const data: Record<SelectorAction, any> = {
            mark_fixed: {
              status: 'pending',
              fixedAt: now,
              fixedByType: actor.type,
              fixedById: actor.id,
              resolvedAt: null,
            },
            cancel_verification: {
              status: 'active',
              fixedAt: null,
              fixedByType: null,
              fixedById: null,
            },
            mute: {
              status: 'muted',
              mutedAt: now,
              mutedByType: actor.type,
              mutedById: actor.id,
              muteReason: reason,
            },
            unmute: {
              status: 'active',
              mutedAt: null,
              mutedByType: null,
              mutedById: null,
              muteReason: null,
              fixedAt: null,
              resolvedAt: null,
            },
          };
          await tx.selectorState.update({
            where: { id: row.id },
            data: { ...data[action], lastEventAt: now },
          });
          // A new fix is verified by builds after it only.
          if (action === 'mark_fixed')
            await tx.selectorFind.deleteMany({ where: { stateId: row.id } });
          const events: Record<SelectorAction, string> = {
            mark_fixed: 'marked_fixed',
            cancel_verification: 'verification_cancelled',
            mute: 'muted',
            unmute: 'unmuted',
          };
          await tx.selectorEvent.create({
            data: {
              stateId: row.id,
              action: events[action],
              actorType: actor.type,
              actorId: actor.id,
              reason,
            },
          });
          const [after]: StateRow[] = await tx.$queryRawUnsafe(
            `SELECT ${STATE_COLUMNS} FROM selector_states st WHERE st.id = $1`,
            row.id,
          );
          return stateView(after);
        });
        this.pending.delete(orgId);
        return view;
      },
    );
  }
}
