import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { actorOf, upgradeIp } from '../audit/context';
import { extractCredential, type Credential } from '../auth/credentials';
import { can, type Principal } from '../auth/principal';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
import { safeEqual } from '../auth/secrets';
import { actsOnOthersSessions } from '../auth/sessionOwnership';
import { hashCredential } from '../node-gateway/NodeGateway';
import {
  admitNodeChannel,
  certificateMatchesPin,
  refuseUpgrade,
  type NodeChannelMode,
} from '../node-gateway/NodeTls';
import {
  FRAME_ACK,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_OPENED,
  MAX_HOST_ENTRIES,
  MAX_STREAMS_PER_CHANNEL,
  decodeFrame,
  type FrameType,
  encodeFrame,
  formatHostRule,
  hostAllowed,
  parseHostRule,
  parseTarget,
} from './frames';
import { claimUpgrade } from '../http/upgradeClaim';

const log = createLogger('NetworkTunnels');

/** Where a tester's client attaches: `/xenon/api/v1/network-tunnels/<id>/connect`. */
export const CLIENT_PATH = /^\/xenon\/api\/v1\/network-tunnels\/([^/]+)\/connect$/;

export const DEFAULT_TUNNEL_TTL_MS = 24 * 60 * 60_000;
export const MAX_TUNNEL_TTL_MS = 7 * 24 * 60 * 60_000;
/** A leg whose unsent bytes pass this is dropped, so a stalled peer cannot grow the Hub's memory. */
export const MAX_LEG_BUFFER_BYTES = 8 * 1024 * 1024;

export interface TunnelRecord {
  id: string;
  orgId: string;
  name: string;
  hosts: string[];
  createdBy: { type: string; id: string };
  expiresAt: Date;
  closedAt: Date | null;
  closedReason: string | null;
  createdAt: Date;
  connected: boolean;
}

/** Why a tunnel was refused to a caller. `unknown` covers another organisation's tunnel too. */
export type UseRefusal = 'unknown' | 'not_owner' | 'closed' | 'not_connected';

export class TunnelInputError extends Error {}

export interface NetworkTunnelOptions {
  db: any;
  resolver: Pick<PrincipalResolver, 'resolve'>;
  audit?: AuditSink;
  trustProxy?: boolean;
  /** How often an attached client's credential is resolved again. */
  recheckMs?: number;
  /** How often expired tunnels are closed. */
  sweepMs?: number;
}

interface Stats {
  streams: number;
  refused: number;
  bytesToPhone: number;
  bytesFromPhone: number;
}

/** The tester's client, attached to one tunnel. */
interface Client {
  ws: WebSocket;
  tunnelId: string;
  orgId: string;
  principal: Principal;
  credential: Credential | null;
  /** Client-side stream id → link. */
  streams: Map<number, Link>;
  nextStream: number;
  timer: NodeJS.Timeout | null;
  ip: string | null;
  stats: Stats;
}

/** One session's channel from the device's Node. */
interface Channel {
  id: string;
  tunnelId: string;
  orgId: string;
  nodeId: string;
  sessionId: string;
  udid: string;
  /** The tunnel's allowlist when the session was granted it. */
  hosts: string[];
  ws: WebSocket | null;
  /** Node-side stream id → link. */
  streams: Map<number, Link>;
  connected: Promise<void>;
  resolveConnected: () => void;
  rejectConnected: (err: Error) => void;
}

interface Link {
  channel: Channel;
  nodeStream: number;
  client: Client;
  clientStream: number;
}

export interface ChannelGrant {
  channelId: string;
  hosts: string[];
  connected: Promise<void>;
}

function toRecord(row: any, connected: boolean): TunnelRecord {
  return {
    id: row.id,
    orgId: row.organizationId,
    name: row.name,
    hosts: row.hosts,
    createdBy: { type: row.createdByType, id: row.createdById },
    expiresAt: row.expiresAt,
    closedAt: row.closedAt,
    closedReason: row.closedReason,
    createdAt: row.createdAt,
    connected,
  };
}

function isOwner(p: Principal, row: { createdByType: string; createdById: string }): boolean {
  return row.createdByType === p.actor.type && row.createdById === p.actor.id;
}

/** Canonical allowlist, or a TunnelInputError naming the first bad entry. */
export function parseHosts(hosts: unknown): string[] {
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_HOST_ENTRIES) {
    throw new TunnelInputError(
      `hosts must be a list of 1 to ${MAX_HOST_ENTRIES} host:port entries`,
    );
  }
  const out: string[] = [];
  for (const entry of hosts) {
    const rule = parseHostRule(entry);
    if (!rule) {
      throw new TunnelInputError(
        `hosts entry ${JSON.stringify(String(entry).slice(0, 80))} is not host:port ` +
          '(host exact, *.suffix or *; port a number or *)',
      );
    }
    const text = formatHostRule(rule);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

/**
 * Private-network tunnels (ADR-0025). A tester's client attaches over a WebSocket it opens with
 * its API key; a device's Node opens one channel per Appium session that uses the tunnel. This
 * service relays streams between the two and never dials anything itself, so a phone reaches only
 * what the tester's client chooses to dial.
 */
export class NetworkTunnelService {
  private readonly db: any;
  private readonly resolver: NetworkTunnelOptions['resolver'];
  private readonly audit: AuditSink | undefined;
  private readonly trustProxy: boolean;
  private readonly recheckMs: number;
  private readonly sweepMs: number;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  /** Tunnel id → its attached client. */
  private readonly clients = new Map<string, Client>();
  /** Channel id → channel. */
  private readonly channels = new Map<string, Channel>();
  private readonly listeners: Array<[http.Server, (...args: any[]) => void]> = [];
  private sweepTimer: NodeJS.Timeout | null = null;
  private mtls = false;

  constructor(options: NetworkTunnelOptions) {
    this.db = options.db;
    this.resolver = options.resolver;
    this.audit = options.audit;
    this.trustProxy = options.trustProxy === true;
    this.recheckMs = options.recheckMs ?? 2_000;
    this.sweepMs = options.sweepMs ?? 30_000;
  }

  // ── Records ───────────────────────────────────────────────────────────────

  async create(
    p: Principal,
    input: { name?: unknown; hosts: unknown; ttlMs?: number },
  ): Promise<TunnelRecord> {
    const hosts = parseHosts(input.hosts);
    const name =
      input.name === undefined ? 'tunnel' : typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 200) {
      throw new TunnelInputError('name must be a string of 1 to 200 characters');
    }
    const ttlMs = input.ttlMs ?? DEFAULT_TUNNEL_TTL_MS;
    const row = await this.db.networkTunnel.create({
      data: {
        id: randomUUID(),
        organizationId: p.orgId,
        name,
        hosts,
        createdByType: p.actor.type,
        createdById: p.actor.id,
        expiresAt: new Date(Date.now() + ttlMs),
      },
    });
    await this.audit?.record({
      orgId: p.orgId,
      action: 'network_tunnel.create',
      actor: actorOf(p),
      target: { type: 'network_tunnel', id: row.id },
      detail: { name, hosts: hosts.join(','), expiresAt: row.expiresAt.toISOString() },
    });
    return toRecord(row, false);
  }

  async list(orgId: string): Promise<TunnelRecord[]> {
    const rows = await this.db.networkTunnel.findMany({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return rows.map((r: any) => toRecord(r, this.clients.has(r.id)));
  }

  async get(orgId: string, id: string): Promise<TunnelRecord | null> {
    const row = await this.findInOrg(orgId, id);
    return row ? toRecord(row, this.clients.has(row.id)) : null;
  }

  /**
   * Close a tunnel: its owner, or someone who may act on others' sessions (org and platform
   * admins). Null when the caller's organisation has no such tunnel; 'forbidden' for someone else's.
   */
  async closeTunnel(p: Principal, id: string): Promise<TunnelRecord | null | 'forbidden'> {
    const row = await this.findInOrg(p.orgId, id);
    if (!row) return null;
    if (!isOwner(p, row) && !actsOnOthersSessions(p)) return 'forbidden';
    const closed = row.closedAt
      ? row
      : await this.db.networkTunnel.update({
          where: { id },
          data: { closedAt: new Date(), closedReason: 'deleted' },
        });
    if (!row.closedAt) {
      await this.audit?.record({
        orgId: p.orgId,
        action: 'network_tunnel.close',
        actor: actorOf(p),
        target: { type: 'network_tunnel', id },
        reason: 'deleted',
        detail: { name: row.name },
      });
    }
    this.dropClient(id, 'tunnel closed');
    return toRecord(closed, false);
  }

  isConnected(tunnelId: string): boolean {
    return this.clients.has(tunnelId);
  }

  private async findInOrg(orgId: string, id: string): Promise<any | null> {
    if (typeof id !== 'string' || id.length > 100) return null;
    return this.db.networkTunnel.findFirst({ where: { id, organizationId: orgId } });
  }

  private usable(row: any): boolean {
    return !row.closedAt && row.expiresAt.getTime() > Date.now();
  }

  // ── Use by a session ──────────────────────────────────────────────────────

  /**
   * Whether `p` may give its new session this tunnel: same organisation (else `unknown`, exactly
   * like a missing one), created by `p` itself (no admin exception), open, and with its client
   * attached. A refusal is audited; nothing is leased yet when this runs.
   */
  async authorizeUse(
    p: Principal,
    tunnelId: string,
  ): Promise<{ ok: true; tunnel: TunnelRecord } | { ok: false; refusal: UseRefusal }> {
    const row = await this.findInOrg(p.orgId, tunnelId);
    let refusal: UseRefusal | null = null;
    if (!row) refusal = 'unknown';
    else if (!isOwner(p, row)) refusal = 'not_owner';
    else if (!this.usable(row)) refusal = 'closed';
    else if (!this.clients.has(row.id)) refusal = 'not_connected';
    if (refusal) {
      // Another organisation's tunnel leaves no trace in that organisation.
      if (row) {
        await this.audit?.record({
          orgId: p.orgId,
          action: 'network_tunnel.use',
          actor: actorOf(p),
          outcome: 'failure',
          target: { type: 'network_tunnel', id: row.id },
          reason: refusal,
        });
      }
      return { ok: false, refusal };
    }
    return { ok: true, tunnel: toRecord(row, true) };
  }

  /** Record that a session was refused the tunnel after allocation (e.g. an iPhone). */
  async refuseAfterAllocation(
    p: Principal,
    tunnelId: string,
    reason: string,
    detail: { sessionId: string; udid: string },
  ): Promise<void> {
    await this.audit?.record({
      orgId: p.orgId,
      action: 'network_tunnel.use',
      actor: actorOf(p),
      outcome: 'failure',
      target: { type: 'network_tunnel', id: tunnelId },
      reason,
      detail,
    });
  }

  /** Issue a channel id for one session's Node; only that Node may open it. */
  openChannel(input: {
    tunnel: TunnelRecord;
    nodeId: string;
    sessionId: string;
    udid: string;
  }): ChannelGrant {
    let resolveConnected!: () => void;
    let rejectConnected!: (err: Error) => void;
    const connected = new Promise<void>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    connected.catch(() => undefined);
    const channel: Channel = {
      id: randomUUID(),
      tunnelId: input.tunnel.id,
      orgId: input.tunnel.orgId,
      nodeId: input.nodeId,
      sessionId: input.sessionId,
      udid: input.udid,
      hosts: [...input.tunnel.hosts],
      ws: null,
      streams: new Map(),
      connected,
      resolveConnected,
      rejectConnected,
    };
    this.channels.set(channel.id, channel);
    return { channelId: channel.id, hosts: input.tunnel.hosts, connected };
  }

  /** The session the channel served has ended. */
  closeChannel(channelId: string, reason: string): void {
    const channel = this.channels.get(channelId);
    if (!channel) return;
    this.channels.delete(channelId);
    channel.rejectConnected(new Error(reason));
    for (const link of [...channel.streams.values()]) this.endLink(link, reason, 'node');
    channel.ws?.close(1000, 'session ended');
  }

  /** Audit a session that now uses the tunnel. */
  async recordUse(
    p: Principal,
    tunnelId: string,
    detail: {
      sessionId: string;
      udid: string;
      ports: string;
      proxy: boolean;
      platform: 'android' | 'ios';
    },
  ): Promise<void> {
    await this.audit?.record({
      orgId: p.orgId,
      action: 'network_tunnel.use',
      actor: actorOf(p),
      target: { type: 'network_tunnel', id: tunnelId },
      detail,
    });
  }

  // ── Listeners ─────────────────────────────────────────────────────────────

  /**
   * Serve clients on `server`, and Node channels on `server` or, with `nodeServer` (the mutual-TLS
   * Node listener, ADR-0016), there only.
   */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, (req, socket, head) =>
      this.onUpgrade(req, socket, head, nodeServer ? 'closed' : 'plain', true),
    );
    if (nodeServer)
      this.listen(nodeServer, (req, socket, head) =>
        this.onUpgrade(req, socket, head, 'mtls', false),
      );
    this.sweepTimer = setInterval(() => void this.sweep().catch(() => undefined), this.sweepMs);
    this.sweepTimer.unref();
  }

  private listen(server: http.Server, handler: (...args: any[]) => void): void {
    server.on('upgrade', handler);
    this.listeners.push([server, handler]);
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const [server, handler] of this.listeners.splice(0)) server.off('upgrade', handler);
    for (const id of [...this.channels.keys()]) this.closeChannel(id, 'hub shutting down');
    for (const id of [...this.clients.keys()]) this.dropClient(id, 'hub shutting down');
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private onUpgrade(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    nodeMode: NodeChannelMode,
    clients: boolean,
  ): void {
    const path = (req.url ?? '').split('?')[0];
    if (path.startsWith(nodeProtocol.NODE_NET_WS_PREFIX)) {
      claimUpgrade(req);
      let channelId: string;
      try {
        channelId = decodeURIComponent(path.slice(nodeProtocol.NODE_NET_WS_PREFIX.length));
      } catch {
        return refuseUpgrade(socket, 400, 'Bad Request');
      }
      const admitted = admitNodeChannel(req, socket, nodeMode);
      if (!admitted) return;
      void this.acceptNode(req, socket, head, channelId, admitted.certificateSha256);
      return;
    }
    if (!clients) return;
    const match = CLIENT_PATH.exec(path);
    if (!match) return;
    claimUpgrade(req);
    let tunnelId: string;
    try {
      tunnelId = decodeURIComponent(match[1]);
    } catch {
      return refuseUpgrade(socket, 400, 'Bad Request');
    }
    void this.acceptClient(req, socket, head, tunnelId);
  }

  // ── Client end ────────────────────────────────────────────────────────────

  private async acceptClient(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    tunnelId: string,
  ): Promise<void> {
    try {
      const credential = extractCredential(req);
      let principal: Principal | null;
      try {
        principal = await this.resolver.resolve(credential);
      } catch (err) {
        log.error(`Authentication unavailable for a tunnel client: ${(err as Error)?.message}`);
        return refuseUpgrade(socket, 503, 'Service Unavailable');
      }
      if (!principal) return refuseUpgrade(socket, 401, 'Unauthorized');
      // A machine credential only: a browser's cookie rides along on cross-site upgrades.
      if (principal.via !== 'key' && principal.via !== 'bootstrap') {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      if (!can(principal, 'network_tunnels:use')) return refuseUpgrade(socket, 403, 'Forbidden');
      const row = await this.findInOrg(principal.orgId, tunnelId);
      if (!row) return refuseUpgrade(socket, 404, 'Not Found');
      // Only the tunnel's creator serves it: nobody else may stand in for their network.
      if (!isOwner(principal, row)) {
        await this.audit?.record({
          orgId: principal.orgId,
          action: 'network_tunnel.connect',
          actor: actorOf(principal),
          outcome: 'failure',
          target: { type: 'network_tunnel', id: row.id },
          reason: 'not_owner',
          ip: upgradeIp(req, this.trustProxy),
        });
        return refuseUpgrade(socket, 403, 'Forbidden');
      }
      if (!this.usable(row)) return refuseUpgrade(socket, 410, 'Gone');
      if (this.clients.has(row.id)) return refuseUpgrade(socket, 409, 'Conflict');
      const ip = upgradeIp(req, this.trustProxy);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (this.clients.has(row.id)) return ws.close(1008, 'already connected');
        const client: Client = {
          ws,
          tunnelId: row.id,
          orgId: row.organizationId,
          principal: principal!,
          credential,
          streams: new Map(),
          nextStream: 1,
          timer: null,
          ip,
          stats: { streams: 0, refused: 0, bytesToPhone: 0, bytesFromPhone: 0 },
        };
        this.clients.set(row.id, client);
        ws.on('message', (data, isBinary) => {
          if (!isBinary) return;
          this.fromClient(client, data as Buffer);
        });
        ws.on('close', () => this.onClientGone(client));
        ws.on('error', (err) => log.warn(`Tunnel client ${row.id}: ${err.message}`));
        client.timer = setInterval(() => void this.recheck(client), this.recheckMs);
        client.timer.unref();
        void this.audit?.record({
          orgId: row.organizationId,
          action: 'network_tunnel.connect',
          actor: actorOf(principal!),
          target: { type: 'network_tunnel', id: row.id },
          ip,
        });
        log.info(`Tunnel ${row.id} client connected`);
      });
    } catch (err) {
      log.error(`Tunnel client for ${tunnelId} failed: ${(err as Error).message}`);
      refuseUpgrade(socket, 500, 'Internal Server Error');
    }
  }

  /** A revoked key, a closed or expired tunnel, or a lost permission drops the client. */
  private async recheck(client: Client): Promise<void> {
    if (this.clients.get(client.tunnelId) !== client) return;
    let principal: Principal | null;
    try {
      principal = await this.resolver.resolve(client.credential, { touch: false });
    } catch {
      return; // a database blip keeps the client; checked again next tick
    }
    const row = await this.db.networkTunnel
      .findUnique({ where: { id: client.tunnelId } })
      .catch(() => undefined);
    if (row === undefined) return;
    const stillOwner =
      principal !== null &&
      principal.orgId === client.orgId &&
      can(principal, 'network_tunnels:use') &&
      row !== null &&
      isOwner(principal, row);
    if (!stillOwner) this.dropClient(client.tunnelId, 'credential no longer valid');
    else if (!this.usable(row)) this.dropClient(client.tunnelId, 'tunnel closed');
  }

  private dropClient(tunnelId: string, reason: string): void {
    const client = this.clients.get(tunnelId);
    if (!client) return;
    log.info(`Dropping tunnel ${tunnelId} client: ${reason}`);
    client.ws.close(1008, reason.slice(0, 100));
    // 'close' may come late or never from a dead peer; forget it now.
    this.onClientGone(client);
    client.ws.terminate();
  }

  private onClientGone(client: Client): void {
    if (this.clients.get(client.tunnelId) !== client) return;
    this.clients.delete(client.tunnelId);
    if (client.timer) clearInterval(client.timer);
    for (const link of [...client.streams.values()]) {
      this.endLink(link, 'tunnel client disconnected', 'client');
    }
    void this.audit?.record({
      orgId: client.orgId,
      action: 'network_tunnel.disconnect',
      actor: actorOf(client.principal),
      target: { type: 'network_tunnel', id: client.tunnelId },
      ip: client.ip,
      detail: { ...client.stats },
    });
    log.info(`Tunnel ${client.tunnelId} client disconnected`);
  }

  private fromClient(client: Client, data: Buffer): void {
    const frame = decodeFrame(data);
    if (!frame) return;
    const link = client.streams.get(frame.stream);
    if (!link) return;
    switch (frame.type) {
      case FRAME_OPENED:
      case FRAME_ACK:
        this.sendNode(link.channel, frame.type, link.nodeStream, frame.payload);
        break;
      case FRAME_DATA:
        client.stats.bytesToPhone += frame.payload.length;
        this.sendNode(link.channel, FRAME_DATA, link.nodeStream, frame.payload);
        break;
      case FRAME_CLOSE:
        this.unlink(link);
        this.sendNode(link.channel, FRAME_CLOSE, link.nodeStream, frame.payload);
        break;
      default:
        break; // a client never opens streams
    }
  }

  // ── Node end ──────────────────────────────────────────────────────────────

  private async acceptNode(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    channelId: string,
    certificateSha256: string | null,
  ): Promise<void> {
    try {
      const nodeId = req.headers['x-xenon-node-id'];
      const credential = req.headers['x-xenon-node-credential'];
      if (typeof nodeId !== 'string' || typeof credential !== 'string') {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      const node = await this.db.node.findUnique({ where: { id: nodeId } });
      if (!node?.credentialHash || !safeEqual(hashCredential(credential), node.credentialHash)) {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      if (!certificateMatchesPin(node, certificateSha256, this.mtls)) {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      const channel = this.channels.get(channelId);
      // Only a channel the Hub issued to this Node, for a session still running.
      if (!channel || channel.nodeId !== nodeId) return refuseUpgrade(socket, 404, 'Not Found');
      if (channel.ws) return refuseUpgrade(socket, 409, 'Conflict');
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (this.channels.get(channelId) !== channel || channel.ws) {
          return ws.close(1008, 'channel unavailable');
        }
        channel.ws = ws;
        ws.on('message', (data, isBinary) => {
          if (!isBinary) return;
          this.fromNode(channel, data as Buffer);
        });
        ws.on('close', () => {
          for (const link of [...channel.streams.values()]) {
            this.endLink(link, 'device connection lost', 'node');
          }
          if (channel.ws === ws) channel.ws = null;
        });
        ws.on('error', (err) => log.warn(`Network channel ${channel.id}: ${err.message}`));
        channel.resolveConnected();
      });
    } catch (err) {
      log.error(`Network channel ${channelId} failed: ${(err as Error).message}`);
      refuseUpgrade(socket, 500, 'Internal Server Error');
    }
  }

  private fromNode(channel: Channel, data: Buffer): void {
    const frame = decodeFrame(data);
    if (!frame) return;
    if (frame.type === FRAME_OPEN) return this.openFromNode(channel, frame.stream, frame.payload);
    const link = channel.streams.get(frame.stream);
    if (!link) return;
    switch (frame.type) {
      case FRAME_ACK:
        this.sendClient(link.client, FRAME_ACK, link.clientStream, frame.payload);
        break;
      case FRAME_DATA:
        link.client.stats.bytesFromPhone += frame.payload.length;
        this.sendClient(link.client, FRAME_DATA, link.clientStream, frame.payload);
        break;
      case FRAME_CLOSE:
        this.unlink(link);
        this.sendClient(link.client, FRAME_CLOSE, link.clientStream, frame.payload);
        break;
      default:
        break; // the Node never answers OPENED: it opens
    }
  }

  private openFromNode(channel: Channel, nodeStream: number, payload: Buffer): void {
    const refuse = (reason: string) =>
      this.sendNode(channel, FRAME_CLOSE, nodeStream, Buffer.from(reason));
    if (channel.streams.has(nodeStream)) return refuse('stream id in use');
    const client = this.clients.get(channel.tunnelId);
    if (!client) return refuse('tunnel client not connected');
    const target = parseTarget(payload.toString('utf8'));
    // The client is the authority on what it dials; this is the Hub's own second check.
    if (!target || !hostAllowed(channel.hosts, target)) {
      client.stats.refused++;
      return refuse('host not in this tunnel');
    }
    if (channel.streams.size >= MAX_STREAMS_PER_CHANNEL) return refuse('too many streams');
    const clientStream = client.nextStream;
    client.nextStream = client.nextStream >= 0xfffffffe ? 1 : client.nextStream + 1;
    const link: Link = { channel, nodeStream, client, clientStream };
    channel.streams.set(nodeStream, link);
    client.streams.set(clientStream, link);
    client.stats.streams++;
    this.sendClient(client, FRAME_OPEN, clientStream, payload);
  }

  private unlink(link: Link): void {
    link.channel.streams.delete(link.nodeStream);
    link.client.streams.delete(link.clientStream);
  }

  /** End a stream because one side went away; tell the side that is still there. */
  private endLink(link: Link, reason: string, gone: 'node' | 'client'): void {
    this.unlink(link);
    if (gone === 'node')
      this.sendClient(link.client, FRAME_CLOSE, link.clientStream, Buffer.from(reason));
    else this.sendNode(link.channel, FRAME_CLOSE, link.nodeStream, Buffer.from(reason));
  }

  private sendNode(channel: Channel, type: FrameType, stream: number, payload: Buffer): void {
    const ws = channel.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_LEG_BUFFER_BYTES) {
      log.warn(`Network channel ${channel.id} is not reading; dropping it`);
      ws.terminate();
      return;
    }
    ws.send(encodeFrame(type, stream, payload));
  }

  private sendClient(client: Client, type: FrameType, stream: number, payload: Buffer): void {
    const ws = client.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_LEG_BUFFER_BYTES) {
      this.dropClient(client.tunnelId, 'client is not reading');
      return;
    }
    ws.send(encodeFrame(type, stream, payload));
  }

  // ── Expiry ────────────────────────────────────────────────────────────────

  /** Close tunnels past their expiry; their clients are dropped. */
  async sweep(): Promise<void> {
    const expired = await this.db.networkTunnel.findMany({
      where: { closedAt: null, expiresAt: { lte: new Date() } },
      take: 500,
    });
    for (const row of expired) {
      const done = await this.db.networkTunnel.updateMany({
        where: { id: row.id, closedAt: null },
        data: { closedAt: new Date(), closedReason: 'expired' },
      });
      if (done.count === 1) {
        await this.audit?.record({
          orgId: row.organizationId,
          action: 'network_tunnel.close',
          target: { type: 'network_tunnel', id: row.id },
          reason: 'expired',
          detail: { name: row.name },
        });
      }
      this.dropClient(row.id, 'tunnel expired');
    }
  }
}
