// GENERATED from proto/node-v1/protocol.schema.json by scripts/generate-protocol.js.
// Do not edit. Run `pnpm --filter @xenon-device-management/core proto:gen` after changing the schema.

/**
 * Every message exchanged between a Xenon Hub and a Node agent on /ws/nodes. Source of truth for the TypeScript and Rust types (docs/adr/0003-node-protocol-v1.md). Unknown properties must be ignored by receivers.
 */
export type NodeProtocolV1Message =
  | NodeHello
  | NodeInventory
  | NodeHeartbeat
  | CommandAck
  | CommandResult
  | HubWelcome
  | HubError
  | Command
  | ArtifactUploadRequest
  | ArtifactUploadComplete
  | HubArtifact
  | AppReinstallRequest
  | SessionMetrics
  | SessionCrash
  | HubAppReinstall;
export type ProtocolVersion = 1;
/**
 * Per-connection counter of the sender, starting at 0 and increasing by one.
 */
export type Seq = number;
/**
 * Lease fencing token as a decimal string (it is a 64-bit integer).
 */
export type FencingToken = string;

/**
 * First message on a connection. Carries either an enrollment token (first contact) or node_id plus credential.
 */
export interface NodeHello {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'node.hello';
  payload: NodeHelloPayload;
  [k: string]: unknown;
}
export interface NodeHelloPayload {
  name: string;
  node_id?: string;
  credential?: string;
  enrollment_token?: string;
  agent_version: string;
  host_platform: 'macos' | 'linux' | 'windows';
  /**
   * The PEM certificate of this Node's network capture CA (docs/adr/0034), for teams to trust in a debug build. Absent on a Node that does not capture.
   */
  capture_ca_pem?: string;
  /**
   * Every command_type this Node can run. Absent means the original six (lease.grant, lease.end, stream.open, stream.close, automation.start, automation.stop); the Hub never sends a Node a command it did not list. Plain strings, so a Hub accepts names it does not know yet.
   *
   * @maxItems 64
   */
  supported_commands?: string[];
  [k: string]: unknown;
}
/**
 * Full snapshot of the devices attached to the Node. A device missing from a snapshot is treated as disconnected.
 */
export interface NodeInventory {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'node.inventory';
  payload: NodeInventoryPayload;
  [k: string]: unknown;
}
export interface NodeInventoryPayload {
  devices: ReportedDevice[];
  [k: string]: unknown;
}
export interface ReportedDevice {
  udid: string;
  platform: 'android' | 'ios';
  os_version: string;
  model?: string;
  /**
   * Who made the device, as the device reports it (Android ro.product.manufacturer; Apple for iOS). Absent from older Nodes.
   */
  manufacturer?: string;
  name?: string;
  device_type?: 'real' | 'simulator' | 'emulator';
  /**
   * False while the Node can see the device but cannot use it yet (unauthorized, locked, booting).
   */
  ready: boolean;
  /**
   * Why ready is false, as a code: unauthorized, offline, no_permissions, recovery, starting. Sent only when ready is false; absent from older Nodes and when the Node cannot name it. No enum, so a newer code never fails an older Hub.
   */
  not_ready_reason?: string;
  audio?: AudioCapability;
  /**
   * What this Node will attempt on the device, from its platform and the Node's configuration (docs/adr/0019): command names such as device.screenshot or app.launch, session.recording, screen.input for input on a stream, screen.scroll for wheel scrolling on it and screen.paste for pasting into it. Absent from older Nodes, which the Hub treats as unknown.
   */
  capabilities?: string[];
  [k: string]: unknown;
}
/**
 * What the Node can do with the device's audio (ADR-0017), probed when the device attaches. Absent: not probed (yet), or a Node that does not probe.
 */
export interface AudioCapability {
  /**
   * Capture sources that opened on this device, in the Node's terms (Android: scrcpy audio source names such as voice-call-downlink and playback). Empty: the device cannot be listened to.
   */
  capture: string[];
  /**
   * Why capture is empty or partial, e.g. android_below_11.
   */
  reason?: string;
  [k: string]: unknown;
}
export interface NodeHeartbeat {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'node.heartbeat';
  payload: NodeHeartbeatPayload;
  [k: string]: unknown;
}
export interface NodeHeartbeatPayload {
  health?: NodeHealth;
  [k: string]: unknown;
}
/**
 * A health sample (ADR-0023): the Node's host resources and each attached device's battery, storage, memory and temperature, as read at sampled_at. Sent on a heartbeat only when a new sample was taken since the last one; absent from older Nodes and between samples. Every metric is optional: absent means not read this time.
 */
export interface NodeHealth {
  sampled_at: string;
  host?: HostHealth;
  /**
   * @maxItems 256
   */
  devices?: DeviceHealth[];
  [k: string]: unknown;
}
/**
 * The machine the Node runs on (NOD-007).
 */
export interface HostHealth {
  cpu_count?: number;
  /**
   * One-minute load average.
   */
  load_1m?: number;
  memory_total_bytes?: number;
  memory_available_bytes?: number;
  /**
   * Of the file system that holds the Node's state.
   */
  disk_total_bytes?: number;
  disk_free_bytes?: number;
  [k: string]: unknown;
}
/**
 * One device's metrics (DEV-006).
 */
export interface DeviceHealth {
  udid: string;
  battery?: BatteryHealth;
  storage?: StorageHealth;
  memory?: MemoryHealth;
  /**
   * The OS thermal status (Android PowerManager THERMAL_STATUS_*).
   */
  thermal?: 'none' | 'light' | 'moderate' | 'severe' | 'critical' | 'emergency' | 'shutdown';
  /**
   * Metrics this Node cannot read on this device at all (battery, storage, memory, temperature, thermal), as opposed to a failed read.
   *
   * @maxItems 8
   */
  unsupported?:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  /**
   * Why the read failed, when nothing could be read.
   */
  error?: string;
  [k: string]: unknown;
}
export interface BatteryHealth {
  level_percent: number;
  charging?: boolean;
  /**
   * Connected to external power.
   */
  powered?: boolean;
  temperature_c?: number;
  /**
   * Android BatteryManager health.
   */
  condition?: 'good' | 'overheat' | 'dead' | 'over_voltage' | 'failure' | 'cold';
  [k: string]: unknown;
}
/**
 * The user data partition.
 */
export interface StorageHealth {
  total_bytes: number;
  free_bytes: number;
  [k: string]: unknown;
}
export interface MemoryHealth {
  total_bytes: number;
  available_bytes: number;
  [k: string]: unknown;
}
/**
 * Sent by the Node as soon as it has received a command and decided whether to run it.
 */
export interface CommandAck {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'command.ack';
  payload: CommandAckPayload;
  [k: string]: unknown;
}
export interface CommandAckPayload {
  command_id: string;
  accepted: boolean;
  /**
   * Why the command was refused, e.g. stale_fencing_token, deadline_passed, unknown_device.
   */
  reason?: string;
  [k: string]: unknown;
}
/**
 * Final outcome of an accepted command. Sent once; a duplicate command_id gets the same result again.
 */
export interface CommandResult {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'command.result';
  payload: CommandResultPayload;
  [k: string]: unknown;
}
export interface CommandResultPayload {
  command_id: string;
  status: 'ok' | 'error';
  error?: CommandError;
  result?: {
    [k: string]: unknown;
  };
  [k: string]: unknown;
}
export interface CommandError {
  code: string;
  message: string;
  [k: string]: unknown;
}
/**
 * Reply to an accepted node.hello. `credential` is present only when the Node enrolled with an enrollment token and must be stored by the Node.
 */
export interface HubWelcome {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'hub.welcome';
  payload: HubWelcomePayload;
  [k: string]: unknown;
}
export interface HubWelcomePayload {
  node_id: string;
  credential?: string;
  heartbeat_interval_ms: number;
  dead_after_ms: number;
  [k: string]: unknown;
}
/**
 * Sent before the Hub closes a connection it will not serve.
 */
export interface HubError {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'hub.error';
  payload: HubErrorPayload;
  [k: string]: unknown;
}
export interface HubErrorPayload {
  code: 'unauthorized' | 'unsupported_version' | 'invalid_message' | 'hello_required';
  message: string;
  [k: string]: unknown;
}
/**
 * An instruction from the Hub about one device. For lease commands and device.cleanup the Node must reject it when the fencing token is older than the newest one it has seen for that device. Stream commands are not ownership and carry fencing_token "0"; input sent over a stream is fenced instead (see MediaInput). automation.start and the app commands must carry the token of the lease the device is currently under. Every command is refused once its deadline has passed.
 */
export interface Command {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'command';
  payload: CommandPayload;
  [k: string]: unknown;
}
export interface CommandPayload {
  /**
   * Idempotency key. A Node that receives the same command_id twice runs it once.
   */
  command_id: string;
  command_type:
    | 'lease.grant'
    | 'lease.end'
    | 'stream.open'
    | 'stream.close'
    | 'automation.start'
    | 'automation.stop'
    | 'device.cleanup'
    | 'app.install'
    | 'app.uninstall'
    | 'app.launch'
    | 'app.terminate'
    | 'device.screenshot'
    | 'device.configure'
    | 'device.logs.open'
    | 'device.logs.close'
    | 'device.clipboard'
    | 'device.network'
    | 'network.capture'
    | 'recording.start'
    | 'recording.stop';
  device_udid: string;
  fencing_token: FencingToken;
  /**
   * RFC 3339 UTC time after which the Node must not start the command.
   */
  deadline: string;
  /**
   * lease.grant: lease_id, owner_type, owner_id, expires_at, capabilities. lease.end: lease_id, reason. stream.open: stream_id, max_size (longest edge in pixels). stream.close: stream_id. automation.start: tunnel_id, platform, and optionally network {channel_id, hosts, ports, proxy} for a private-network tunnel (docs/adr/0025): the Node opens /ws/nodes/net/{channel_id} and points the Android phone at it (sent only to Nodes that list network.tunnel in supported_commands; a Node that cannot serve it fails the start), and optionally session_id and evidence {failure_screenshots, device_logs, debug_log, crashes} (the first two default true, debug_log and crashes false; crashes, with device_logs, makes the Node scan the device log and its crash reports for app crashes and ANRs and send session.crash, docs/adr/0058; an older Node ignores it and sends nothing); the Node starts Appium for the device and opens the tunnel channel (see TunnelRequest). Its fencing_token must be the device's current lease. With session_id the Node keeps the session's evidence (docs/adr/0026): before answering a failed tunnel request it captures the screen and uploads it as a screenshot artifact of that session with request_id failure:{tunnel_id}:{request id}, rate-limited; and it captures the device log (logcat, iOS syslog) from start to stop and uploads it as a device_log artifact. With debug_log true it also uploads Appium's own server log, read after Appium has stopped (the last 16 MiB at most) with typed text, page sources and credentials masked, as a device_log artifact named appium-server.log with request_id appium-log:{tunnel_id}. An older Node ignores all of it. automation.stop: tunnel_id. device.cleanup: lease_id, reason, and optionally reinstall (true when this Hub answers app.reinstall_request for the round); wipes what the ended lease left on the device (docs/adr/0013). Its fencing_token is the newest token of any lease of the device; the Node refuses an older one, records it as newest and clears the device's current lease. Sent only to Nodes that list it in supported_commands. app.install: app_id, platform (android, ios), package_id, size_bytes, sha256 (hex), download {url, expires_at}; the Node fetches the binary from the short-lived signed URL (a bearer secret, never logged), checks its size and SHA-256, installs it and deletes the file. The binary is an APK, an IPA, or for an iOS simulator a zipped .app built for the simulator (docs/adr/0039), which the Node checks entry by entry before it unpacks it and refuses with wrong_target when it is an IPA. app.uninstall, app.launch, app.terminate: package_id (an Android package or iOS bundle id). The four app commands must carry the token of the lease the device is currently under, never move it, and are sent only to Nodes that list them in supported_commands. device.screenshot: session_id; the Node captures the screen as PNG (an iPhone through its stream's input runner, else through the WebDriverAgent of an Appium session running on it), uploads it as a screenshot artifact of that session (artifact.upload_request) and answers {artifact_id, width, height, size_bytes}. It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands. device.configure (docs/adr/0024): any of locale (BCP 47, e.g. de-DE), time_zone (IANA id), appearance (light, dark), font_scale (number), display_density (dpi), time (RFC 3339), location ({latitude, longitude, altitude?}, or null to stop simulating), screen_lock ({pin: 4 to 16 digits}, or null to remove the PIN this Node set; Android only, docs/adr/0055: set only on a device with no lock, else device_busy; the Node records the PIN before setting it, never logs or answers it, and cleanup removes it first), orientation (portrait, landscape; capability device.orientation; the Node turns the screen to that orientation and reads the orientation it ended in back; an iPhone with no running input runner is refused with no_runner); each needs the device capability device.<name> (device.time_zone, device.location, ...), and the Node refuses the whole command as unsupported, changing nothing, when one is missing. Answers {applied: [names], orientation?: {requested, current}} (orientation only when it was set; current is portrait, landscape or unknown). It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands; cleanup puts back what it changed. device.logs.open (docs/adr/0029): stream_id, and optionally min_level (V, D, I, W, E, F), process (an Android package or iOS process name; its processes only) and contains (text a line must contain, case-insensitive, at most 200 characters). An Android Node clears the device's log buffer when it grants a lease and reads it back (at most 1000 lines) only for views under that lease; otherwise, and on iOS, a view starts from now. The Node opens /ws/nodes/logs/{stream_id} and sends LogBatch frames until device.logs.close, the end of the device's lease, a newer lease, a cleanup or the loss of the Hub connection. It must carry the token of the lease the device is currently under. Answers {stream_id, source (logcat, syslog)}. device.logs.close: stream_id; always allowed, carries fencing_token "0". device.clipboard: no params; answers {text, truncated} with the device's clipboard as plain text, at most 65536 bytes. It must carry the token of the lease the device is currently under. An Android Node refuses it as busy while an Appium session runs on the device; an iPhone's Node empties the clipboard at every lease.grant and reads it only under a token it emptied it for, else clipboard_failed. Both are sent only to Nodes that list them in supported_commands. automation.start may also carry capture {capture_bodies, body_limit, buffer, include_hosts, exclude_hosts, mocks} (docs/adr/0034): the Node puts its capture proxy behind the phone's proxy, uploads the HAR as a network_capture artifact of the session at its end, and refuses the start when it cannot capture. capture may also carry user_ca true: the Hub reads the CA reason user_ca, and only then does the Node answer it (an older Hub, whose strict parse would drop the whole answer on a reason it does not know, is answered real_device); an older Node ignores it. On an Android emulator below Android 14 where it can be root without restarting adbd (adbd already root, or su), it first mounts a copy of the system trust store with its capture CA added, and takes it down with the phone's proxy; the answer says whether it did (AutomationStartResult.capture). It never installs anything on a real phone. network.capture: action (add_mock with rule, remove_mock with id, clear_mocks, get_mocks, get_requests, export_har, list_since with since and limit, get_entry with id) on the running capture of the device; it must carry the token of the lease the device is currently under; answers {value}. list_since (DBG-009) answers {seq, dropped, more, log: {entries}}: the HAR entries (with _id and _open, without bodies) recorded or changed after the change sequence since, oldest change first, at most limit (default 200, at most 1000); seq is the cursor for the next read and dropped counts changes after since that left the buffer. get_entry answers {entry}: that HAR entry with its bodies (or with _bodiesOmitted when they do not fit), or null when it is no longer held. HAR timings carry dns, connect, ssl (-1 when not applicable), send, wait and receive (DBG-011). A Node without these actions answers invalid_params, unknown capture action. Every network.capture value fits in 900 KiB (get_requests and export_har keep the newest entries, bodies dropped first; list_since pages with more), so the command.result stays under the 1 MiB a /ws/nodes message may take. automation.start may also carry app_package (an Android package name or, for iOS, a bundle id, checked on both sides): the Node force-stops that app when the session ends, so a later noReset session starts it in front. On iOS, with no app_package, the Node terminates the app in front at the end instead, unless it is the home screen or one of the farm's helpers. automation.start may also carry metrics {app_package?, app_bundle_id?} (docs/adr/0035): the Node samples CPU and memory every 2 s and sends session.metrics; app_package must be a Java package name (Android), app_bundle_id an iOS bundle id whose CPU and memory an iPhone's Node samples. An older Node ignores app_bundle_id. device.network (docs/adr/0032): profile (Normal, 4G, 3G, Edge, Offline); Offline turns Wi-Fi and mobile data off (device capability network.offline: Android over USB, refused with no_record when no radio state was recorded at the grant), any other profile turns them back to their state at the grant, and with capability network.shaping 4G, 3G and Edge shape app traffic and Normal stops shaping it: an emulator through its console, a real Android phone through the Android agent's VPN scoped to the app of the session's automation.start app_package (docs/adr/0049; the Node refuses with not_applied reasons such as no_app_package, app_not_installed, system_app, vpn_present, always_on_vpn, proxied, airplane_on, agent_unavailable, agent_install_failed, no_consent, no_network, no_dns, probe_failed, revoked, timed_out). Answers {profile, app_traffic (shaped, radios, none), via? (console, vpn; only with shaped), not_applied?} from what the Node reads back; an older Hub ignores via. device.network may also carry loss_ppm (0 to 500000, parts per million; only with 4G, 3G or Edge, else invalid_params): UDP loss each way on the agent's VPN (docs/adr/0049; TCP is never dropped). The answer then carries loss_ppm, the loss the agent reports running (absent when none), and, when that is not the loss asked for, loss_not_applied {reason, message} (console on an emulator's console, ios, not_shaped where nothing shapes app traffic, not_confirmed when the agent reports other loss than asked, or the profile's own not_applied reason). Sent only to Nodes that list network.loss in supported_commands. It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands; cleanup puts the radios and the emulator shape back and stops the agent's VPN. With airplane (true or false) in place of profile, device.network switches Android airplane mode (device capability network.airplane: Android 11, API 30, and later over USB; refused as unsupported on iOS, on wireless adb and on older Android, and with no_record when no airplane state was recorded at the grant) and answers {airplane} as read back from the device (on only once Wi-Fi reads off too, else airplane_not_changed and switched back; the whole switch is bounded at 40 s, timed_out; the agent's VPN is stopped before airplane mode goes on, and then the answer carries shaping_stopped: true, so the Hub no longer reports app traffic shaped; absent otherwise and from an older Node); an older Node answers invalid_params. While airplane mode the session turned on is on, profiles leave Wi-Fi and data alone, and Offline, or a profile whose radios would differ from the grant afterwards, is refused with airplane_on; cleanup turns airplane mode back first, then compares Wi-Fi and data again. recording.start (docs/adr/0048): lease_id, owner_id (the session id) and recording {max_size, max_bytes, max_seconds, bit_rate?}, as on lease.grant (bit_rate: bits per second of an Android recording's own encoder, 250000 to 20000000, 2000000 when absent; an iPhone's recording joins the lease's held capture and ignores it; an older Node ignores it); the Node starts recording the device for that lease now, under the same limits, and uploads each part as a video artifact of the session with media_started_at, as for a recording asked at the grant. Answers {state: started} once the capture runs (an iPhone's takes seconds to come up; a start answered before then let a stop end the take empty) or, while a recording of that lease already runs, {state: already_recording} changing nothing; a device the Node cannot record is refused unsupported, and a capture that does not start within 25 s capture_failed. recording.stop: lease_id; the Node stops that lease's recording and queues its parts for upload. Answers {state: stopped} or {state: not_recording}. The end of the lease, a newer lease and cleanup still stop any recording. Both must carry the token of the lease the device is currently under, never move it, and are sent only to Nodes that list them in supported_commands. automation.start may also carry trace {traceparent, tracestate?} (docs/adr/0040): the W3C trace context of the Hub's span for the session's create: ids and sampling flags, and the test client's own tracestate relayed as opaque vendor text, at most 256 and 512 characters; a Node exporting spans parents its span for the start to it, and starts a trace of its own when it cannot read it. An older Node ignores it. automation.start may also carry network_profile (Normal, 4G, 3G, Edge, Offline; docs/adr/0049, docs/adr/0032), on Android only: the Node applies it as device.network would, under the start's lease token, after it has noted the session's app_package and before Appium starts, so the app's first traffic is already shaped (or offline). It answers the profile in AutomationStartResult.network. With network_loss_ppm (as device.network's loss_ppm; Nodes that list network.loss) the profile is applied with that UDP loss. A profile it refuses (a device.network error) fails the start with network_profile_failed and starts no Appium; a start that fails after the profile was applied takes the profile back down (the shaping VPN stopped, the radios back). Sent only to Nodes that list automation.network_profile in supported_commands; an older Node ignores it and the Hub sends device.network after the start. automation.start may also carry app {app_id, platform, package_id, size_bytes, sha256, download {url, expires_at}} (docs/adr/0060), as app.install's params: the Node fetches the build, checks its size and SHA-256, keeps it until the session stops and answers its local path in AutomationStartResult.app; a fetch or check that fails fails the start with app.install's codes and starts no Appium. Sent only to Nodes that list automation.app in supported_commands; an older Node ignores it.
   */
  params: {
    [k: string]: unknown;
  };
  [k: string]: unknown;
}
/**
 * Node asks the Hub where to upload a file it produced (docs/adr/0012-artifact-storage.md). The Hub answers with hub.artifact.
 */
export interface ArtifactUploadRequest {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'artifact.upload_request';
  payload: ArtifactUploadRequestPayload;
  [k: string]: unknown;
}
export interface ArtifactUploadRequestPayload {
  /**
   * Chosen by the Node; a repeated id returns the same artifact.
   */
  request_id: string;
  /**
   * The device the file came from; must be attached to this Node.
   */
  device_udid: string;
  /**
   * The v1 session the file belongs to, if any; it must have run on this device.
   */
  session_id?: string;
  kind: 'screenshot' | 'video' | 'device_log' | 'other' | 'network_capture';
  content_type: string;
  /**
   * Exact size; the upload URL accepts no other.
   */
  size_bytes: number;
  /**
   * Lowercase hex SHA-256 of the content; the store verifies it.
   */
  sha256: string;
  /**
   * For a video: the Node's clock, epoch ms, when its first frame was captured (docs/adr/0037). The Hub shifts it by its own clock minus sent_at.
   */
  media_started_at?: number;
  /**
   * The Node's clock, epoch ms, when this request was sent; set on every attempt.
   */
  sent_at?: number;
  /**
   * Display file name; never part of the storage key.
   */
  name?: string;
  [k: string]: unknown;
}
/**
 * Node reports that its PUT to the upload URL succeeded. The Hub verifies the object and answers with hub.artifact.
 */
export interface ArtifactUploadComplete {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'artifact.upload_complete';
  payload: ArtifactUploadCompletePayload;
  [k: string]: unknown;
}
export interface ArtifactUploadCompletePayload {
  request_id: string;
  artifact_id: string;
  [k: string]: unknown;
}
/**
 * The Hub's answer to artifact.upload_request (with an upload target) or artifact.upload_complete.
 */
export interface HubArtifact {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'hub.artifact';
  payload: HubArtifactPayload;
  [k: string]: unknown;
}
export interface HubArtifactPayload {
  request_id: string;
  status: 'ok' | 'error';
  artifact_id?: string;
  state?: 'pending' | 'available' | 'failed';
  upload?: ArtifactUploadTarget;
  error?: HubArtifactError;
  [k: string]: unknown;
}
/**
 * Present while the artifact is pending. A bearer secret until expires_at: never log it.
 */
export interface ArtifactUploadTarget {
  url: string;
  method: 'PUT';
  /**
   * Send exactly these headers with the PUT; they are part of the signature.
   */
  headers: {
    [k: string]: string;
  };
  /**
   * RFC 3339.
   */
  expires_at: string;
  [k: string]: unknown;
}
export interface HubArtifactError {
  /**
   * storage_unavailable, unknown_device, unknown_session, too_large, invalid_request, unknown_artifact, verification_failed, internal.
   */
  code: string;
  message: string;
  [k: string]: unknown;
}
/**
 * During device.cleanup, the Node asks whether the Hub's app library holds the build of an app that is installed on the device, so it can clear the app's data by reinstalling it (docs/adr/0013). Sent only when the cleanup command's params carry reinstall: true; a Hub that does not know this message closes the connection.
 */
export interface AppReinstallRequest {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'app.reinstall_request';
  payload: AppReinstallRequestPayload;
  [k: string]: unknown;
}
export interface AppReinstallRequestPayload {
  /**
   * Chosen by the Node; the answer carries it.
   */
  request_id: string;
  /**
   * The device being cleaned; must belong to this Node.
   */
  device_udid: string;
  /**
   * The device.cleanup command this is part of; the device must still be in that cleanup round.
   */
  command_id: string;
  /**
   * The installed app's bundle id.
   */
  package_id: string;
  /**
   * CFBundleShortVersionString of the installed app, if it has one.
   */
  version?: string;
  /**
   * CFBundleVersion of the installed app, if it has one.
   */
  build_number?: string;
  [k: string]: unknown;
}
/**
 * CPU and memory samples of an Appium session (docs/adr/0035), sent every few seconds and once more when the session ends. Sent only for a session whose automation.start carried metrics; a Hub that does not know this message closes the connection.
 */
export interface SessionMetrics {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'session.metrics';
  payload: SessionMetricsPayload;
  [k: string]: unknown;
}
export interface SessionMetricsPayload {
  session_id: string;
  device_udid: string;
  /**
   * The Node's clock when it sent this, epoch ms: the Hub shifts the samples by its own clock minus this.
   */
  sent_at: number;
  /**
   * @maxItems 120
   */
  samples: MetricSample[];
  /**
   * The last batch of the session.
   */
  final?: boolean;
  [k: string]: unknown;
}
export interface MetricSample {
  /**
   * Epoch ms, Node clock.
   */
  at: number;
  device_cpu_pct?: number;
  device_mem_mb?: number;
  device_mem_total_mb?: number;
  app_cpu_pct?: number;
  app_mem_mb?: number;
  app_id?: string;
  [k: string]: unknown;
}
/**
 * An app crash or ANR the Node saw on the device during an Appium session (docs/adr/0058). Sent only for a session whose automation.start carried evidence.crashes true; at most 50 per session, from the Node's device log scan (Android) or its stored iPhone crash reports. A Hub that does not know this message closes the connection, so the Hub asks only Nodes that may send it.
 */
export interface SessionCrash {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'session.crash';
  payload: SessionCrashPayload;
  [k: string]: unknown;
}
export interface SessionCrashPayload {
  session_id: string;
  kind: 'crash' | 'anr';
  /**
   * The process name: an Android package (with its :sub-process suffix) or an iOS process name.
   */
  process: string;
  pid?: number;
  /**
   * When it happened: epoch ms, UTC, as the log line or crash report says, else the Node's clock.
   */
  at: number;
  /**
   * The exception and its first lines, or the report's termination reason and crashed thread; at most 8192 bytes, cut at a line.
   */
  summary: string;
  source: 'logcat' | 'ios_crash_report';
  /**
   * File name of the stored crash report (iPhone).
   */
  artifact?: string;
  [k: string]: unknown;
}
/**
 * The Hub's answer to app.reinstall_request.
 */
export interface HubAppReinstall {
  protocol_version: ProtocolVersion;
  seq: Seq;
  type: 'hub.app_reinstall';
  payload: HubAppReinstallPayload;
  [k: string]: unknown;
}
export interface HubAppReinstallPayload {
  request_id: string;
  /**
   * ok: app is the build to install. none: the library has no build of that id, version and build number that this device can install; reason says why. error: the request was refused.
   */
  status: 'ok' | 'none' | 'error';
  reason?: string;
  app?: AppReinstallBuild;
  error?: HubAppReinstallError;
  [k: string]: unknown;
}
/**
 * Present when status is ok. download.url is a bearer secret until expires_at: never log it.
 */
export interface AppReinstallBuild {
  app_id: string;
  size_bytes: number;
  sha256: string;
  download: AppReinstallDownload;
  [k: string]: unknown;
}
export interface AppReinstallDownload {
  url: string;
  /**
   * RFC 3339.
   */
  expires_at: string;
  [k: string]: unknown;
}
export interface HubAppReinstallError {
  /**
   * unknown_device, not_cleaning, storage_unavailable, busy, internal.
   */
  code: string;
  message: string;
  [k: string]: unknown;
}

/**
 * Media channel, Node to Hub. A Node serving stream.open connects to /ws/nodes/media/{stream_id} with headers x-xenon-node-id and x-xenon-node-credential, sends this as its first text frame (and again whenever the picture's size changes, as after a rotation, before that size's codec config frame), then binary frames: 1 byte flags (bit 0 = codec config, bit 1 = keyframe), 8 bytes big-endian presentation time in microseconds, then one H.264 Annex B access unit (or, with codec jpeg, one JPEG image). Not part of the /ws/nodes message union.
 */
export interface MediaMeta {
  type: 'stream.meta';
  /**
   * h264: each binary frame carries one H.264 Annex B access unit. jpeg (docs/adr/0039, an iOS simulator's picture): each carries one whole JPEG image and is flagged a keyframe; there is no codec config frame. A Hub that knows only h264 must not show a jpeg stream as video.
   */
  codec: 'h264' | 'jpeg';
  width: number;
  height: number;
  [k: string]: unknown;
}

export type InputEvent = TouchEvent | KeyEvent | TextEvent | PasteEvent | ScrollEvent;

/**
 * Media channel, Hub to Node: one input event as a text frame. The Node applies it only when fencing_token is the token of the lease the device is currently under. Coordinates are in stream pixels.
 */
export interface MediaInput {
  type: 'input';
  fencing_token: FencingToken;
  event: InputEvent;
  [k: string]: unknown;
}
export interface TouchEvent {
  kind: 'touch';
  action: 'down' | 'move' | 'up';
  x: number;
  y: number;
  [k: string]: unknown;
}
export interface KeyEvent {
  kind: 'key';
  keycode: number;
  [k: string]: unknown;
}
export interface TextEvent {
  kind: 'text';
  text: string;
  [k: string]: unknown;
}
/**
 * Put the text on the device's clipboard and paste it. Sent only to a device that lists screen.paste; the Node overwrites the clipboard when the lease is cleaned up.
 */
export interface PasteEvent {
  kind: 'paste';
  text: string;
  [k: string]: unknown;
}
/**
 * A wheel scroll at a point (stream pixels), in wheel notches: dx positive to the right, dy positive up. Sent only to a device that lists screen.scroll.
 */
export interface ScrollEvent {
  kind: 'scroll';
  x: number;
  y: number;
  dx: number;
  dy: number;
  [k: string]: unknown;
}

/**
 * Media channel, Hub to Node: asks for a fresh codec config and keyframe, for a viewer that joined when the Hub held no whole group of frames. The Node restarts the stream's encoder (on Android, scrcpy's RESET_VIDEO), which resets every viewer's decoder, so it honours at most one request every two seconds and ignores it where it cannot (an iPhone's capture, a simulator). Sent only to Nodes that list stream.keyframe in supported_commands; needs no lease, since it changes nothing on the device.
 */
export interface MediaKeyframeRequest {
  type: 'stream.keyframe';
  [k: string]: unknown;
}

/**
 * Tunnel channel, Hub to Node: one HTTP request for the Appium server the Node runs for an automation session. A Node serving automation.start connects to /ws/nodes/tunnel/{tunnel_id} with headers x-xenon-node-id and x-xenon-node-credential once Appium is up; each text frame from the Hub is a TunnelRequest and the Node answers each with a TunnelResponse of the same id. Bodies are UTF-8 text (WebDriver JSON). Not part of the /ws/nodes message union.
 */
export interface TunnelRequest {
  type: 'http.request';
  id: number;
  method: 'GET' | 'POST' | 'DELETE';
  /**
   * Path on the Appium server, e.g. /session/abc/source.
   */
  path: string;
  body?: string;
  /**
   * False for a request the Hub makes on its own (self-healing, docs/adr/0031): the Node takes no failure screenshot for it and spends none of the session's screenshot budget. Absent means true; an older Node ignores it.
   */
  evidence?: boolean;
  /**
   * The W3C trace context of the Hub's span for this command (docs/adr/0040): the Node's span for the request joins that trace. Ids and sampling flags, plus the test client's tracestate as opaque vendor text. Absent when the Hub has no context; a Node that cannot read it uses the session's own context, and an older Node ignores it.
   */
  trace?: {
    traceparent: string;
    /**
     * The test client's own W3C tracestate, relayed as it came: opaque vendor text, never read or trusted by the Node beyond W3C's syntax.
     */
    tracestate?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

/**
 * Tunnel channel, Node to Hub: the Appium server's answer to the TunnelRequest with the same id.
 */
export interface TunnelResponse {
  type: 'http.response';
  id: number;
  /**
   * HTTP status; 502 when the Node could not reach Appium.
   */
  status: number;
  body: string;
  [k: string]: unknown;
}

/**
 * Log channel, Node to Hub (docs/adr/0029). A Node serving device.logs.open connects to /ws/nodes/logs/{stream_id} with headers x-xenon-node-id and x-xenon-node-credential and sends these as text frames, oldest record first. dropped counts the records left out since the previous frame because the stream ran faster than the Node sends (at most 2000 records a second). Not part of the /ws/nodes message union.
 */
export interface LogBatch {
  type: 'logs.batch';
  /**
   * @maxItems 1000
   */
  records: LogRecord[];
  dropped?: number;
  [k: string]: unknown;
}
export interface LogRecord {
  /**
   * Unix ms. Android: the line's own time (logcat in UTC with the year). iOS: when the Node read the line, since the syslog relay gives seconds in the phone's local time and no year.
   */
  ts: number;
  level: 'V' | 'D' | 'I' | 'W' | 'E' | 'F';
  /**
   * Android: the logcat tag. iOS: the image that logged, else the process.
   */
  tag: string;
  pid: number;
  /**
   * The process name, when known (Android: looked up by pid).
   */
  process?: string;
  message: string;
  [k: string]: unknown;
}

/**
 * The result of a successful automation.start (in CommandResult.result). capture is present only when the start carried capture (docs/adr/0034, XEN-136): ca says whether the Node put its capture CA in the device's system trust store before Appium started (an Android emulator below Android 14 with root reachable without restarting adbd: adbd already root, or su), and reason, when not, is one of real_device, android_14_or_later, no_root, install_failed, user_ca (a real Android phone set up with xenon-node android-capture-setup for this CA; only apps that trust user CAs are read). The capture runs either way. Absent from older Nodes, which a Hub reads as not installed.
 */
export interface AutomationStartResult {
  tunnel_id: string;
  appium_port: number;
  network?: StartNetworkAnswer;
  capture?: CaptureStartAnswer;
  app?: StartAppAnswer;
  [k: string]: unknown;
}
/**
 * Only when the start carried network_profile (docs/adr/0049): the profile as device.network answers it, applied before Appium started. Absent from older Nodes, which a Hub reads as not applied and applies with device.network once Appium is up.
 */
export interface StartNetworkAnswer {
  profile: 'Normal' | '4G' | '3G' | 'Edge' | 'Offline';
  app_traffic: 'shaped' | 'radios' | 'none';
  via?: 'console' | 'vpn';
  not_applied?: {
    reason: string;
    message?: string;
    [k: string]: unknown;
  };
  /**
   * UDP loss each way the agent reports running, parts per million (docs/adr/0049); absent when none.
   */
  loss_ppm?: number;
  /**
   * Only when the start asked for loss that is not running: why.
   */
  loss_not_applied?: {
    reason: string;
    message?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}
export interface CaptureStartAnswer {
  ca: 'installed' | 'not_installed';
  reason?: 'real_device' | 'android_14_or_later' | 'no_root' | 'install_failed' | 'user_ca';
  [k: string]: unknown;
}
/**
 * Only when the start carried app (docs/adr/0060): where the Node keeps the fetched build until the session stops. Absent from older Nodes.
 */
export interface StartAppAnswer {
  path: string;
  [k: string]: unknown;
}

export const NODE_PROTOCOL_V1_SCHEMA = {
  "$schema": "http://json-schema.org/draft-07/schema#",
  "$id": "https://xenon.dev/proto/node-v1/protocol.schema.json",
  "title": "NodeProtocolV1Message",
  "description": "Every message exchanged between a Xenon Hub and a Node agent on /ws/nodes. Source of truth for the TypeScript and Rust types (docs/adr/0003-node-protocol-v1.md). Unknown properties must be ignored by receivers.",
  "oneOf": [
    {
      "$ref": "#/definitions/NodeHello"
    },
    {
      "$ref": "#/definitions/NodeInventory"
    },
    {
      "$ref": "#/definitions/NodeHeartbeat"
    },
    {
      "$ref": "#/definitions/CommandAck"
    },
    {
      "$ref": "#/definitions/CommandResult"
    },
    {
      "$ref": "#/definitions/HubWelcome"
    },
    {
      "$ref": "#/definitions/HubError"
    },
    {
      "$ref": "#/definitions/Command"
    },
    {
      "$ref": "#/definitions/ArtifactUploadRequest"
    },
    {
      "$ref": "#/definitions/ArtifactUploadComplete"
    },
    {
      "$ref": "#/definitions/HubArtifact"
    },
    {
      "$ref": "#/definitions/AppReinstallRequest"
    },
    {
      "$ref": "#/definitions/SessionMetrics"
    },
    {
      "$ref": "#/definitions/SessionCrash"
    },
    {
      "$ref": "#/definitions/HubAppReinstall"
    }
  ],
  "definitions": {
    "ProtocolVersion": {
      "title": "ProtocolVersion",
      "type": "integer",
      "const": 1
    },
    "Seq": {
      "title": "Seq",
      "description": "Per-connection counter of the sender, starting at 0 and increasing by one.",
      "type": "integer",
      "minimum": 0
    },
    "FencingToken": {
      "title": "FencingToken",
      "description": "Lease fencing token as a decimal string (it is a 64-bit integer).",
      "type": "string",
      "pattern": "^[0-9]+$"
    },
    "ReportedDevice": {
      "title": "ReportedDevice",
      "type": "object",
      "required": [
        "udid",
        "platform",
        "os_version",
        "ready"
      ],
      "properties": {
        "udid": {
          "type": "string",
          "minLength": 1
        },
        "platform": {
          "type": "string",
          "enum": [
            "android",
            "ios"
          ]
        },
        "os_version": {
          "type": "string"
        },
        "model": {
          "type": "string"
        },
        "manufacturer": {
          "description": "Who made the device, as the device reports it (Android ro.product.manufacturer; Apple for iOS). Absent from older Nodes.",
          "type": "string"
        },
        "name": {
          "type": "string"
        },
        "device_type": {
          "type": "string",
          "enum": [
            "real",
            "simulator",
            "emulator"
          ]
        },
        "ready": {
          "description": "False while the Node can see the device but cannot use it yet (unauthorized, locked, booting).",
          "type": "boolean"
        },
        "not_ready_reason": {
          "description": "Why ready is false, as a code: unauthorized, offline, no_permissions, recovery, starting. Sent only when ready is false; absent from older Nodes and when the Node cannot name it. No enum, so a newer code never fails an older Hub.",
          "type": "string",
          "pattern": "^[a-z_]+$",
          "maxLength": 64
        },
        "audio": {
          "$ref": "#/definitions/AudioCapability"
        },
        "capabilities": {
          "description": "What this Node will attempt on the device, from its platform and the Node's configuration (docs/adr/0019): command names such as device.screenshot or app.launch, session.recording, screen.input for input on a stream, screen.scroll for wheel scrolling on it and screen.paste for pasting into it. Absent from older Nodes, which the Hub treats as unknown.",
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1
          }
        }
      }
    },
    "AudioCapability": {
      "title": "AudioCapability",
      "description": "What the Node can do with the device's audio (ADR-0017), probed when the device attaches. Absent: not probed (yet), or a Node that does not probe.",
      "type": "object",
      "required": [
        "capture"
      ],
      "properties": {
        "capture": {
          "description": "Capture sources that opened on this device, in the Node's terms (Android: scrcpy audio source names such as voice-call-downlink and playback). Empty: the device cannot be listened to.",
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1
          }
        },
        "reason": {
          "description": "Why capture is empty or partial, e.g. android_below_11.",
          "type": "string"
        }
      }
    },
    "NodeHello": {
      "title": "NodeHello",
      "description": "First message on a connection. Carries either an enrollment token (first contact) or node_id plus credential.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "node.hello"
        },
        "payload": {
          "title": "NodeHelloPayload",
          "type": "object",
          "required": [
            "name",
            "agent_version",
            "host_platform"
          ],
          "properties": {
            "name": {
              "type": "string",
              "minLength": 1
            },
            "node_id": {
              "type": "string"
            },
            "credential": {
              "type": "string"
            },
            "enrollment_token": {
              "type": "string"
            },
            "agent_version": {
              "type": "string"
            },
            "host_platform": {
              "type": "string",
              "enum": [
                "macos",
                "linux",
                "windows"
              ]
            },
            "capture_ca_pem": {
              "description": "The PEM certificate of this Node's network capture CA (docs/adr/0034), for teams to trust in a debug build. Absent on a Node that does not capture.",
              "type": "string",
              "maxLength": 8192
            },
            "supported_commands": {
              "description": "Every command_type this Node can run. Absent means the original six (lease.grant, lease.end, stream.open, stream.close, automation.start, automation.stop); the Hub never sends a Node a command it did not list. Plain strings, so a Hub accepts names it does not know yet.",
              "type": "array",
              "maxItems": 64,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 64
              }
            }
          }
        }
      }
    },
    "NodeInventory": {
      "title": "NodeInventory",
      "description": "Full snapshot of the devices attached to the Node. A device missing from a snapshot is treated as disconnected.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "node.inventory"
        },
        "payload": {
          "title": "NodeInventoryPayload",
          "type": "object",
          "required": [
            "devices"
          ],
          "properties": {
            "devices": {
              "type": "array",
              "items": {
                "$ref": "#/definitions/ReportedDevice"
              }
            }
          }
        }
      }
    },
    "NodeHeartbeat": {
      "title": "NodeHeartbeat",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "node.heartbeat"
        },
        "payload": {
          "title": "NodeHeartbeatPayload",
          "type": "object",
          "properties": {
            "health": {
              "$ref": "#/definitions/NodeHealth"
            }
          }
        }
      }
    },
    "NodeHealth": {
      "title": "NodeHealth",
      "description": "A health sample (ADR-0023): the Node's host resources and each attached device's battery, storage, memory and temperature, as read at sampled_at. Sent on a heartbeat only when a new sample was taken since the last one; absent from older Nodes and between samples. Every metric is optional: absent means not read this time.",
      "type": "object",
      "required": [
        "sampled_at"
      ],
      "properties": {
        "sampled_at": {
          "type": "string",
          "format": "date-time"
        },
        "host": {
          "$ref": "#/definitions/HostHealth"
        },
        "devices": {
          "type": "array",
          "maxItems": 256,
          "items": {
            "$ref": "#/definitions/DeviceHealth"
          }
        }
      }
    },
    "HostHealth": {
      "title": "HostHealth",
      "description": "The machine the Node runs on (NOD-007).",
      "type": "object",
      "properties": {
        "cpu_count": {
          "type": "integer",
          "minimum": 1
        },
        "load_1m": {
          "description": "One-minute load average.",
          "type": "number",
          "minimum": 0
        },
        "memory_total_bytes": {
          "type": "integer",
          "minimum": 0
        },
        "memory_available_bytes": {
          "type": "integer",
          "minimum": 0
        },
        "disk_total_bytes": {
          "description": "Of the file system that holds the Node's state.",
          "type": "integer",
          "minimum": 0
        },
        "disk_free_bytes": {
          "type": "integer",
          "minimum": 0
        }
      }
    },
    "DeviceHealth": {
      "title": "DeviceHealth",
      "description": "One device's metrics (DEV-006).",
      "type": "object",
      "required": [
        "udid"
      ],
      "properties": {
        "udid": {
          "type": "string",
          "minLength": 1
        },
        "battery": {
          "title": "BatteryHealth",
          "type": "object",
          "required": [
            "level_percent"
          ],
          "properties": {
            "level_percent": {
              "type": "integer",
              "minimum": 0,
              "maximum": 100
            },
            "charging": {
              "type": "boolean"
            },
            "powered": {
              "description": "Connected to external power.",
              "type": "boolean"
            },
            "temperature_c": {
              "type": "number"
            },
            "condition": {
              "description": "Android BatteryManager health.",
              "type": "string",
              "enum": [
                "good",
                "overheat",
                "dead",
                "over_voltage",
                "failure",
                "cold"
              ]
            }
          }
        },
        "storage": {
          "title": "StorageHealth",
          "description": "The user data partition.",
          "type": "object",
          "required": [
            "total_bytes",
            "free_bytes"
          ],
          "properties": {
            "total_bytes": {
              "type": "integer",
              "minimum": 0
            },
            "free_bytes": {
              "type": "integer",
              "minimum": 0
            }
          }
        },
        "memory": {
          "title": "MemoryHealth",
          "type": "object",
          "required": [
            "total_bytes",
            "available_bytes"
          ],
          "properties": {
            "total_bytes": {
              "type": "integer",
              "minimum": 0
            },
            "available_bytes": {
              "type": "integer",
              "minimum": 0
            }
          }
        },
        "thermal": {
          "description": "The OS thermal status (Android PowerManager THERMAL_STATUS_*).",
          "type": "string",
          "enum": [
            "none",
            "light",
            "moderate",
            "severe",
            "critical",
            "emergency",
            "shutdown"
          ]
        },
        "unsupported": {
          "description": "Metrics this Node cannot read on this device at all (battery, storage, memory, temperature, thermal), as opposed to a failed read.",
          "type": "array",
          "maxItems": 8,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32
          }
        },
        "error": {
          "description": "Why the read failed, when nothing could be read.",
          "type": "string",
          "maxLength": 200
        }
      }
    },
    "CommandAck": {
      "title": "CommandAck",
      "description": "Sent by the Node as soon as it has received a command and decided whether to run it.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "command.ack"
        },
        "payload": {
          "title": "CommandAckPayload",
          "type": "object",
          "required": [
            "command_id",
            "accepted"
          ],
          "properties": {
            "command_id": {
              "type": "string",
              "minLength": 1
            },
            "accepted": {
              "type": "boolean"
            },
            "reason": {
              "description": "Why the command was refused, e.g. stale_fencing_token, deadline_passed, unknown_device.",
              "type": "string"
            }
          }
        }
      }
    },
    "CommandResult": {
      "title": "CommandResult",
      "description": "Final outcome of an accepted command. Sent once; a duplicate command_id gets the same result again.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "command.result"
        },
        "payload": {
          "title": "CommandResultPayload",
          "type": "object",
          "required": [
            "command_id",
            "status"
          ],
          "properties": {
            "command_id": {
              "type": "string",
              "minLength": 1
            },
            "status": {
              "type": "string",
              "enum": [
                "ok",
                "error"
              ]
            },
            "error": {
              "title": "CommandError",
              "type": "object",
              "required": [
                "code",
                "message"
              ],
              "properties": {
                "code": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              }
            },
            "result": {
              "type": "object"
            }
          }
        }
      }
    },
    "HubWelcome": {
      "title": "HubWelcome",
      "description": "Reply to an accepted node.hello. `credential` is present only when the Node enrolled with an enrollment token and must be stored by the Node.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "hub.welcome"
        },
        "payload": {
          "title": "HubWelcomePayload",
          "type": "object",
          "required": [
            "node_id",
            "heartbeat_interval_ms",
            "dead_after_ms"
          ],
          "properties": {
            "node_id": {
              "type": "string"
            },
            "credential": {
              "type": "string"
            },
            "heartbeat_interval_ms": {
              "type": "integer",
              "minimum": 1
            },
            "dead_after_ms": {
              "type": "integer",
              "minimum": 1
            }
          }
        }
      }
    },
    "HubError": {
      "title": "HubError",
      "description": "Sent before the Hub closes a connection it will not serve.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "hub.error"
        },
        "payload": {
          "title": "HubErrorPayload",
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "type": "string",
              "enum": [
                "unauthorized",
                "unsupported_version",
                "invalid_message",
                "hello_required"
              ]
            },
            "message": {
              "type": "string"
            }
          }
        }
      }
    },
    "Command": {
      "title": "Command",
      "description": "An instruction from the Hub about one device. For lease commands and device.cleanup the Node must reject it when the fencing token is older than the newest one it has seen for that device. Stream commands are not ownership and carry fencing_token \"0\"; input sent over a stream is fenced instead (see MediaInput). automation.start and the app commands must carry the token of the lease the device is currently under. Every command is refused once its deadline has passed.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "command"
        },
        "payload": {
          "title": "CommandPayload",
          "type": "object",
          "required": [
            "command_id",
            "command_type",
            "device_udid",
            "fencing_token",
            "deadline",
            "params"
          ],
          "properties": {
            "command_id": {
              "description": "Idempotency key. A Node that receives the same command_id twice runs it once.",
              "type": "string",
              "minLength": 1
            },
            "command_type": {
              "type": "string",
              "enum": [
                "lease.grant",
                "lease.end",
                "stream.open",
                "stream.close",
                "automation.start",
                "automation.stop",
                "device.cleanup",
                "app.install",
                "app.uninstall",
                "app.launch",
                "app.terminate",
                "device.screenshot",
                "device.configure",
                "device.logs.open",
                "device.logs.close",
                "device.clipboard",
                "device.network",
                "network.capture",
                "recording.start",
                "recording.stop"
              ]
            },
            "device_udid": {
              "type": "string",
              "minLength": 1
            },
            "fencing_token": {
              "$ref": "#/definitions/FencingToken"
            },
            "deadline": {
              "description": "RFC 3339 UTC time after which the Node must not start the command.",
              "type": "string"
            },
            "params": {
              "type": "object",
              "description": "lease.grant: lease_id, owner_type, owner_id, expires_at, capabilities. lease.end: lease_id, reason. stream.open: stream_id, max_size (longest edge in pixels). stream.close: stream_id. automation.start: tunnel_id, platform, and optionally network {channel_id, hosts, ports, proxy} for a private-network tunnel (docs/adr/0025): the Node opens /ws/nodes/net/{channel_id} and points the Android phone at it (sent only to Nodes that list network.tunnel in supported_commands; a Node that cannot serve it fails the start), and optionally session_id and evidence {failure_screenshots, device_logs, debug_log, crashes} (the first two default true, debug_log and crashes false; crashes, with device_logs, makes the Node scan the device log and its crash reports for app crashes and ANRs and send session.crash, docs/adr/0058; an older Node ignores it and sends nothing); the Node starts Appium for the device and opens the tunnel channel (see TunnelRequest). Its fencing_token must be the device's current lease. With session_id the Node keeps the session's evidence (docs/adr/0026): before answering a failed tunnel request it captures the screen and uploads it as a screenshot artifact of that session with request_id failure:{tunnel_id}:{request id}, rate-limited; and it captures the device log (logcat, iOS syslog) from start to stop and uploads it as a device_log artifact. With debug_log true it also uploads Appium's own server log, read after Appium has stopped (the last 16 MiB at most) with typed text, page sources and credentials masked, as a device_log artifact named appium-server.log with request_id appium-log:{tunnel_id}. An older Node ignores all of it. automation.stop: tunnel_id. device.cleanup: lease_id, reason, and optionally reinstall (true when this Hub answers app.reinstall_request for the round); wipes what the ended lease left on the device (docs/adr/0013). Its fencing_token is the newest token of any lease of the device; the Node refuses an older one, records it as newest and clears the device's current lease. Sent only to Nodes that list it in supported_commands. app.install: app_id, platform (android, ios), package_id, size_bytes, sha256 (hex), download {url, expires_at}; the Node fetches the binary from the short-lived signed URL (a bearer secret, never logged), checks its size and SHA-256, installs it and deletes the file. The binary is an APK, an IPA, or for an iOS simulator a zipped .app built for the simulator (docs/adr/0039), which the Node checks entry by entry before it unpacks it and refuses with wrong_target when it is an IPA. app.uninstall, app.launch, app.terminate: package_id (an Android package or iOS bundle id). The four app commands must carry the token of the lease the device is currently under, never move it, and are sent only to Nodes that list them in supported_commands. device.screenshot: session_id; the Node captures the screen as PNG (an iPhone through its stream's input runner, else through the WebDriverAgent of an Appium session running on it), uploads it as a screenshot artifact of that session (artifact.upload_request) and answers {artifact_id, width, height, size_bytes}. It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands. device.configure (docs/adr/0024): any of locale (BCP 47, e.g. de-DE), time_zone (IANA id), appearance (light, dark), font_scale (number), display_density (dpi), time (RFC 3339), location ({latitude, longitude, altitude?}, or null to stop simulating), screen_lock ({pin: 4 to 16 digits}, or null to remove the PIN this Node set; Android only, docs/adr/0055: set only on a device with no lock, else device_busy; the Node records the PIN before setting it, never logs or answers it, and cleanup removes it first), orientation (portrait, landscape; capability device.orientation; the Node turns the screen to that orientation and reads the orientation it ended in back; an iPhone with no running input runner is refused with no_runner); each needs the device capability device.<name> (device.time_zone, device.location, ...), and the Node refuses the whole command as unsupported, changing nothing, when one is missing. Answers {applied: [names], orientation?: {requested, current}} (orientation only when it was set; current is portrait, landscape or unknown). It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands; cleanup puts back what it changed. device.logs.open (docs/adr/0029): stream_id, and optionally min_level (V, D, I, W, E, F), process (an Android package or iOS process name; its processes only) and contains (text a line must contain, case-insensitive, at most 200 characters). An Android Node clears the device's log buffer when it grants a lease and reads it back (at most 1000 lines) only for views under that lease; otherwise, and on iOS, a view starts from now. The Node opens /ws/nodes/logs/{stream_id} and sends LogBatch frames until device.logs.close, the end of the device's lease, a newer lease, a cleanup or the loss of the Hub connection. It must carry the token of the lease the device is currently under. Answers {stream_id, source (logcat, syslog)}. device.logs.close: stream_id; always allowed, carries fencing_token \"0\". device.clipboard: no params; answers {text, truncated} with the device's clipboard as plain text, at most 65536 bytes. It must carry the token of the lease the device is currently under. An Android Node refuses it as busy while an Appium session runs on the device; an iPhone's Node empties the clipboard at every lease.grant and reads it only under a token it emptied it for, else clipboard_failed. Both are sent only to Nodes that list them in supported_commands. automation.start may also carry capture {capture_bodies, body_limit, buffer, include_hosts, exclude_hosts, mocks} (docs/adr/0034): the Node puts its capture proxy behind the phone's proxy, uploads the HAR as a network_capture artifact of the session at its end, and refuses the start when it cannot capture. capture may also carry user_ca true: the Hub reads the CA reason user_ca, and only then does the Node answer it (an older Hub, whose strict parse would drop the whole answer on a reason it does not know, is answered real_device); an older Node ignores it. On an Android emulator below Android 14 where it can be root without restarting adbd (adbd already root, or su), it first mounts a copy of the system trust store with its capture CA added, and takes it down with the phone's proxy; the answer says whether it did (AutomationStartResult.capture). It never installs anything on a real phone. network.capture: action (add_mock with rule, remove_mock with id, clear_mocks, get_mocks, get_requests, export_har, list_since with since and limit, get_entry with id) on the running capture of the device; it must carry the token of the lease the device is currently under; answers {value}. list_since (DBG-009) answers {seq, dropped, more, log: {entries}}: the HAR entries (with _id and _open, without bodies) recorded or changed after the change sequence since, oldest change first, at most limit (default 200, at most 1000); seq is the cursor for the next read and dropped counts changes after since that left the buffer. get_entry answers {entry}: that HAR entry with its bodies (or with _bodiesOmitted when they do not fit), or null when it is no longer held. HAR timings carry dns, connect, ssl (-1 when not applicable), send, wait and receive (DBG-011). A Node without these actions answers invalid_params, unknown capture action. Every network.capture value fits in 900 KiB (get_requests and export_har keep the newest entries, bodies dropped first; list_since pages with more), so the command.result stays under the 1 MiB a /ws/nodes message may take. automation.start may also carry app_package (an Android package name or, for iOS, a bundle id, checked on both sides): the Node force-stops that app when the session ends, so a later noReset session starts it in front. On iOS, with no app_package, the Node terminates the app in front at the end instead, unless it is the home screen or one of the farm's helpers. automation.start may also carry metrics {app_package?, app_bundle_id?} (docs/adr/0035): the Node samples CPU and memory every 2 s and sends session.metrics; app_package must be a Java package name (Android), app_bundle_id an iOS bundle id whose CPU and memory an iPhone's Node samples. An older Node ignores app_bundle_id. device.network (docs/adr/0032): profile (Normal, 4G, 3G, Edge, Offline); Offline turns Wi-Fi and mobile data off (device capability network.offline: Android over USB, refused with no_record when no radio state was recorded at the grant), any other profile turns them back to their state at the grant, and with capability network.shaping 4G, 3G and Edge shape app traffic and Normal stops shaping it: an emulator through its console, a real Android phone through the Android agent's VPN scoped to the app of the session's automation.start app_package (docs/adr/0049; the Node refuses with not_applied reasons such as no_app_package, app_not_installed, system_app, vpn_present, always_on_vpn, proxied, airplane_on, agent_unavailable, agent_install_failed, no_consent, no_network, no_dns, probe_failed, revoked, timed_out). Answers {profile, app_traffic (shaped, radios, none), via? (console, vpn; only with shaped), not_applied?} from what the Node reads back; an older Hub ignores via. device.network may also carry loss_ppm (0 to 500000, parts per million; only with 4G, 3G or Edge, else invalid_params): UDP loss each way on the agent's VPN (docs/adr/0049; TCP is never dropped). The answer then carries loss_ppm, the loss the agent reports running (absent when none), and, when that is not the loss asked for, loss_not_applied {reason, message} (console on an emulator's console, ios, not_shaped where nothing shapes app traffic, not_confirmed when the agent reports other loss than asked, or the profile's own not_applied reason). Sent only to Nodes that list network.loss in supported_commands. It must carry the token of the lease the device is currently under, never moves it, and is sent only to Nodes that list it in supported_commands; cleanup puts the radios and the emulator shape back and stops the agent's VPN. With airplane (true or false) in place of profile, device.network switches Android airplane mode (device capability network.airplane: Android 11, API 30, and later over USB; refused as unsupported on iOS, on wireless adb and on older Android, and with no_record when no airplane state was recorded at the grant) and answers {airplane} as read back from the device (on only once Wi-Fi reads off too, else airplane_not_changed and switched back; the whole switch is bounded at 40 s, timed_out; the agent's VPN is stopped before airplane mode goes on, and then the answer carries shaping_stopped: true, so the Hub no longer reports app traffic shaped; absent otherwise and from an older Node); an older Node answers invalid_params. While airplane mode the session turned on is on, profiles leave Wi-Fi and data alone, and Offline, or a profile whose radios would differ from the grant afterwards, is refused with airplane_on; cleanup turns airplane mode back first, then compares Wi-Fi and data again. recording.start (docs/adr/0048): lease_id, owner_id (the session id) and recording {max_size, max_bytes, max_seconds, bit_rate?}, as on lease.grant (bit_rate: bits per second of an Android recording's own encoder, 250000 to 20000000, 2000000 when absent; an iPhone's recording joins the lease's held capture and ignores it; an older Node ignores it); the Node starts recording the device for that lease now, under the same limits, and uploads each part as a video artifact of the session with media_started_at, as for a recording asked at the grant. Answers {state: started} once the capture runs (an iPhone's takes seconds to come up; a start answered before then let a stop end the take empty) or, while a recording of that lease already runs, {state: already_recording} changing nothing; a device the Node cannot record is refused unsupported, and a capture that does not start within 25 s capture_failed. recording.stop: lease_id; the Node stops that lease's recording and queues its parts for upload. Answers {state: stopped} or {state: not_recording}. The end of the lease, a newer lease and cleanup still stop any recording. Both must carry the token of the lease the device is currently under, never move it, and are sent only to Nodes that list them in supported_commands. automation.start may also carry trace {traceparent, tracestate?} (docs/adr/0040): the W3C trace context of the Hub's span for the session's create: ids and sampling flags, and the test client's own tracestate relayed as opaque vendor text, at most 256 and 512 characters; a Node exporting spans parents its span for the start to it, and starts a trace of its own when it cannot read it. An older Node ignores it. automation.start may also carry network_profile (Normal, 4G, 3G, Edge, Offline; docs/adr/0049, docs/adr/0032), on Android only: the Node applies it as device.network would, under the start's lease token, after it has noted the session's app_package and before Appium starts, so the app's first traffic is already shaped (or offline). It answers the profile in AutomationStartResult.network. With network_loss_ppm (as device.network's loss_ppm; Nodes that list network.loss) the profile is applied with that UDP loss. A profile it refuses (a device.network error) fails the start with network_profile_failed and starts no Appium; a start that fails after the profile was applied takes the profile back down (the shaping VPN stopped, the radios back). Sent only to Nodes that list automation.network_profile in supported_commands; an older Node ignores it and the Hub sends device.network after the start. automation.start may also carry app {app_id, platform, package_id, size_bytes, sha256, download {url, expires_at}} (docs/adr/0060), as app.install's params: the Node fetches the build, checks its size and SHA-256, keeps it until the session stops and answers its local path in AutomationStartResult.app; a fetch or check that fails fails the start with app.install's codes and starts no Appium. Sent only to Nodes that list automation.app in supported_commands; an older Node ignores it."
            }
          }
        }
      }
    },
    "MediaMeta": {
      "title": "MediaMeta",
      "description": "Media channel, Node to Hub. A Node serving stream.open connects to /ws/nodes/media/{stream_id} with headers x-xenon-node-id and x-xenon-node-credential, sends this as its first text frame (and again whenever the picture's size changes, as after a rotation, before that size's codec config frame), then binary frames: 1 byte flags (bit 0 = codec config, bit 1 = keyframe), 8 bytes big-endian presentation time in microseconds, then one H.264 Annex B access unit (or, with codec jpeg, one JPEG image). Not part of the /ws/nodes message union.",
      "type": "object",
      "required": [
        "type",
        "codec",
        "width",
        "height"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "stream.meta"
        },
        "codec": {
          "type": "string",
          "enum": [
            "h264",
            "jpeg"
          ],
          "description": "h264: each binary frame carries one H.264 Annex B access unit. jpeg (docs/adr/0039, an iOS simulator's picture): each carries one whole JPEG image and is flagged a keyframe; there is no codec config frame. A Hub that knows only h264 must not show a jpeg stream as video."
        },
        "width": {
          "type": "integer",
          "minimum": 1
        },
        "height": {
          "type": "integer",
          "minimum": 1
        }
      }
    },
    "MediaKeyframeRequest": {
      "title": "MediaKeyframeRequest",
      "description": "Media channel, Hub to Node: asks for a fresh codec config and keyframe, for a viewer that joined when the Hub held no whole group of frames. The Node restarts the stream's encoder (on Android, scrcpy's RESET_VIDEO), which resets every viewer's decoder, so it honours at most one request every two seconds and ignores it where it cannot (an iPhone's capture, a simulator). Sent only to Nodes that list stream.keyframe in supported_commands; needs no lease, since it changes nothing on the device.",
      "type": "object",
      "required": [
        "type"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "stream.keyframe"
        }
      }
    },
    "MediaInput": {
      "title": "MediaInput",
      "description": "Media channel, Hub to Node: one input event as a text frame. The Node applies it only when fencing_token is the token of the lease the device is currently under. Coordinates are in stream pixels.",
      "type": "object",
      "required": [
        "type",
        "fencing_token",
        "event"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "input"
        },
        "fencing_token": {
          "$ref": "#/definitions/FencingToken"
        },
        "event": {
          "title": "InputEvent",
          "oneOf": [
            {
              "title": "TouchEvent",
              "type": "object",
              "required": [
                "kind",
                "action",
                "x",
                "y"
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "const": "touch"
                },
                "action": {
                  "type": "string",
                  "enum": [
                    "down",
                    "move",
                    "up"
                  ]
                },
                "x": {
                  "type": "number"
                },
                "y": {
                  "type": "number"
                }
              }
            },
            {
              "title": "KeyEvent",
              "type": "object",
              "required": [
                "kind",
                "keycode"
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "const": "key"
                },
                "keycode": {
                  "type": "integer",
                  "minimum": 0
                }
              }
            },
            {
              "title": "TextEvent",
              "type": "object",
              "required": [
                "kind",
                "text"
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "const": "text"
                },
                "text": {
                  "type": "string",
                  "maxLength": 300
                }
              }
            },
            {
              "title": "PasteEvent",
              "description": "Put the text on the device's clipboard and paste it. Sent only to a device that lists screen.paste; the Node overwrites the clipboard when the lease is cleaned up.",
              "type": "object",
              "required": [
                "kind",
                "text"
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "const": "paste"
                },
                "text": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 5000
                }
              }
            },
            {
              "title": "ScrollEvent",
              "description": "A wheel scroll at a point (stream pixels), in wheel notches: dx positive to the right, dy positive up. Sent only to a device that lists screen.scroll.",
              "type": "object",
              "required": [
                "kind",
                "x",
                "y",
                "dx",
                "dy"
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "const": "scroll"
                },
                "x": {
                  "type": "number"
                },
                "y": {
                  "type": "number"
                },
                "dx": {
                  "type": "number",
                  "minimum": -16,
                  "maximum": 16
                },
                "dy": {
                  "type": "number",
                  "minimum": -16,
                  "maximum": 16
                }
              }
            }
          ]
        }
      }
    },
    "TunnelRequest": {
      "title": "TunnelRequest",
      "description": "Tunnel channel, Hub to Node: one HTTP request for the Appium server the Node runs for an automation session. A Node serving automation.start connects to /ws/nodes/tunnel/{tunnel_id} with headers x-xenon-node-id and x-xenon-node-credential once Appium is up; each text frame from the Hub is a TunnelRequest and the Node answers each with a TunnelResponse of the same id. Bodies are UTF-8 text (WebDriver JSON). Not part of the /ws/nodes message union.",
      "type": "object",
      "required": [
        "type",
        "id",
        "method",
        "path"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "http.request"
        },
        "id": {
          "type": "integer",
          "minimum": 0
        },
        "method": {
          "type": "string",
          "enum": [
            "GET",
            "POST",
            "DELETE"
          ]
        },
        "path": {
          "type": "string",
          "description": "Path on the Appium server, e.g. /session/abc/source."
        },
        "body": {
          "type": "string"
        },
        "evidence": {
          "type": "boolean",
          "description": "False for a request the Hub makes on its own (self-healing, docs/adr/0031): the Node takes no failure screenshot for it and spends none of the session's screenshot budget. Absent means true; an older Node ignores it."
        },
        "trace": {
          "type": "object",
          "description": "The W3C trace context of the Hub's span for this command (docs/adr/0040): the Node's span for the request joins that trace. Ids and sampling flags, plus the test client's tracestate as opaque vendor text. Absent when the Hub has no context; a Node that cannot read it uses the session's own context, and an older Node ignores it.",
          "required": [
            "traceparent"
          ],
          "properties": {
            "traceparent": {
              "type": "string",
              "maxLength": 256
            },
            "tracestate": {
              "type": "string",
              "maxLength": 512,
              "description": "The test client's own W3C tracestate, relayed as it came: opaque vendor text, never read or trusted by the Node beyond W3C's syntax."
            }
          }
        }
      }
    },
    "TunnelResponse": {
      "title": "TunnelResponse",
      "description": "Tunnel channel, Node to Hub: the Appium server's answer to the TunnelRequest with the same id.",
      "type": "object",
      "required": [
        "type",
        "id",
        "status",
        "body"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "http.response"
        },
        "id": {
          "type": "integer",
          "minimum": 0
        },
        "status": {
          "type": "integer",
          "description": "HTTP status; 502 when the Node could not reach Appium."
        },
        "body": {
          "type": "string"
        }
      }
    },
    "ArtifactUploadRequest": {
      "title": "ArtifactUploadRequest",
      "description": "Node asks the Hub where to upload a file it produced (docs/adr/0012-artifact-storage.md). The Hub answers with hub.artifact.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "artifact.upload_request"
        },
        "payload": {
          "title": "ArtifactUploadRequestPayload",
          "type": "object",
          "required": [
            "request_id",
            "device_udid",
            "kind",
            "content_type",
            "size_bytes",
            "sha256"
          ],
          "properties": {
            "request_id": {
              "description": "Chosen by the Node; a repeated id returns the same artifact.",
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "device_udid": {
              "description": "The device the file came from; must be attached to this Node.",
              "type": "string",
              "minLength": 1
            },
            "session_id": {
              "description": "The v1 session the file belongs to, if any; it must have run on this device.",
              "type": "string",
              "minLength": 1
            },
            "kind": {
              "type": "string",
              "enum": [
                "screenshot",
                "video",
                "device_log",
                "other",
                "network_capture"
              ]
            },
            "content_type": {
              "type": "string",
              "minLength": 1,
              "maxLength": 255
            },
            "size_bytes": {
              "description": "Exact size; the upload URL accepts no other.",
              "type": "integer",
              "minimum": 1
            },
            "sha256": {
              "description": "Lowercase hex SHA-256 of the content; the store verifies it.",
              "type": "string",
              "pattern": "^[0-9a-f]{64}$"
            },
            "media_started_at": {
              "description": "For a video: the Node's clock, epoch ms, when its first frame was captured (docs/adr/0037). The Hub shifts it by its own clock minus sent_at.",
              "type": "integer",
              "minimum": 0
            },
            "sent_at": {
              "description": "The Node's clock, epoch ms, when this request was sent; set on every attempt.",
              "type": "integer",
              "minimum": 0
            },
            "name": {
              "description": "Display file name; never part of the storage key.",
              "type": "string",
              "minLength": 1,
              "maxLength": 255
            }
          }
        }
      }
    },
    "ArtifactUploadComplete": {
      "title": "ArtifactUploadComplete",
      "description": "Node reports that its PUT to the upload URL succeeded. The Hub verifies the object and answers with hub.artifact.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "artifact.upload_complete"
        },
        "payload": {
          "title": "ArtifactUploadCompletePayload",
          "type": "object",
          "required": [
            "request_id",
            "artifact_id"
          ],
          "properties": {
            "request_id": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "artifact_id": {
              "type": "string",
              "minLength": 1
            }
          }
        }
      }
    },
    "HubArtifact": {
      "title": "HubArtifact",
      "description": "The Hub's answer to artifact.upload_request (with an upload target) or artifact.upload_complete.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "hub.artifact"
        },
        "payload": {
          "title": "HubArtifactPayload",
          "type": "object",
          "required": [
            "request_id",
            "status"
          ],
          "properties": {
            "request_id": {
              "type": "string",
              "minLength": 1
            },
            "status": {
              "type": "string",
              "enum": [
                "ok",
                "error"
              ]
            },
            "artifact_id": {
              "type": "string",
              "minLength": 1
            },
            "state": {
              "type": "string",
              "enum": [
                "pending",
                "available",
                "failed"
              ]
            },
            "upload": {
              "title": "ArtifactUploadTarget",
              "description": "Present while the artifact is pending. A bearer secret until expires_at: never log it.",
              "type": "object",
              "required": [
                "url",
                "method",
                "headers",
                "expires_at"
              ],
              "properties": {
                "url": {
                  "type": "string",
                  "minLength": 1
                },
                "method": {
                  "type": "string",
                  "enum": [
                    "PUT"
                  ]
                },
                "headers": {
                  "description": "Send exactly these headers with the PUT; they are part of the signature.",
                  "type": "object",
                  "additionalProperties": {
                    "type": "string"
                  }
                },
                "expires_at": {
                  "description": "RFC 3339.",
                  "type": "string",
                  "minLength": 1
                }
              }
            },
            "error": {
              "title": "HubArtifactError",
              "type": "object",
              "required": [
                "code",
                "message"
              ],
              "properties": {
                "code": {
                  "description": "storage_unavailable, unknown_device, unknown_session, too_large, invalid_request, unknown_artifact, verification_failed, internal.",
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              }
            }
          }
        }
      }
    },
    "SessionMetrics": {
      "title": "SessionMetrics",
      "description": "CPU and memory samples of an Appium session (docs/adr/0035), sent every few seconds and once more when the session ends. Sent only for a session whose automation.start carried metrics; a Hub that does not know this message closes the connection.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "session.metrics"
        },
        "payload": {
          "title": "SessionMetricsPayload",
          "type": "object",
          "required": [
            "session_id",
            "device_udid",
            "sent_at",
            "samples"
          ],
          "properties": {
            "session_id": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "device_udid": {
              "type": "string",
              "minLength": 1
            },
            "sent_at": {
              "description": "The Node's clock when it sent this, epoch ms: the Hub shifts the samples by its own clock minus this.",
              "type": "integer",
              "minimum": 0
            },
            "samples": {
              "type": "array",
              "maxItems": 120,
              "items": {
                "title": "MetricSample",
                "type": "object",
                "required": [
                  "at"
                ],
                "properties": {
                  "at": {
                    "description": "Epoch ms, Node clock.",
                    "type": "integer",
                    "minimum": 0
                  },
                  "device_cpu_pct": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 100
                  },
                  "device_mem_mb": {
                    "type": "number",
                    "minimum": 0
                  },
                  "device_mem_total_mb": {
                    "type": "number",
                    "minimum": 0
                  },
                  "app_cpu_pct": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 100
                  },
                  "app_mem_mb": {
                    "type": "number",
                    "minimum": 0
                  },
                  "app_id": {
                    "type": "string",
                    "maxLength": 255
                  }
                }
              }
            },
            "final": {
              "description": "The last batch of the session.",
              "type": "boolean"
            }
          }
        }
      }
    },
    "SessionCrash": {
      "title": "SessionCrash",
      "description": "An app crash or ANR the Node saw on the device during an Appium session (docs/adr/0058). Sent only for a session whose automation.start carried evidence.crashes true; at most 50 per session, from the Node's device log scan (Android) or its stored iPhone crash reports. A Hub that does not know this message closes the connection, so the Hub asks only Nodes that may send it.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "session.crash"
        },
        "payload": {
          "title": "SessionCrashPayload",
          "type": "object",
          "required": [
            "session_id",
            "kind",
            "process",
            "at",
            "summary",
            "source"
          ],
          "properties": {
            "session_id": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "kind": {
              "type": "string",
              "enum": [
                "crash",
                "anr"
              ]
            },
            "process": {
              "description": "The process name: an Android package (with its :sub-process suffix) or an iOS process name.",
              "type": "string",
              "minLength": 1,
              "maxLength": 256
            },
            "pid": {
              "type": "integer"
            },
            "at": {
              "description": "When it happened: epoch ms, UTC, as the log line or crash report says, else the Node's clock.",
              "type": "integer",
              "minimum": 0
            },
            "summary": {
              "description": "The exception and its first lines, or the report's termination reason and crashed thread; at most 8192 bytes, cut at a line.",
              "type": "string",
              "maxLength": 8192
            },
            "source": {
              "type": "string",
              "enum": [
                "logcat",
                "ios_crash_report"
              ]
            },
            "artifact": {
              "description": "File name of the stored crash report (iPhone).",
              "type": "string",
              "maxLength": 256
            }
          }
        }
      }
    },
    "AppReinstallRequest": {
      "title": "AppReinstallRequest",
      "description": "During device.cleanup, the Node asks whether the Hub's app library holds the build of an app that is installed on the device, so it can clear the app's data by reinstalling it (docs/adr/0013). Sent only when the cleanup command's params carry reinstall: true; a Hub that does not know this message closes the connection.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "app.reinstall_request"
        },
        "payload": {
          "title": "AppReinstallRequestPayload",
          "type": "object",
          "required": [
            "request_id",
            "device_udid",
            "command_id",
            "package_id"
          ],
          "properties": {
            "request_id": {
              "description": "Chosen by the Node; the answer carries it.",
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "device_udid": {
              "description": "The device being cleaned; must belong to this Node.",
              "type": "string",
              "minLength": 1
            },
            "command_id": {
              "description": "The device.cleanup command this is part of; the device must still be in that cleanup round.",
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "package_id": {
              "description": "The installed app's bundle id.",
              "type": "string",
              "minLength": 1,
              "maxLength": 255
            },
            "version": {
              "description": "CFBundleShortVersionString of the installed app, if it has one.",
              "type": "string",
              "maxLength": 255
            },
            "build_number": {
              "description": "CFBundleVersion of the installed app, if it has one.",
              "type": "string",
              "maxLength": 255
            }
          }
        }
      }
    },
    "HubAppReinstall": {
      "title": "HubAppReinstall",
      "description": "The Hub's answer to app.reinstall_request.",
      "type": "object",
      "required": [
        "protocol_version",
        "seq",
        "type",
        "payload"
      ],
      "properties": {
        "protocol_version": {
          "$ref": "#/definitions/ProtocolVersion"
        },
        "seq": {
          "$ref": "#/definitions/Seq"
        },
        "type": {
          "type": "string",
          "const": "hub.app_reinstall"
        },
        "payload": {
          "title": "HubAppReinstallPayload",
          "type": "object",
          "required": [
            "request_id",
            "status"
          ],
          "properties": {
            "request_id": {
              "type": "string",
              "minLength": 1
            },
            "status": {
              "description": "ok: app is the build to install. none: the library has no build of that id, version and build number that this device can install; reason says why. error: the request was refused.",
              "type": "string",
              "enum": [
                "ok",
                "none",
                "error"
              ]
            },
            "reason": {
              "type": "string"
            },
            "app": {
              "title": "AppReinstallBuild",
              "description": "Present when status is ok. download.url is a bearer secret until expires_at: never log it.",
              "type": "object",
              "required": [
                "app_id",
                "size_bytes",
                "sha256",
                "download"
              ],
              "properties": {
                "app_id": {
                  "type": "string",
                  "minLength": 1
                },
                "size_bytes": {
                  "type": "integer",
                  "minimum": 1
                },
                "sha256": {
                  "type": "string",
                  "pattern": "^[0-9a-f]{64}$"
                },
                "download": {
                  "title": "AppReinstallDownload",
                  "type": "object",
                  "required": [
                    "url",
                    "expires_at"
                  ],
                  "properties": {
                    "url": {
                      "type": "string",
                      "minLength": 1
                    },
                    "expires_at": {
                      "description": "RFC 3339.",
                      "type": "string",
                      "minLength": 1
                    }
                  }
                }
              }
            },
            "error": {
              "title": "HubAppReinstallError",
              "type": "object",
              "required": [
                "code",
                "message"
              ],
              "properties": {
                "code": {
                  "description": "unknown_device, not_cleaning, storage_unavailable, busy, internal.",
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              }
            }
          }
        }
      }
    },
    "LogRecord": {
      "title": "LogRecord",
      "type": "object",
      "required": [
        "ts",
        "level",
        "tag",
        "pid",
        "message"
      ],
      "properties": {
        "ts": {
          "description": "Unix ms. Android: the line's own time (logcat in UTC with the year). iOS: when the Node read the line, since the syslog relay gives seconds in the phone's local time and no year.",
          "type": "integer"
        },
        "level": {
          "type": "string",
          "enum": [
            "V",
            "D",
            "I",
            "W",
            "E",
            "F"
          ]
        },
        "tag": {
          "type": "string",
          "description": "Android: the logcat tag. iOS: the image that logged, else the process."
        },
        "pid": {
          "type": "integer",
          "minimum": 0
        },
        "process": {
          "type": "string",
          "description": "The process name, when known (Android: looked up by pid)."
        },
        "message": {
          "type": "string",
          "maxLength": 8192
        }
      }
    },
    "AutomationStartResult": {
      "title": "AutomationStartResult",
      "description": "The result of a successful automation.start (in CommandResult.result). capture is present only when the start carried capture (docs/adr/0034, XEN-136): ca says whether the Node put its capture CA in the device's system trust store before Appium started (an Android emulator below Android 14 with root reachable without restarting adbd: adbd already root, or su), and reason, when not, is one of real_device, android_14_or_later, no_root, install_failed, user_ca (a real Android phone set up with xenon-node android-capture-setup for this CA; only apps that trust user CAs are read). The capture runs either way. Absent from older Nodes, which a Hub reads as not installed.",
      "type": "object",
      "required": [
        "tunnel_id",
        "appium_port"
      ],
      "properties": {
        "tunnel_id": {
          "type": "string",
          "minLength": 1
        },
        "appium_port": {
          "type": "integer",
          "minimum": 1,
          "maximum": 65535
        },
        "network": {
          "title": "StartNetworkAnswer",
          "description": "Only when the start carried network_profile (docs/adr/0049): the profile as device.network answers it, applied before Appium started. Absent from older Nodes, which a Hub reads as not applied and applies with device.network once Appium is up.",
          "type": "object",
          "required": [
            "profile",
            "app_traffic"
          ],
          "properties": {
            "profile": {
              "type": "string",
              "enum": [
                "Normal",
                "4G",
                "3G",
                "Edge",
                "Offline"
              ]
            },
            "app_traffic": {
              "type": "string",
              "enum": [
                "shaped",
                "radios",
                "none"
              ]
            },
            "via": {
              "type": "string",
              "enum": [
                "console",
                "vpn"
              ]
            },
            "not_applied": {
              "type": "object",
              "required": [
                "reason"
              ],
              "properties": {
                "reason": {
                  "type": "string",
                  "maxLength": 64
                },
                "message": {
                  "type": "string",
                  "maxLength": 1024
                }
              }
            },
            "loss_ppm": {
              "description": "UDP loss each way the agent reports running, parts per million (docs/adr/0049); absent when none.",
              "type": "integer",
              "minimum": 0,
              "maximum": 1000000
            },
            "loss_not_applied": {
              "description": "Only when the start asked for loss that is not running: why.",
              "type": "object",
              "required": [
                "reason"
              ],
              "properties": {
                "reason": {
                  "type": "string",
                  "maxLength": 64
                },
                "message": {
                  "type": "string",
                  "maxLength": 1024
                }
              }
            }
          }
        },
        "capture": {
          "title": "CaptureStartAnswer",
          "type": "object",
          "required": [
            "ca"
          ],
          "properties": {
            "ca": {
              "type": "string",
              "enum": [
                "installed",
                "not_installed"
              ]
            },
            "reason": {
              "type": "string",
              "enum": [
                "real_device",
                "android_14_or_later",
                "no_root",
                "install_failed",
                "user_ca"
              ]
            }
          }
        },
        "app": {
          "title": "StartAppAnswer",
          "description": "Only when the start carried app (docs/adr/0060): where the Node keeps the fetched build until the session stops. Absent from older Nodes.",
          "type": "object",
          "required": [
            "path"
          ],
          "properties": {
            "path": {
              "type": "string",
              "minLength": 1,
              "maxLength": 4096
            }
          }
        }
      }
    },
    "LogBatch": {
      "title": "LogBatch",
      "description": "Log channel, Node to Hub (docs/adr/0029). A Node serving device.logs.open connects to /ws/nodes/logs/{stream_id} with headers x-xenon-node-id and x-xenon-node-credential and sends these as text frames, oldest record first. dropped counts the records left out since the previous frame because the stream ran faster than the Node sends (at most 2000 records a second). Not part of the /ws/nodes message union.",
      "type": "object",
      "required": [
        "type",
        "records"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "logs.batch"
        },
        "records": {
          "type": "array",
          "maxItems": 1000,
          "items": {
            "$ref": "#/definitions/LogRecord"
          }
        },
        "dropped": {
          "type": "integer",
          "minimum": 0
        }
      }
    }
  }
} as const;
