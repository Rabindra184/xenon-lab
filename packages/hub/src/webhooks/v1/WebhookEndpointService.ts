import { randomBytes, randomUUID } from 'crypto';
import type { AuditSink } from '../../audit/AuditService';
import { EVENT_NAMES, WEBHOOK_EVENTS, isWebhookEvent, type WebhookEvent } from './events';
import { postOnce, urlProblem } from './outbound';
import { requestFor, type Sender } from './WebhookWorker';

/** A refused request: its HTTP status, a code for clients, and a message for people. */
export class WebhookError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WebhookError';
  }
}

const MAX_PER_ORG = 50;
const MAX_URL = 2048;
const MAX_NAME = 100;
const MAX_TEMPLATE = 8192;
/** The cap `xenon_webhook_enqueue` stops queueing at (the migration says the same). */
export const BACKLOG_CAP = 1000;
const FORMATS = new Set(['json', 'slack']);
const DELIVERY_STATUSES = new Set(['pending', 'sending', 'delivered', 'failed']);

export interface WebhookView {
  id: string;
  name: string;
  /** Scheme and host only: the rest of a webhook URL is often its credential. */
  url: string;
  events: WebhookEvent[];
  format: string;
  template: string | null;
  active: boolean;
  disabledReason: string | null;
  createdAt: string;
  updatedAt: string;
  health: {
    consecutiveFailures: number;
    failingSince: string | null;
    pausedUntil: string | null;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
  };
  /** Deliveries waiting; at `BACKLOG_CAP` no new event is queued for this webhook. */
  backlog: { waiting: number; full: boolean };
}

export interface DeliveryView {
  id: string;
  eventId: string;
  event: string;
  status: string;
  attempts: number;
  payload: unknown;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  responseStatus: number | null;
  error: string | null;
}

export interface TestResult {
  delivered: boolean;
  event: WebhookEvent;
  status: number | null;
  error: string | null;
  durationMs: number;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** `https://hooks.slack.com/…`: enough to tell webhooks apart, nothing that grants access. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '…';
  }
}

const newSecret = () => `whsec_${randomBytes(32).toString('base64url')}`;

export interface WebhookEndpointServiceOptions {
  audit?: AuditSink;
  allowPrivate: boolean;
  send?: Sender;
}

/**
 * The v1 webhooks of an organisation (ADR-0028). Every method takes the organisation; another
 * organisation's webhook is answered as unknown. The URL and the signing secret are bearer
 * secrets: neither is logged, audited or returned after creation, except the secret on rotation.
 */
export class WebhookEndpointService {
  private readonly send: Sender;

  constructor(
    private readonly db: any,
    private readonly options: WebhookEndpointServiceOptions,
  ) {
    this.send = options.send ?? postOnce;
  }

  /** The events a webhook can subscribe to, with what each carries. */
  events(): { name: WebhookEvent; when: string; fields: string[] }[] {
    return EVENT_NAMES.map((name) => ({
      name,
      when: WEBHOOK_EVENTS[name].when,
      fields: WEBHOOK_EVENTS[name].fields,
    }));
  }

  async list(orgId: string): Promise<WebhookView[]> {
    const rows = await this.db.webhookEndpoint.findMany({
      where: { organizationId: orgId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const backlog = await this.backlogOf(rows.map((r: any) => r.id));
    return rows.map((r: any) => this.view(r, backlog.get(r.id) ?? 0));
  }

  async get(orgId: string, id: string): Promise<WebhookView | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    return this.view(row, (await this.backlogOf([row.id])).get(row.id) ?? 0);
  }

  async create(
    orgId: string,
    creator: { type: string; id: string },
    body: Record<string, unknown>,
  ): Promise<{ webhook: WebhookView; secret: string }> {
    const url = this.url(body.url, true)!;
    const fields = {
      name: this.name(body.name) ?? new URL(url).host,
      url,
      events: this.eventList(body.events, true)!,
      format: this.format(body.format) ?? 'json',
      template: this.template(body.template) ?? null,
      active: this.flag(body.active) ?? true,
    };
    const count = await this.db.webhookEndpoint.count({ where: { organizationId: orgId } });
    if (count >= MAX_PER_ORG) {
      throw new WebhookError(
        409,
        'too_many_webhooks',
        `an organisation has at most ${MAX_PER_ORG} webhooks`,
      );
    }
    const secret = newSecret();
    const row = await this.db.webhookEndpoint.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        ...fields,
        secret,
        createdByType: creator.type,
        createdById: creator.id,
      },
    });
    await this.audit(orgId, 'webhook.create', row);
    return { webhook: this.view(row, 0), secret };
  }

  async update(
    orgId: string,
    id: string,
    body: Record<string, unknown>,
  ): Promise<WebhookView | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    const data: Record<string, unknown> = {};
    const name = this.name(body.name);
    if (name !== undefined) data.name = name;
    const url = this.url(body.url, false);
    if (url !== undefined) data.url = url;
    const events = this.eventList(body.events, false);
    if (events !== undefined) data.events = events;
    const format = this.format(body.format);
    if (format !== undefined) data.format = format;
    if (body.template !== undefined) data.template = this.template(body.template) ?? null;
    const active = this.flag(body.active);
    if (active === true && !row.active) {
      // Turned on again: it starts with a clean record.
      Object.assign(data, {
        active: true,
        disabledReason: null,
        consecutiveFailures: 0,
        failingSince: null,
        pausedUntil: null,
      });
    } else if (active === false) {
      data.active = false;
    }
    const updated = await this.db.$transaction(async (tx: any) => {
      const next = await tx.webhookEndpoint.update({ where: { id: row.id }, data });
      // An endpoint turned off gives up what it had queued, and one turned on again starts
      // empty, so no event from while it was off is ever sent late. A claim still in flight
      // ends as failed when it comes back (WebhookWorker).
      if ((active === false && row.active) || (active === true && !row.active)) {
        // A claim has run out by Postgres's clock, the one the worker sets it by.
        await tx.$executeRaw`
          UPDATE webhook_deliveries
             SET status = 'failed', error = 'endpoint_disabled',
                 claim_token = NULL, claimed_until = NULL
           WHERE endpoint_id = ${row.id}
             AND (status = 'pending'
                  OR (status = 'sending' AND claimed_until <= (now() AT TIME ZONE 'utc')))`;
      }
      return next;
    });
    await this.audit(orgId, 'webhook.update', updated, {
      changed: Object.keys(data).sort().join(','),
    });
    return this.get(orgId, id);
  }

  async delete(orgId: string, id: string): Promise<boolean> {
    const row = await this.find(orgId, id);
    if (!row) return false;
    await this.db.webhookEndpoint.delete({ where: { id: row.id } });
    await this.audit(orgId, 'webhook.delete', row);
    return true;
  }

  async rotateSecret(orgId: string, id: string): Promise<{ secret: string } | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    const secret = newSecret();
    await this.db.webhookEndpoint.update({ where: { id: row.id }, data: { secret } });
    await this.audit(orgId, 'webhook.rotate_secret', row);
    return { secret };
  }

  /**
   * Send one sample event now, signed like any other, and say what came back: the status and
   * how long it took, never the body. Works on a webhook that is turned off.
   */
  async test(orgId: string, id: string, body: Record<string, unknown>): Promise<TestResult | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    let event: WebhookEvent = row.events[0] ?? 'session_failed';
    if (body.event !== undefined) {
      if (!isWebhookEvent(body.event)) {
        throw new WebhookError(
          400,
          'unknown_event',
          `event must be one of ${EVENT_NAMES.join(', ')}`,
        );
      }
      event = body.event;
    }
    const result = await this.send(
      requestFor(
        row,
        {
          id: randomUUID(),
          eventId: randomUUID(),
          event,
          payload: WEBHOOK_EVENTS[event].sample(),
          createdAt: new Date(),
        },
        { test: true },
      ),
      { allowPrivate: this.options.allowPrivate },
    );
    await this.options.audit?.record({
      orgId,
      action: 'webhook.test',
      target: { type: 'webhook', id: row.id },
      outcome: result.ok ? 'success' : 'failure',
      reason: result.error,
      detail: { event },
    });
    return {
      delivered: result.ok,
      event,
      status: result.status,
      error: result.error,
      durationMs: result.durationMs,
    };
  }

  async deliveries(
    orgId: string,
    id: string,
    query: { status?: unknown; limit?: unknown; before?: unknown },
  ): Promise<{ deliveries: DeliveryView[]; nextBefore: string | null } | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    const status =
      typeof query.status === 'string' && query.status !== '' ? query.status : undefined;
    if (status !== undefined && !DELIVERY_STATUSES.has(status)) {
      throw new WebhookError(
        400,
        'invalid_status',
        `status must be one of ${[...DELIVERY_STATUSES].join(', ')}`,
      );
    }
    const limit = Math.min(Math.max(Math.trunc(Number(query.limit) || 50), 1), 200);
    let before: Date | undefined;
    if (typeof query.before === 'string' && query.before !== '') {
      before = new Date(query.before);
      if (Number.isNaN(before.getTime()))
        throw new WebhookError(400, 'invalid_before', 'before must be a time');
    }
    const rows = await this.db.webhookEndpointDelivery.findMany({
      where: {
        endpointId: row.id,
        organizationId: orgId,
        ...(status && { status }),
        ...(before && { createdAt: { lt: before } }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      deliveries: page.map((d: any) => this.deliveryView(d)),
      nextBefore: rows.length > limit ? page[page.length - 1].createdAt.toISOString() : null,
    };
  }

  /** Queue a delivered or failed delivery again, with a full set of attempts. */
  async redeliver(orgId: string, id: string, deliveryId: string): Promise<DeliveryView | null> {
    const row = await this.find(orgId, id);
    if (!row) return null;
    const delivery = await this.db.webhookEndpointDelivery.findFirst({
      where: { id: deliveryId, endpointId: row.id, organizationId: orgId },
    });
    if (!delivery) return null;
    if (!row.active) {
      throw new WebhookError(409, 'webhook_off', 'turn the webhook on before sending again');
    }
    // Due by Postgres's clock, the one the worker claims by (WebhookWorker); the Hub's own
    // clock may run ahead of the database's and leave the delivery not yet due.
    const count: number = await this.db.$executeRaw`
      UPDATE webhook_deliveries
         SET status = 'pending', attempts = 0, next_attempt_at = (now() AT TIME ZONE 'utc'),
             error = NULL, response_status = NULL, delivered_at = NULL
       WHERE id = ${delivery.id} AND status IN ('delivered', 'failed')`;
    if (count === 0) throw new WebhookError(409, 'already_queued', 'the delivery is still queued');
    await this.options.audit?.record({
      orgId,
      action: 'webhook.redeliver',
      target: { type: 'webhook', id: row.id },
      detail: { delivery: delivery.id, event: delivery.event },
    });
    return this.deliveryView(
      await this.db.webhookEndpointDelivery.findUnique({ where: { id: delivery.id } }),
    );
  }

  // ── helpers ──

  private find(orgId: string, id: string): Promise<any | null> {
    return this.db.webhookEndpoint.findFirst({ where: { id, organizationId: orgId } });
  }

  private async backlogOf(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.webhookEndpointDelivery.groupBy({
      by: ['endpointId'],
      where: { endpointId: { in: ids }, status: { in: ['pending', 'sending'] } },
      _count: { _all: true },
    });
    return new Map(rows.map((r: any) => [r.endpointId, r._count._all]));
  }

  private view(row: any, waiting: number): WebhookView {
    return {
      id: row.id,
      name: row.name,
      url: redactUrl(row.url),
      events: row.events,
      format: row.format,
      template: row.template,
      active: row.active,
      disabledReason: row.disabledReason,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      health: {
        consecutiveFailures: row.consecutiveFailures,
        failingSince: iso(row.failingSince),
        pausedUntil: iso(row.pausedUntil),
        lastSuccessAt: iso(row.lastSuccessAt),
        lastFailureAt: iso(row.lastFailureAt),
      },
      backlog: { waiting, full: waiting >= BACKLOG_CAP },
    };
  }

  private deliveryView(d: any): DeliveryView {
    return {
      id: d.id,
      eventId: d.eventId,
      event: d.event,
      status: d.status,
      attempts: d.attempts,
      payload: d.payload,
      createdAt: d.createdAt.toISOString(),
      lastAttemptAt: iso(d.lastAttemptAt),
      nextAttemptAt: d.status === 'pending' ? iso(d.nextAttemptAt) : null,
      deliveredAt: iso(d.deliveredAt),
      responseStatus: d.responseStatus,
      error: d.error,
    };
  }

  /** Audited with its name, events and format: never its URL, secret or template. */
  private async audit(orgId: string, action: any, row: any, extra: Record<string, string> = {}) {
    await this.options.audit?.record({
      orgId,
      action,
      target: { type: 'webhook', id: row.id },
      detail: {
        name: row.name,
        events: (row.events ?? []).join(','),
        format: row.format,
        active: row.active,
        ...extra,
      },
    });
  }

  private url(value: unknown, required: boolean): string | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_URL) {
      throw new WebhookError(
        400,
        'invalid_url',
        `url must be an http(s) URL of at most ${MAX_URL} characters`,
      );
    }
    const problem = urlProblem(value.trim(), this.options.allowPrivate);
    if (problem) throw new WebhookError(400, 'invalid_url', `url ${problem}`);
    return value.trim();
  }

  private name(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.trim() === '' || value.trim().length > MAX_NAME) {
      throw new WebhookError(
        400,
        'invalid_name',
        `name must be text of at most ${MAX_NAME} characters`,
      );
    }
    return value.trim();
  }

  private eventList(value: unknown, required: boolean): WebhookEvent[] | undefined {
    if (value === undefined && !required) return undefined;
    if (!Array.isArray(value) || value.length === 0) {
      throw new WebhookError(
        400,
        'invalid_events',
        'events must be a non-empty list of event names',
      );
    }
    const unknown = value.filter((v) => !isWebhookEvent(v));
    if (unknown.length > 0) {
      throw new WebhookError(
        400,
        'unknown_event',
        `events must be among ${EVENT_NAMES.join(', ')}`,
      );
    }
    return [...new Set(value as WebhookEvent[])];
  }

  private format(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !FORMATS.has(value)) {
      throw new WebhookError(400, 'invalid_format', 'format must be json or slack');
    }
    return value;
  }

  private template(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > MAX_TEMPLATE) {
      throw new WebhookError(
        400,
        'invalid_template',
        `template must be text of at most ${MAX_TEMPLATE} characters`,
      );
    }
    return value;
  }

  private flag(value: unknown): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean')
      throw new WebhookError(400, 'invalid_active', 'active must be true or false');
    return value;
  }
}
