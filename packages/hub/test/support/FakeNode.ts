import { WebSocket } from 'ws';
import { nodeProtocol } from '@xenon-device-management/core';

/**
 * A scriptable Node speaking protocol v1, for developing and testing the Hub without a real
 * agent. It applies the two rules every Node must: reject a command whose fencing token is
 * older than the newest seen for that device, and run a repeated command_id only once.
 */

export type CommandBehaviour = 'ok' | 'reject' | 'error' | 'ack-only' | 'silent';

export interface FakeNodeIdentity {
  name: string;
  enrollmentToken?: string;
  nodeId?: string;
  credential?: string;
  /**
   * Sent as `supported_commands` in node.hello, with `device.cleanup` added: every Node the Hub
   * returns devices to cleans them (ADR-0013). Absent: the original six commands and cleanup.
   */
  supportedCommands?: string[];
  /** A Node too old to clean: `supported_commands` exactly as given (absent when not given). */
  noCleanup?: boolean;
  /** Sent as `capture_ca_pem` in node.hello (docs/adr/0034). */
  captureCaPem?: string;
}

/** The commands a Node that sends no list has (NodeGateway's ORIGINAL_COMMANDS). */
const ORIGINAL = [
  'lease.grant',
  'lease.end',
  'stream.open',
  'stream.close',
  'automation.start',
  'automation.stop',
];

function advertised(identity: FakeNodeIdentity): { supported_commands?: string[] } {
  if (identity.noCleanup) {
    return identity.supportedCommands ? { supported_commands: identity.supportedCommands } : {};
  }
  const list = identity.supportedCommands ?? ORIGINAL;
  return {
    supported_commands: list.includes('device.cleanup') ? list : [...list, 'device.cleanup'],
  };
}

/** Every command type the fake can run, for a Node that advertises cleanup. */
export const ALL_COMMANDS = [
  'lease.grant',
  'lease.end',
  'stream.open',
  'stream.close',
  'automation.start',
  'automation.stop',
  'device.cleanup',
  'app.install',
  'app.uninstall',
  'app.launch',
  'app.terminate',
];

/**
 * TLS for a fake Node on the mutual-TLS Node listener (ADR-0016): its client certificate and key
 * (PEM), and the CA that signed the Hub's certificate. Leave `cert` out to connect without one.
 */
export interface FakeNodeTls {
  cert?: string | Buffer;
  key?: string | Buffer;
  ca?: string | Buffer;
}

export class HubRefused extends Error {
  constructor(readonly payload: nodeProtocol.HubErrorPayload) {
    super(`${payload.code}: ${payload.message}`);
  }
}

/** A media channel the fake Node opened for a stream.open command. */
export interface FakeStream {
  streamId: string;
  udid: string;
  socket: WebSocket;
  /** Input events the Hub forwarded. */
  inputs: nodeProtocol.MediaInput[];
  /** How many times the Hub asked for a keyframe (`stream.keyframe`). */
  keyframeRequests: number;
  /** Send one binary media frame: flags, pts, payload. */
  frame(flags: number, pts: number, payload: number[]): void;
}

/** A log channel the fake Node opened for device.logs.open (ADR-0029). */
export interface FakeLogChannel {
  streamId: string;
  udid: string;
  params: Record<string, any>;
  socket: WebSocket;
  /** Send one logs.batch frame. */
  batch(records: Partial<nodeProtocol.LogRecord>[], dropped?: number): void;
}

export class FakeNode {
  nodeId: string | null = null;
  credential: string | null = null;
  welcome: nodeProtocol.HubWelcomePayload | null = null;
  behaviour: CommandBehaviour = 'ok';
  readonly commands: nodeProtocol.CommandPayload[] = [];
  /** Commands the Node actually ran (accepted and not a duplicate). */
  readonly executed: nodeProtocol.CommandPayload[] = [];
  /**
   * What device.network answers (docs/adr/0032): by default Offline takes the radios off, an
   * `emulator-` device is shaped through its console, anything else delays only; or an error code
   * to refuse with. A real phone shaped by the agent's VPN (docs/adr/0049) is a test's override.
   * `lossPpm` is the UDP loss asked for (`loss_ppm`, `network_loss_ppm`); a console has none.
   */
  /**
   * What network.capture answers as `value` (docs/adr/0034), or `error:<code>[:<message>]` to
   * refuse with.
   */
  captureAnswer: (params: Record<string, unknown>) => unknown = (params) =>
    params.action === 'add_mock' ? 'mock-1' : params.action === 'get_requests' ? [] : { ok: true };
  networkAnswer: (
    profile: string,
    udid: string,
    lossPpm: number,
  ) => Record<string, unknown> | string = (profile, udid, lossPpm) =>
    profile === 'Offline'
      ? { profile, app_traffic: 'radios' }
      : profile === 'Normal'
        ? { profile, app_traffic: 'none' }
        : udid.startsWith('emulator-')
          ? {
              profile,
              app_traffic: 'shaped',
              via: 'console',
              ...(lossPpm > 0
                ? { loss_not_applied: { reason: 'console', message: 'a console has no loss' } }
                : {}),
            }
          : {
              profile,
              app_traffic: 'none',
              not_applied: { reason: 'real-device', message: 'commands are delayed only' },
              ...(lossPpm > 0
                ? { loss_not_applied: { reason: 'real-device', message: 'nothing shapes' } }
                : {}),
            };
  /** The UDP loss each device.network and profile-carrying start asked for, in order (0: none). */
  readonly networkLosses: number[] = [];
  /**
   * What device.network with `airplane` (and no profile) answers (docs/adr/0032), or an error code
   * to refuse with (`invalid_params` is how a Node that knows profiles only answers).
   */
  airplaneAnswer: (airplane: boolean, udid: string) => Record<string, unknown> | string = (
    airplane,
  ) => ({ airplane });
  readonly newestToken = new Map<string, bigint>();
  /** Streams opened by stream.open, by stream id. */
  readonly streams = new Map<string, FakeStream>();
  /** What automation.start does: run a fake Appium, fail, or start one that refuses sessions. */
  appiumBehaviour: 'ok' | 'fail-start' | 'refuse-session' = 'ok';
  /** Profiles automation.start carried (`network_profile`, docs/adr/0049), in order. */
  readonly startProfiles: string[] = [];
  /** More fields of a successful automation.start's result, e.g. `capture` (XEN-136). */
  automationStartExtra: Record<string, unknown> = {};
  /** The `app` param of each automation.start that carried one (a library app), in order. */
  readonly startApps: Record<string, any>[] = [];
  /**
   * How a start carrying an app fails, as the real Node answers a fetch or check it refuses
   * (`download_failed`, `checksum_mismatch`, `platform_mismatch`, ...); null: it succeeds and
   * answers `app: { path: '/fake/session-apps/<app_id>.apk' }`. `{url}` in the message is replaced
   * by the download URL, as a careless Node would quote it.
   */
  startAppError: { code: string; message: string } | null = null;
  /** A start carrying an app is neither acknowledged nor answered (its outcome stays unknown). */
  startAppSilent = false;
  /** Open fake Appium tunnels, by tunnel id; and every request they received. */
  readonly tunnels = new Map<string, WebSocket>();
  readonly tunnelRequests: nodeProtocol.TunnelRequest[] = [];
  /**
   * A fake Appium of the test's own: answers a tunnel request first, or returns undefined to
   * leave it to the default answers below. With `delayMs`, the answer is sent that much later.
   */
  appium?: (
    request: nodeProtocol.TunnelRequest,
  ) => { status: number; value: unknown; delayMs?: number } | undefined;
  /** How long to hold an `appium` answer before sending it, as a slow device would. */
  appiumDelayMs?: (request: nodeProtocol.TunnelRequest) => number;
  private appiumSessions = 0;
  /**
   * Private-network channels (ADR-0025) opened for automation.start's `network` param, by channel
   * id, and the params each session got. Tests speak relay frames on them as the real Node would.
   */
  readonly netChannels = new Map<string, WebSocket>();
  readonly netParams: Record<string, any>[] = [];
  private readonly netByTunnel = new Map<string, string>();
  /** What a stream.open does: connect a media channel, fail, or ignore it. */
  streamBehaviour: 'connect' | 'fail' | 'never-connect' = 'connect';
  /**
   * What a device.cleanup does, separately from `behaviour` so grants can succeed while cleanup
   * fails: report clean, report an error, refuse it, accept it and never answer, or say nothing.
   */
  cleanupBehaviour: 'ok' | 'error' | 'reject' | 'ack-only' | 'silent' = 'ok';
  /** The code of a cleanup's error; `device_unreachable` is what a Node answers for an unplug. */
  cleanupErrorCode = 'cleanup_failed';
  /** Delay before a cleanup result, to observe a device in CLEANUP. */
  cleanupDelayMs = 0;
  /** Each device.cleanup the fake ran (not replayed), in order. */
  readonly cleanups: nodeProtocol.CommandPayload[] = [];
  /**
   * What an app.* command does: succeed, fail with `appErrorCode`, or accept and never answer.
   * Fenced like a real Node: only under the device's current lease.
   */
  appBehaviour: 'ok' | 'error' | 'ack-only' = 'ok';
  appErrorCode = 'install_failed';
  /** Each app.* command the fake ran, in order. */
  readonly appCommands: nodeProtocol.CommandPayload[] = [];
  /** Live log channels by stream id, and what device.logs.open does. */
  readonly logChannels = new Map<string, FakeLogChannel>();
  logsBehaviour: 'connect' | 'fail' | 'never-connect' = 'connect';
  /** What device.clipboard answers: this text, or a refusal as busy. */
  clipboardText = 'ORDER-1234';
  clipboardBehaviour: 'ok' | 'busy' = 'ok';
  /** The lease each device is recorded for mid-lease (docs/adr/0048), by udid. */
  readonly recording = new Map<string, string>();
  /** Each recording.start / recording.stop the fake ran, in order. */
  readonly recordingCommands: nodeProtocol.CommandPayload[] = [];
  /** What recording.start does: record, or refuse as the real Node does for an unrecordable device. */
  recordingBehaviour: 'ok' | 'unsupported' = 'ok';

  private ws: WebSocket | null = null;
  private seq = 0;
  private readonly results = new Map<string, nodeProtocol.CommandResultPayload>();
  private closed: Promise<void> = Promise.resolve();
  private readonly artifactAnswers = new Map<
    string,
    (answer: nodeProtocol.HubArtifactPayload) => void
  >();

  private readonly reinstallAnswers = new Map<
    string,
    (answer: nodeProtocol.HubAppReinstallPayload) => void
  >();

  constructor(
    private readonly url: string,
    /** Client certificate for a wss:// Hub; used on the control, media and tunnel channels. */
    readonly tls: FakeNodeTls = {},
  ) {}

  /** Connect and say hello. Resolves on hub.welcome, rejects with HubRefused on hub.error. */
  connect(identity: FakeNodeIdentity): Promise<nodeProtocol.HubWelcomePayload> {
    this.seq = 0;
    const ws = new WebSocket(this.url, { ...this.tls });
    this.ws = ws;
    this.closed = new Promise((resolve) => ws.once('close', () => resolve()));
    return new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () =>
        this.send('node.hello', {
          name: identity.name,
          agent_version: '0.0.0-fake',
          host_platform: 'macos',
          ...(identity.enrollmentToken ? { enrollment_token: identity.enrollmentToken } : {}),
          ...(identity.nodeId ? { node_id: identity.nodeId } : {}),
          ...(identity.credential ? { credential: identity.credential } : {}),
          ...advertised(identity),
          ...(identity.captureCaPem ? { capture_ca_pem: identity.captureCaPem } : {}),
        }),
      );
      ws.on('message', (data) => {
        const message = nodeProtocol.parseHubMessage(data.toString());
        if (message.type === 'hub.welcome') {
          this.welcome = message.payload;
          this.nodeId = message.payload.node_id;
          this.credential = message.payload.credential ?? identity.credential ?? null;
          resolve(message.payload);
        } else if (message.type === 'hub.error') {
          reject(new HubRefused(message.payload));
        } else if (message.type === 'hub.artifact') {
          const waiting = this.artifactAnswers.get(message.payload.request_id);
          this.artifactAnswers.delete(message.payload.request_id);
          waiting?.(message.payload);
        } else if (message.type === 'hub.app_reinstall') {
          const waiting = this.reinstallAnswers.get(message.payload.request_id);
          this.reinstallAnswers.delete(message.payload.request_id);
          waiting?.(message.payload);
        } else {
          this.onCommand(message.payload);
        }
      });
    });
  }

  /** Reconnect with the credential issued at enrollment. */
  /** The loss a network command asked for, noted in `networkLosses`. */
  private noteLoss(value: unknown): number {
    const loss = typeof value === 'number' ? value : 0;
    this.networkLosses.push(loss);
    return loss;
  }

  reconnect(
    name: string,
    supportedCommands?: string[],
    opts: { noCleanup?: boolean } = {},
  ): Promise<nodeProtocol.HubWelcomePayload> {
    return this.connect({
      name,
      nodeId: this.nodeId!,
      credential: this.credential!,
      supportedCommands,
      noCleanup: opts.noCleanup,
    });
  }

  send(type: string, payload: object, seq = this.seq++): void {
    this.ws?.send(JSON.stringify({ protocol_version: 1, seq, type, payload }));
  }

  sendRaw(text: string): void {
    this.ws?.send(text);
  }

  inventory(devices: Partial<nodeProtocol.ReportedDevice>[]): void {
    this.send('node.inventory', {
      devices: devices.map((d) => ({ platform: 'android', os_version: '14', ready: true, ...d })),
    });
  }

  /** With `health`, a health sample as the Rust Node attaches one (docs/adr/0023). */
  heartbeat(health?: nodeProtocol.NodeHealth): void {
    this.send('node.heartbeat', health ? { health } : {});
  }

  /** Send artifact.upload_request and wait for the Hub's hub.artifact answer. */
  requestUpload(
    request: nodeProtocol.ArtifactUploadRequestPayload,
  ): Promise<nodeProtocol.HubArtifactPayload> {
    return this.artifactExchange('artifact.upload_request', request);
  }

  /** Send artifact.upload_complete and wait for the Hub's answer. */
  completeUpload(
    done: nodeProtocol.ArtifactUploadCompletePayload,
  ): Promise<nodeProtocol.HubArtifactPayload> {
    return this.artifactExchange('artifact.upload_complete', done);
  }

  /** Send app.reinstall_request, as a Node cleaning a device does, and wait for the answer. */
  requestReinstall(
    request: nodeProtocol.AppReinstallRequestPayload,
  ): Promise<nodeProtocol.HubAppReinstallPayload> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.reinstallAnswers.delete(request.request_id);
        reject(new Error(`no hub.app_reinstall for ${request.request_id}`));
      }, 10_000);
      this.reinstallAnswers.set(request.request_id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.send('app.reinstall_request', request);
    });
  }

  /** PUT a file to the upload target the Hub issued, as a real Node would. */
  static async putUpload(
    target: NonNullable<nodeProtocol.HubArtifactPayload['upload']>,
    body: Buffer,
    headers: Record<string, string> = target.headers,
  ): Promise<{ status: number; body: string }> {
    const res = await fetch(target.url, { method: target.method, headers, body });
    return { status: res.status, body: await res.text() };
  }

  private artifactExchange(
    type: string,
    payload: { request_id: string },
  ): Promise<nodeProtocol.HubArtifactPayload> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.artifactAnswers.delete(payload.request_id);
        reject(new Error(`no hub.artifact for ${payload.request_id}`));
      }, 10_000);
      this.artifactAnswers.set(payload.request_id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.send(type, payload);
    });
  }

  /** Close cleanly and wait until the socket is gone. */
  async disconnect(): Promise<void> {
    this.ws?.close();
    await this.closed;
  }

  /** Drop the connection without a close handshake, as a crash or network cut would. */
  async crash(): Promise<void> {
    this.ws?.terminate();
    await this.closed;
  }

  whenClosed(): Promise<void> {
    return this.closed;
  }

  private onCommand(command: nodeProtocol.CommandPayload): void {
    this.commands.push(command);
    if (this.behaviour === 'silent') return;

    const previous = this.results.get(command.command_id);
    if (previous) {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      this.send('command.result', previous);
      return;
    }

    if (command.command_type === 'recording.start' || command.command_type === 'recording.stop') {
      this.onRecordingCommand(command);
      return;
    }
    if (command.command_type === 'lease.end' || command.command_type === 'device.cleanup') {
      // As the real Node: the end of a lease, or its cleanup, stops its recording.
      this.recording.delete(command.device_udid);
    }
    if (command.command_type === 'stream.open' || command.command_type === 'stream.close') {
      void this.onStreamCommand(command);
      return;
    }
    if (command.command_type === 'automation.start' || command.command_type === 'automation.stop') {
      void this.onAutomationCommand(command);
      return;
    }
    if (command.command_type === 'device.cleanup') {
      void this.onCleanup(command);
      return;
    }
    if (command.command_type.startsWith('app.')) {
      this.onAppCommand(command);
      return;
    }
    if (command.command_type === 'network.capture') {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      const value = this.captureAnswer(command.params ?? {});
      // `error:<code>` or `error:<code>:<message>`, the message as the Rust Node words it.
      const [code, ...words] =
        typeof value === 'string' && value.startsWith('error:') ? value.slice(6).split(':') : [];
      this.send(
        'command.result',
        code !== undefined
          ? {
              command_id: command.command_id,
              status: 'error',
              error: { code, message: words.length ? words.join(':') : `simulated: ${code}` },
            }
          : { command_id: command.command_id, status: 'ok', result: { value } },
      );
      return;
    }
    if (command.command_type === 'device.network') {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      const airplane = command.params?.airplane;
      const answer =
        command.params?.profile === undefined && typeof airplane === 'boolean'
          ? this.airplaneAnswer(airplane, command.device_udid)
          : this.networkAnswer(
              String(command.params?.profile),
              command.device_udid,
              this.noteLoss(command.params?.loss_ppm),
            );
      const result: nodeProtocol.CommandResultPayload =
        typeof answer === 'string'
          ? {
              command_id: command.command_id,
              status: 'error',
              error: { code: answer, message: `simulated: ${answer}` },
            }
          : { command_id: command.command_id, status: 'ok', result: answer };
      this.send('command.result', result);
      return;
    }
    if (
      command.command_type.startsWith('device.logs.') ||
      command.command_type === 'device.clipboard'
    ) {
      void this.onLiveCommand(command);
      return;
    }

    const token = BigInt(command.fencing_token);
    const newest = this.newestToken.get(command.device_udid) ?? -1n;
    let refusal: string | null = null;
    if (token < newest) refusal = 'stale_fencing_token';
    else if (Date.parse(command.deadline) < Date.now()) refusal = 'deadline_passed';
    else if (this.behaviour === 'reject') refusal = 'refused_by_test';
    if (refusal) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: refusal,
      });
      return;
    }

    this.newestToken.set(command.device_udid, token);
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    if (this.behaviour === 'ack-only') return;

    this.executed.push(command);
    const result: nodeProtocol.CommandResultPayload =
      this.behaviour === 'error'
        ? {
            command_id: command.command_id,
            status: 'error',
            error: { code: 'device_unreachable', message: 'simulated failure' },
          }
        : {
            command_id: command.command_id,
            status: 'ok',
            result: { echoed: command.command_type },
          };
    this.results.set(command.command_id, result);
    this.send('command.result', result);
  }

  private async onCleanup(command: nodeProtocol.CommandPayload): Promise<void> {
    if (this.cleanupBehaviour === 'silent') return;
    const token = BigInt(command.fencing_token);
    const newest = this.newestToken.get(command.device_udid) ?? -1n;
    let refusal: string | null = null;
    if (token < newest) refusal = 'stale_fencing_token';
    else if (Date.parse(command.deadline) < Date.now()) refusal = 'deadline_passed';
    else if (this.cleanupBehaviour === 'reject') refusal = 'unknown_device';
    if (refusal) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: refusal,
      });
      return;
    }
    // A cleanup follows the lease it cleans up after: nothing older may act on the device.
    this.newestToken.set(command.device_udid, token);
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    if (this.cleanupBehaviour === 'ack-only') return;
    this.cleanups.push(command);
    this.executed.push(command);
    if (this.cleanupDelayMs > 0) await new Promise((r) => setTimeout(r, this.cleanupDelayMs));
    const result: nodeProtocol.CommandResultPayload =
      this.cleanupBehaviour === 'error'
        ? {
            command_id: command.command_id,
            status: 'error',
            error: { code: this.cleanupErrorCode, message: 'simulated: uninstall failed' },
          }
        : {
            command_id: command.command_id,
            status: 'ok',
            result: { steps: [], uninstalled: ['com.example.shop'], cleared: [] },
          };
    this.results.set(command.command_id, result);
    this.send('command.result', result);
  }

  private async onStreamCommand(command: nodeProtocol.CommandPayload): Promise<void> {
    const streamId = String(command.params.stream_id);
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    if (command.command_type === 'stream.close') {
      this.streams.get(streamId)?.socket.close();
      this.streams.delete(streamId);
      this.send('command.result', { command_id: command.command_id, status: 'ok', result: {} });
      return;
    }
    if (this.streamBehaviour === 'fail') {
      this.send('command.result', {
        command_id: command.command_id,
        status: 'error',
        error: { code: 'stream_failed', message: 'simulated scrcpy failure' },
      });
      return;
    }
    if (this.streamBehaviour === 'never-connect') {
      this.send('command.result', { command_id: command.command_id, status: 'ok', result: {} });
      return;
    }
    const socket = new WebSocket(this.url.replace(/\/ws\/nodes$/, `/ws/nodes/media/${streamId}`), {
      ...this.tls,
      headers: { 'x-xenon-node-id': this.nodeId!, 'x-xenon-node-credential': this.credential! },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const stream: FakeStream = {
      streamId,
      udid: command.device_udid,
      socket,
      inputs: [],
      keyframeRequests: 0,
      frame(flags, pts, payload) {
        const buffer = Buffer.alloc(9 + payload.length);
        buffer[0] = flags;
        buffer.writeBigUInt64BE(BigInt(pts), 1);
        Buffer.from(payload).copy(buffer, 9);
        socket.send(buffer);
      },
    };
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === 'stream.keyframe') stream.keyframeRequests++;
      else stream.inputs.push(message);
    });
    this.streams.set(streamId, stream);
    socket.send(JSON.stringify({ type: 'stream.meta', codec: 'h264', width: 576, height: 1280 }));
    this.send('command.result', {
      command_id: command.command_id,
      status: 'ok',
      result: { stream_id: streamId, width: 576, height: 1280 },
    });
  }

  private async onLiveCommand(command: nodeProtocol.CommandPayload): Promise<void> {
    const streamId = String(command.params.stream_id ?? '');
    const result = (body: Record<string, unknown> | { code: string; message: string }, ok = true) =>
      this.send('command.result', {
        command_id: command.command_id,
        status: ok ? 'ok' : 'error',
        ...(ok ? { result: body } : { error: body }),
      });
    if (command.command_type === 'device.logs.close') {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      const channel = this.logChannels.get(streamId);
      if (channel?.udid === command.device_udid) {
        channel.socket.close();
        this.logChannels.delete(streamId);
      }
      result({});
      return;
    }
    // Like the app commands: only under the device's current lease.
    const current = this.newestToken.get(command.device_udid);
    if (current === undefined || BigInt(command.fencing_token) !== current) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: 'lease_not_current',
      });
      return;
    }
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    this.executed.push(command);
    if (command.command_type === 'device.clipboard') {
      if (this.clipboardBehaviour === 'busy') {
        result({ code: 'busy', message: 'an Appium session is running on this device' }, false);
      } else {
        result({ text: this.clipboardText, truncated: false });
      }
      return;
    }
    if (this.logsBehaviour === 'fail') {
      result({ code: 'logs_failed', message: 'simulated: adb logcat did not start' }, false);
      return;
    }
    if (this.logsBehaviour === 'connect') {
      const socket = new WebSocket(this.url.replace(/\/ws\/nodes$/, `/ws/nodes/logs/${streamId}`), {
        ...this.tls,
        headers: { 'x-xenon-node-id': this.nodeId!, 'x-xenon-node-credential': this.credential! },
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      this.logChannels.set(streamId, {
        streamId,
        udid: command.device_udid,
        params: command.params,
        socket,
        batch(records, dropped = 0) {
          socket.send(
            JSON.stringify({
              type: 'logs.batch',
              records: records.map((r) => ({
                ts: Date.now(),
                level: 'I',
                tag: 'Test',
                pid: 42,
                message: '',
                ...r,
              })),
              ...(dropped ? { dropped } : {}),
            }),
          );
        },
      });
      socket.on('close', () => {
        if (this.logChannels.get(streamId)?.socket === socket) this.logChannels.delete(streamId);
      });
    }
    result({ stream_id: streamId, source: 'logcat' });
  }

  /**
   * recording.start / recording.stop (docs/adr/0048), fenced to the current lease like the real
   * Node; a start while that lease is recorded answers already_recording.
   */
  private onRecordingCommand(command: nodeProtocol.CommandPayload): void {
    const current = this.newestToken.get(command.device_udid);
    if (current === undefined || BigInt(command.fencing_token) !== current) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: 'lease_not_current',
      });
      return;
    }
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    this.recordingCommands.push(command);
    const leaseId = String(command.params?.lease_id ?? '');
    let result: nodeProtocol.CommandResultPayload;
    if (command.command_type === 'recording.start' && this.recordingBehaviour === 'unsupported') {
      result = {
        command_id: command.command_id,
        status: 'error',
        error: { code: 'unsupported', message: 'this Node cannot record this device' },
      };
    } else if (command.command_type === 'recording.start') {
      const already = this.recording.get(command.device_udid) === leaseId;
      this.recording.set(command.device_udid, leaseId);
      result = {
        command_id: command.command_id,
        status: 'ok',
        result: { state: already ? 'already_recording' : 'started' },
      };
    } else {
      const was = this.recording.get(command.device_udid) === leaseId;
      if (was) this.recording.delete(command.device_udid);
      result = {
        command_id: command.command_id,
        status: 'ok',
        result: { state: was ? 'stopped' : 'not_recording' },
      };
    }
    this.results.set(command.command_id, result);
    this.send('command.result', result);
  }

  private onAppCommand(command: nodeProtocol.CommandPayload): void {
    // Like automation.start: only under the device's current lease, which it never moves.
    const current = this.newestToken.get(command.device_udid);
    if (current === undefined || BigInt(command.fencing_token) !== current) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: 'lease_not_current',
      });
      return;
    }
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    if (this.appBehaviour === 'ack-only') return;
    this.appCommands.push(command);
    this.executed.push(command);
    const result: nodeProtocol.CommandResultPayload =
      this.appBehaviour === 'error'
        ? {
            command_id: command.command_id,
            status: 'error',
            error: { code: this.appErrorCode, message: 'simulated app failure' },
          }
        : {
            command_id: command.command_id,
            status: 'ok',
            result: { package_id: command.params.package_id },
          };
    this.results.set(command.command_id, result);
    this.send('command.result', result);
  }

  private async onAutomationCommand(command: nodeProtocol.CommandPayload): Promise<void> {
    const tunnelId = String(command.params.tunnel_id);
    if (command.command_type === 'automation.stop') {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      this.tunnels.get(tunnelId)?.close();
      this.tunnels.delete(tunnelId);
      const channelId = this.netByTunnel.get(tunnelId);
      if (channelId) this.netChannels.get(channelId)?.close();
      if (channelId) this.netChannels.delete(channelId);
      this.netByTunnel.delete(tunnelId);
      this.send('command.result', { command_id: command.command_id, status: 'ok', result: {} });
      return;
    }
    // A real Node only starts Appium under the device's current lease.
    const current = this.newestToken.get(command.device_udid);
    if (current === undefined || BigInt(command.fencing_token) !== current) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: 'lease_not_current',
      });
      return;
    }
    // Like a Node that went quiet mid-fetch: the start is never answered, and its outcome unknown.
    if (command.params.app && this.startAppSilent) {
      this.startApps.push(command.params.app as Record<string, any>);
      return;
    }
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    // A profile carried by the start (docs/adr/0049) is applied before Appium, as device.network
    // answers it; a refusal starts nothing.
    const startProfile = command.params.network_profile;
    let startNetwork: Record<string, unknown> | undefined;
    if (typeof startProfile === 'string') {
      this.startProfiles.push(startProfile);
      const answer = this.networkAnswer(
        startProfile,
        command.device_udid,
        this.noteLoss(command.params.network_loss_ppm),
      );
      if (typeof answer === 'string') {
        this.send('command.result', {
          command_id: command.command_id,
          status: 'error',
          error: { code: 'network_profile_failed', message: `${answer}: simulated: ${answer}` },
        });
        return;
      }
      startNetwork = answer;
    }
    if (this.appiumBehaviour === 'fail-start') {
      this.send('command.result', {
        command_id: command.command_id,
        status: 'error',
        error: { code: 'automation_failed', message: 'simulated: appium not installed' },
      });
      return;
    }
    // A library app is fetched before Appium starts; a refused fetch starts nothing.
    const app = command.params.app as Record<string, any> | undefined;
    if (app) {
      this.startApps.push(app);
      if (this.startAppError) {
        this.send('command.result', {
          command_id: command.command_id,
          status: 'error',
          error: {
            code: this.startAppError.code,
            message: this.startAppError.message.replace('{url}', String(app.download?.url)),
          },
        });
        return;
      }
    }
    const network = command.params.network as Record<string, any> | undefined;
    if (network) {
      this.netParams.push(network);
      const channelId = String(network.channel_id);
      const net = new WebSocket(this.url.replace(/\/ws\/nodes$/, `/ws/nodes/net/${channelId}`), {
        ...this.tls,
        headers: { 'x-xenon-node-id': this.nodeId!, 'x-xenon-node-credential': this.credential! },
      });
      const opened = await new Promise<boolean>((resolve) => {
        net.once('open', () => resolve(true));
        net.once('error', () => resolve(false));
        net.once('unexpected-response', () => resolve(false));
      });
      if (!opened) {
        this.send('command.result', {
          command_id: command.command_id,
          status: 'error',
          error: { code: 'automation_failed', message: 'network channel refused' },
        });
        return;
      }
      this.netChannels.set(channelId, net);
      this.netByTunnel.set(tunnelId, channelId);
    }
    const socket = new WebSocket(this.url.replace(/\/ws\/nodes$/, `/ws/nodes/tunnel/${tunnelId}`), {
      ...this.tls,
      headers: { 'x-xenon-node-id': this.nodeId!, 'x-xenon-node-credential': this.credential! },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    this.tunnels.set(tunnelId, socket);
    socket.on('message', (data) => {
      const request: nodeProtocol.TunnelRequest = JSON.parse(data.toString());
      this.tunnelRequests.push(request);
      const reply = (status: number, value: unknown) =>
        socket.send(
          JSON.stringify({
            type: 'http.response',
            id: request.id,
            status,
            body: JSON.stringify({ value }),
          }),
        );
      const own = this.appium?.(request);
      if (own) {
        const delay = own.delayMs ?? this.appiumDelayMs?.(request) ?? 0;
        if (delay > 0) {
          setTimeout(() => {
            if (socket.readyState === WebSocket.OPEN) reply(own.status, own.value);
          }, delay);
          return;
        }
        return reply(own.status, own.value);
      }
      if (request.method === 'POST' && request.path === '/session') {
        if (this.appiumBehaviour === 'refuse-session') {
          return reply(500, { error: 'session not created', message: 'simulated: no such driver' });
        }
        const capabilities = JSON.parse(request.body ?? '{}').capabilities?.alwaysMatch ?? {};
        return reply(200, { sessionId: `appium-${++this.appiumSessions}`, capabilities });
      }
      if (request.method === 'GET' && /^\/session\/[^/]+\/source$/.test(request.path)) {
        return reply(200, '<hierarchy><node text="Settings"/></hierarchy>');
      }
      if (request.method === 'POST' && /\/element$/.test(request.path)) {
        return reply(404, { error: 'no such element', message: 'simulated: not found' });
      }
      if (request.method === 'DELETE' && /^\/session\/[^/]+$/.test(request.path))
        return reply(200, null);
      reply(404, { error: 'unknown command', message: request.path });
    });
    this.send('command.result', {
      command_id: command.command_id,
      status: 'ok',
      result: {
        tunnel_id: tunnelId,
        appium_port: 4799,
        ...(startNetwork ? { network: startNetwork } : {}),
        ...(app ? { app: { path: `/fake/session-apps/${app.app_id}.apk` } } : {}),
        ...this.automationStartExtra,
      },
    });
  }
}
