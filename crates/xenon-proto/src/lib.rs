//! Hub <-> Node protocol v1 (docs/adr/0003-node-protocol-v1.md).
//!
//! `proto/node-v1/protocol.schema.json` is the source of truth. These types mirror it by hand;
//! `tests/fixtures.rs` runs the shared fixtures in `proto/node-v1/fixtures` through them, the
//! same fixtures the TypeScript Hub is tested against, so the two cannot drift silently.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;

pub const PROTOCOL_VERSION: u64 = 1;
pub const NODE_WS_PATH: &str = "/ws/nodes";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Android,
    Ios,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostPlatform {
    Macos,
    Linux,
    Windows,
}

impl HostPlatform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            HostPlatform::Macos
        } else if cfg!(target_os = "windows") {
            HostPlatform::Windows
        } else {
            HostPlatform::Linux
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceType {
    Real,
    Simulator,
    Emulator,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportedDevice {
    pub udid: String,
    pub platform: Platform,
    pub os_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Who made the device (docs/adr/0020); absent from older Nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manufacturer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_type: Option<DeviceType>,
    /// False while the Node can see the device but cannot use it (unauthorized, offline).
    pub ready: bool,
    /// Why not, as a code; only when not ready, and absent from older Nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_ready_reason: Option<String>,
    /// Audio capture the Node probed on attach (ADR-0017); absent until probed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<AudioCapability>,
    /// What this Node will attempt on the device (docs/adr/0019). Absent from older Nodes, which
    /// the Hub treats as unknown, not as nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
}

/// What the Node can do with a device's audio (ADR-0017).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioCapability {
    /// Capture sources that opened on the device (Android: scrcpy audio source names).
    pub capture: Vec<String>,
    /// Why `capture` is empty or partial, e.g. `android_below_11`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeHello {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enrollment_token: Option<String>,
    pub agent_version: String,
    pub host_platform: HostPlatform,
    /// Every `command_type` this Node runs. Absent means the original six; the Hub sends nothing
    /// else. Plain strings so an older Hub accepts names it does not know.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_commands: Option<Vec<String>>,
    /// This Node's network capture CA certificate (docs/adr/0034).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_ca_pem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInventory {
    pub devices: Vec<ReportedDevice>,
}

/// `node.heartbeat`'s payload. `health` rides on a heartbeat only when the Node took a new sample
/// since the last one (docs/adr/0023), so an older Hub, which ignores unknown fields, still accepts
/// every heartbeat.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct NodeHeartbeat {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<NodeHealth>,
}

/// One health sample: the Node's host and its devices, as read at `sampled_at`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeHealth {
    /// RFC 3339.
    pub sampled_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<HostHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<DeviceHealth>>,
}

/// The most devices one sample may carry, as the schema says.
pub const MAX_HEALTH_DEVICES: usize = 256;

/// The machine the Node runs on (NOD-007). Every field optional: absent means not read.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct HostHealth {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_1m: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_available_bytes: Option<u64>,
    /// Of the file system holding the Node's state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_free_bytes: Option<u64>,
}

/// One device's metrics (DEV-006).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DeviceHealth {
    pub udid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery: Option<BatteryHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<StorageHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryHealth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thermal: Option<ThermalStatus>,
    /// Metrics the Node cannot read on this device at all, unlike a read that failed this time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported: Option<Vec<String>>,
    /// Why nothing could be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatteryHealth {
    /// 0 to 100.
    pub level_percent: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charging: Option<bool>,
    /// Connected to external power.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub powered: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature_c: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub condition: Option<BatteryCondition>,
}

/// Android `BatteryManager.BATTERY_HEALTH_*`, without `unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BatteryCondition {
    Good,
    Overheat,
    Dead,
    OverVoltage,
    Failure,
    Cold,
}

/// The user data partition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageHealth {
    pub total_bytes: u64,
    pub free_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryHealth {
    pub total_bytes: u64,
    pub available_bytes: u64,
}

/// Android `PowerManager.THERMAL_STATUS_*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThermalStatus {
    None,
    Light,
    Moderate,
    Severe,
    Critical,
    Emergency,
    Shutdown,
}

impl ThermalStatus {
    /// From `THERMAL_STATUS_*` (0 to 6); anything else is unknown.
    pub fn from_android(status: i64) -> Option<Self> {
        Some(match status {
            0 => ThermalStatus::None,
            1 => ThermalStatus::Light,
            2 => ThermalStatus::Moderate,
            3 => ThermalStatus::Severe,
            4 => ThermalStatus::Critical,
            5 => ThermalStatus::Emergency,
            6 => ThermalStatus::Shutdown,
            _ => return None,
        })
    }
}

impl NodeHealth {
    /// The schema's limits serde cannot express.
    fn check(&self) -> Result<(), ProtocolError> {
        let devices = self.devices.as_deref().unwrap_or_default();
        if devices.len() > MAX_HEALTH_DEVICES {
            return Err(invalid("health carries too many devices"));
        }
        for device in devices {
            if device.udid.is_empty() {
                return Err(invalid("device health udid must not be empty"));
            }
            if device
                .battery
                .as_ref()
                .is_some_and(|b| b.level_percent > 100)
            {
                return Err(invalid("battery level_percent must be 0 to 100"));
            }
        }
        if self.host.as_ref().and_then(|h| h.cpu_count) == Some(0) {
            return Err(invalid("cpu_count must be at least 1"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandAck {
    pub command_id: String,
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommandStatus {
    Ok,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

/// The `result` of a successful `automation.start`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationStartResult {
    pub tunnel_id: String,
    pub appium_port: u16,
    /// Only when the start carried `network_profile` (docs/adr/0049): `device.network`'s answer,
    /// applied before Appium started. Absent from older Nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<Map<String, Value>>,
    /// Only when the start carried `capture` (docs/adr/0034); absent from older Nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture: Option<CaptureStartAnswer>,
    /// Only when the start carried `app` (docs/adr/0060); absent from older Nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<StartAppAnswer>,
}

/// Where the Node keeps the app library build it fetched for the start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartAppAnswer {
    pub path: String,
}

/// Whether the Node put its capture CA in the device's system trust store (XEN-136).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureStartAnswer {
    pub ca: CaptureCaStatus,
    /// Why not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<CaptureCaReason>,
}

/// Why the capture CA was not installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CaptureCaReason {
    /// A real phone: nothing is installed on one.
    #[serde(rename = "real_device")]
    RealDevice,
    /// Android 14 or later: the store is in the Conscrypt APEX.
    #[serde(rename = "android_14_or_later")]
    Android14OrLater,
    /// Neither adbd as root nor `su`.
    #[serde(rename = "no_root")]
    NoRoot,
    /// Root was there and the install did not complete.
    #[serde(rename = "install_failed")]
    InstallFailed,
    /// A real Android phone set up with `xenon-node android-capture-setup` for this CA: it is in
    /// the phone's user store, so only apps that trust user CAs are read.
    #[serde(rename = "user_ca")]
    UserCa,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureCaStatus {
    Installed,
    NotInstalled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommandResult {
    pub command_id: String,
    pub status: CommandStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Map<String, Value>>,
}

impl CommandResult {
    pub fn ok(command_id: &str, result: Map<String, Value>) -> Self {
        CommandResult {
            command_id: command_id.to_string(),
            status: CommandStatus::Ok,
            error: None,
            result: Some(result),
        }
    }

    pub fn error(command_id: &str, code: &str, message: impl Into<String>) -> Self {
        CommandResult {
            command_id: command_id.to_string(),
            status: CommandStatus::Error,
            error: Some(CommandError {
                code: code.to_string(),
                message: message.into(),
            }),
            result: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubWelcome {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
    pub heartbeat_interval_ms: u64,
    pub dead_after_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HubErrorCode {
    Unauthorized,
    UnsupportedVersion,
    InvalidMessage,
    HelloRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubError {
    pub code: HubErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommandType {
    #[serde(rename = "lease.grant")]
    LeaseGrant,
    #[serde(rename = "lease.end")]
    LeaseEnd,
    #[serde(rename = "stream.open")]
    StreamOpen,
    #[serde(rename = "stream.close")]
    StreamClose,
    #[serde(rename = "automation.start")]
    AutomationStart,
    #[serde(rename = "automation.stop")]
    AutomationStop,
    /// Wipe what an ended lease left on the device (docs/adr/0013).
    #[serde(rename = "device.cleanup")]
    DeviceCleanup,
    /// Install an app from the library through a signed download URL.
    #[serde(rename = "app.install")]
    AppInstall,
    #[serde(rename = "app.uninstall")]
    AppUninstall,
    #[serde(rename = "app.launch")]
    AppLaunch,
    #[serde(rename = "app.terminate")]
    AppTerminate,
    /// Capture the screen and store it as a screenshot artifact of the session.
    #[serde(rename = "device.screenshot")]
    DeviceScreenshot,
    /// Set locale, time zone, appearance, font scale, density, clock, location or
    /// orientation for the session (docs/adr/0024); cleanup puts them back.
    #[serde(rename = "device.configure")]
    DeviceConfigure,
    /// Stream the device's log live to the Hub over a log channel (docs/adr/0029).
    #[serde(rename = "device.logs.open")]
    DeviceLogsOpen,
    #[serde(rename = "device.logs.close")]
    DeviceLogsClose,
    /// Read the device's clipboard as plain text.
    #[serde(rename = "device.clipboard")]
    DeviceClipboard,
    /// Apply a network profile: radios off for `Offline`, an emulator's throttling for the others
    /// (docs/adr/0032); cleanup puts both back.
    #[serde(rename = "device.network")]
    DeviceNetwork,
    /// The plugin's capture scripts on a running capture (docs/adr/0034).
    #[serde(rename = "network.capture")]
    NetworkCapture,
    /// Start recording the device for the session holding its lease, mid-lease (docs/adr/0048).
    #[serde(rename = "recording.start")]
    RecordingStart,
    /// Stop that recording; its parts are uploaded as for one asked for at the grant.
    #[serde(rename = "recording.stop")]
    RecordingStop,
}

impl CommandType {
    /// Every command type, in protocol order.
    pub const ALL: [CommandType; 20] = [
        CommandType::LeaseGrant,
        CommandType::LeaseEnd,
        CommandType::StreamOpen,
        CommandType::StreamClose,
        CommandType::AutomationStart,
        CommandType::AutomationStop,
        CommandType::DeviceCleanup,
        CommandType::AppInstall,
        CommandType::AppUninstall,
        CommandType::AppLaunch,
        CommandType::AppTerminate,
        CommandType::DeviceScreenshot,
        CommandType::DeviceConfigure,
        CommandType::DeviceLogsOpen,
        CommandType::DeviceLogsClose,
        CommandType::DeviceClipboard,
        CommandType::DeviceNetwork,
        CommandType::NetworkCapture,
        CommandType::RecordingStart,
        CommandType::RecordingStop,
    ];

    /// Lease commands and cleanup move the device's fencing token. Stream commands carry token 0
    /// and are not fenced; automation.start and the app commands must carry the current lease's
    /// token but do not change it.
    pub fn is_fenced(self) -> bool {
        matches!(
            self,
            CommandType::LeaseGrant | CommandType::LeaseEnd | CommandType::DeviceCleanup
        )
    }

    /// The name on the wire, as listed in `node.hello` `supported_commands`.
    /// Commands that act on the device for the lease it is under: refused unless their token is
    /// that lease's.
    pub fn needs_current_lease(self) -> bool {
        matches!(
            self,
            CommandType::AutomationStart
                | CommandType::AppInstall
                | CommandType::AppUninstall
                | CommandType::AppLaunch
                | CommandType::AppTerminate
                | CommandType::DeviceScreenshot
                | CommandType::DeviceConfigure
                | CommandType::DeviceLogsOpen
                | CommandType::DeviceClipboard
                | CommandType::DeviceNetwork
                | CommandType::NetworkCapture
                | CommandType::RecordingStart
                | CommandType::RecordingStop
        )
    }

    pub fn wire_name(self) -> &'static str {
        match self {
            CommandType::LeaseGrant => "lease.grant",
            CommandType::LeaseEnd => "lease.end",
            CommandType::StreamOpen => "stream.open",
            CommandType::StreamClose => "stream.close",
            CommandType::AutomationStart => "automation.start",
            CommandType::AutomationStop => "automation.stop",
            CommandType::DeviceCleanup => "device.cleanup",
            CommandType::AppInstall => "app.install",
            CommandType::AppUninstall => "app.uninstall",
            CommandType::AppLaunch => "app.launch",
            CommandType::AppTerminate => "app.terminate",
            CommandType::DeviceScreenshot => "device.screenshot",
            CommandType::DeviceConfigure => "device.configure",
            CommandType::DeviceLogsOpen => "device.logs.open",
            CommandType::DeviceLogsClose => "device.logs.close",
            CommandType::DeviceClipboard => "device.clipboard",
            CommandType::DeviceNetwork => "device.network",
            CommandType::NetworkCapture => "network.capture",
            CommandType::RecordingStart => "recording.start",
            CommandType::RecordingStop => "recording.stop",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Command {
    /// Idempotency key: the Node runs a repeated command_id once.
    pub command_id: String,
    pub command_type: CommandType,
    pub device_udid: String,
    /// Decimal string of a 64-bit integer. Use [`Command::fencing_token`] to read it.
    pub fencing_token: String,
    /// RFC 3339 UTC time after which the command must not start.
    pub deadline: String,
    pub params: Map<String, Value>,
}

impl Command {
    pub fn fencing_token(&self) -> u64 {
        // Validated in `parse`, so this cannot fail for a parsed message.
        self.fencing_token.parse().unwrap_or(0)
    }
}

/// Kinds of file a Node may upload (docs/adr/0012-artifact-storage.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Screenshot,
    Video,
    DeviceLog,
    Other,
    /// A session's network capture as HAR 1.2 (docs/adr/0034).
    NetworkCapture,
}

/// Node asks where to upload a file it produced; the Hub answers with [`HubArtifact`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactUploadRequest {
    /// Chosen by the Node; repeating it returns the same artifact.
    pub request_id: String,
    pub device_udid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub kind: ArtifactKind,
    pub content_type: String,
    /// Exact size; the upload URL accepts no other.
    pub size_bytes: u64,
    /// Lowercase hex SHA-256 of the content.
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// A video's first frame, Node clock, epoch ms (docs/adr/0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_started_at: Option<u64>,
    /// When this request was sent, Node clock, epoch ms: the Hub corrects the time above by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<u64>,
}

/// Node reports that its PUT succeeded; the Hub verifies the object and answers again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactUploadComplete {
    pub request_id: String,
    pub artifact_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactState {
    Pending,
    Available,
    Failed,
}

/// Where and how to PUT the file. A bearer secret until `expires_at`: never log it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactUploadTarget {
    pub url: String,
    /// Always `PUT`.
    pub method: String,
    /// Send exactly these headers; they are part of the signature.
    pub headers: std::collections::BTreeMap<String, String>,
    pub expires_at: String,
}

/// The Hub's answer to an upload request or completion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubArtifact {
    pub request_id: String,
    pub status: CommandStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<ArtifactState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload: Option<ArtifactUploadTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,
}

/// During `device.cleanup`, the Node asks whether the Hub's app library holds the build of an
/// installed app, to clear the app's data by reinstalling it; the Hub answers with
/// [`HubAppReinstall`]. Sent only when the cleanup's params carry `reinstall: true`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppReinstallRequest {
    pub request_id: String,
    pub device_udid: String,
    /// The `device.cleanup` command this is part of.
    pub command_id: String,
    pub package_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_number: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReinstallStatus {
    /// `app` is the build to install.
    Ok,
    /// The library has no build this device can install; `reason` says why.
    None,
    Error,
}

/// Where to fetch a build. A bearer secret until `expires_at`: never log it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppReinstallDownload {
    pub url: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppReinstallBuild {
    pub app_id: String,
    pub size_bytes: u64,
    /// Lowercase hex SHA-256 of the file.
    pub sha256: String,
    pub download: AppReinstallDownload,
}

/// One CPU and memory sample of a session (docs/adr/0035); a figure the Node could not read is
/// absent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct MetricSample {
    /// Epoch ms, the Node's clock.
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_cpu_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_mem_mb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_mem_total_mb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_cpu_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_mem_mb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
}

/// A batch of a session's samples, Node to Hub; sent only when `automation.start` asked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionMetrics {
    pub session_id: String,
    pub device_udid: String,
    /// The Node's clock when sent, epoch ms.
    pub sent_at: u64,
    pub samples: Vec<MetricSample>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#final: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CrashKind {
    Crash,
    Anr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CrashSource {
    Logcat,
    IosCrashReport,
}

/// An app crash or ANR seen during a session, Node to Hub; sent only when `automation.start`
/// carried `evidence.crashes` (ADR-0058), at most 50 per session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionCrash {
    pub session_id: String,
    pub kind: CrashKind,
    pub process: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i64>,
    /// Epoch ms, UTC.
    pub at: u64,
    /// At most 8192 bytes, cut at a line.
    pub summary: String,
    pub source: CrashSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
}

/// The Hub's answer to [`AppReinstallRequest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubAppReinstall {
    pub request_id: String,
    pub status: ReinstallStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<AppReinstallBuild>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,
}

/// Media channel path a Node opens per stream; append the stream id.
pub const NODE_MEDIA_WS_PREFIX: &str = "/ws/nodes/media/";
/// Tunnel channel path a Node opens per automation session; append the tunnel id.
pub const NODE_TUNNEL_WS_PREFIX: &str = "/ws/nodes/tunnel/";
/// Network channel path a Node opens per automation session that uses a private-network tunnel
/// (ADR-0025); append the channel id. Binary relay frames, see `xenon_node::net_tunnel`.
pub const NODE_NET_WS_PREFIX: &str = "/ws/nodes/net/";
/// Log channel path a Node opens per live device log (docs/adr/0029); append the stream id.
pub const NODE_LOGS_WS_PREFIX: &str = "/ws/nodes/logs/";

/// One HTTP request for the Node's Appium server, Hub to Node over a tunnel channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "http.request")]
pub struct TunnelRequest {
    pub id: u64,
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// False for the Hub's own requests (self-healing, ADR-0031): no failure screenshot is taken
    /// for them. Absent means true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<bool>,
    /// The W3C trace context of the Hub's span for this command (docs/adr/0040), so the Node's
    /// span joins the same trace. Absent when the Hub has none; an older Node ignores it. One
    /// that is not an object with a string `traceparent` reads as absent: it never costs the
    /// command.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "lenient_trace"
    )]
    pub trace: Option<TraceContext>,
}

fn lenient_trace<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<TraceContext>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.and_then(|v| serde_json::from_value(v).ok()))
}

/// A W3C trace context (`traceparent`, `tracestate`) the Hub hands a Node with
/// `automation.start` and each tunnel request (docs/adr/0040). Only ids and sampling flags: a
/// Node that cannot read it starts its spans in a trace of their own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceContext {
    pub traceparent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracestate: Option<String>,
}

/// Appium's answer to the TunnelRequest with the same id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "http.response")]
pub struct TunnelResponse {
    pub id: u64,
    pub status: u16,
    pub body: String,
}

/// Bits of the flags byte that starts every binary media frame.
pub const MEDIA_FLAG_CONFIG: u8 = 0x01;
pub const MEDIA_FLAG_KEYFRAME: u8 = 0x02;

/// First text frame on a media channel, Node to Hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "stream.meta")]
pub struct MediaMeta {
    pub codec: String,
    pub width: u32,
    pub height: u32,
}

/// One line of a device's log, as a log channel carries it (docs/adr/0029).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogRecord {
    /// Unix ms: Android's own time for the line; on iOS when the Node read it.
    pub ts: i64,
    /// V, D, I, W, E or F.
    pub level: String,
    pub tag: String,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
    pub message: String,
}

/// A text frame on a log channel, Node to Hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "logs.batch")]
pub struct LogBatch {
    pub records: Vec<LogRecord>,
    /// Records left out since the previous frame because the log ran faster than it is sent.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dropped: u64,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// Hub to Node over a media channel: a fresh codec config and keyframe, please. Needs no lease;
/// the Node rate-limits it, since restarting the encoder resets every viewer's decoder. An enum,
/// not a unit struct: serde checks an enum's tag value, and ignores a struct's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum MediaKeyframeRequest {
    #[serde(rename = "stream.keyframe")]
    Request,
}

/// One input event, Hub to Node over a media channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "input")]
pub struct MediaInput {
    /// Must be the token of the lease the device is currently under.
    pub fencing_token: String,
    pub event: InputEvent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TouchAction {
    Down,
    Move,
    Up,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum InputEvent {
    Touch {
        action: TouchAction,
        x: f64,
        y: f64,
    },
    Key {
        keycode: u32,
    },
    Text {
        text: String,
    },
    /// Put the text on the device's clipboard and paste it.
    Paste {
        text: String,
    },
    /// A wheel scroll at a point, in notches: `dx` right and `dy` up are positive.
    Scroll {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
}

/// Build one binary media frame: flags, big-endian presentation time, then the access unit.
pub fn encode_media_frame(config: bool, keyframe: bool, pts_us: u64, data: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(9 + data.len());
    let mut flags = 0u8;
    if config {
        flags |= MEDIA_FLAG_CONFIG;
    }
    if keyframe {
        flags |= MEDIA_FLAG_KEYFRAME;
    }
    frame.push(flags);
    frame.extend_from_slice(&pts_us.to_be_bytes());
    frame.extend_from_slice(data);
    frame
}

/// Every message body, by its `type`.
#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    NodeHello(NodeHello),
    NodeInventory(NodeInventory),
    NodeHeartbeat(NodeHeartbeat),
    CommandAck(CommandAck),
    CommandResult(CommandResult),
    HubWelcome(HubWelcome),
    HubError(HubError),
    Command(Command),
    ArtifactUploadRequest(ArtifactUploadRequest),
    ArtifactUploadComplete(ArtifactUploadComplete),
    HubArtifact(HubArtifact),
    AppReinstallRequest(AppReinstallRequest),
    HubAppReinstall(HubAppReinstall),
    SessionMetrics(SessionMetrics),
    SessionCrash(SessionCrash),
}

impl Body {
    pub fn type_name(&self) -> &'static str {
        match self {
            Body::NodeHello(_) => "node.hello",
            Body::NodeInventory(_) => "node.inventory",
            Body::NodeHeartbeat(_) => "node.heartbeat",
            Body::CommandAck(_) => "command.ack",
            Body::CommandResult(_) => "command.result",
            Body::HubWelcome(_) => "hub.welcome",
            Body::HubError(_) => "hub.error",
            Body::Command(_) => "command",
            Body::ArtifactUploadRequest(_) => "artifact.upload_request",
            Body::ArtifactUploadComplete(_) => "artifact.upload_complete",
            Body::HubArtifact(_) => "hub.artifact",
            Body::AppReinstallRequest(_) => "app.reinstall_request",
            Body::HubAppReinstall(_) => "hub.app_reinstall",
            Body::SessionMetrics(_) => "session.metrics",
            Body::SessionCrash(_) => "session.crash",
        }
    }

    pub fn sent_by_node(&self) -> bool {
        matches!(
            self,
            Body::NodeHello(_)
                | Body::NodeInventory(_)
                | Body::NodeHeartbeat(_)
                | Body::CommandAck(_)
                | Body::CommandResult(_)
                | Body::ArtifactUploadRequest(_)
                | Body::ArtifactUploadComplete(_)
                | Body::AppReinstallRequest(_)
                | Body::SessionMetrics(_)
                | Body::SessionCrash(_)
        )
    }

    fn payload(&self) -> Value {
        let value = match self {
            Body::NodeHello(p) => serde_json::to_value(p),
            Body::NodeInventory(p) => serde_json::to_value(p),
            Body::NodeHeartbeat(p) => serde_json::to_value(p),
            Body::CommandAck(p) => serde_json::to_value(p),
            Body::CommandResult(p) => serde_json::to_value(p),
            Body::HubWelcome(p) => serde_json::to_value(p),
            Body::HubError(p) => serde_json::to_value(p),
            Body::Command(p) => serde_json::to_value(p),
            Body::ArtifactUploadRequest(p) => serde_json::to_value(p),
            Body::ArtifactUploadComplete(p) => serde_json::to_value(p),
            Body::HubArtifact(p) => serde_json::to_value(p),
            Body::AppReinstallRequest(p) => serde_json::to_value(p),
            Body::SessionMetrics(p) => serde_json::to_value(p),
            Body::SessionCrash(p) => serde_json::to_value(p),
            Body::HubAppReinstall(p) => serde_json::to_value(p),
        };
        value.expect("protocol types always serialize")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub seq: u64,
    pub body: Body,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    UnsupportedVersion(u64),
    Invalid(String),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProtocolError::UnsupportedVersion(v) => {
                write!(
                    f,
                    "protocol version {v} is not supported (expected {PROTOCOL_VERSION})"
                )
            }
            ProtocolError::Invalid(why) => write!(f, "invalid message: {why}"),
        }
    }
}

impl std::error::Error for ProtocolError {}

fn invalid(why: impl Into<String>) -> ProtocolError {
    ProtocolError::Invalid(why.into())
}

/// Serialize a message. Each sender numbers its own messages from 0 per connection.
pub fn encode(seq: u64, body: &Body) -> String {
    json!({
        "protocol_version": PROTOCOL_VERSION,
        "seq": seq,
        "type": body.type_name(),
        "payload": body.payload(),
    })
    .to_string()
}

/// Parse and validate any protocol message. Unknown extra properties are ignored.
pub fn parse(text: &str) -> Result<Message, ProtocolError> {
    let value: Value = serde_json::from_str(text).map_err(|_| invalid("not valid JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| invalid("message must be a JSON object"))?;

    let version = object
        .get("protocol_version")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid("protocol_version must be an integer"))?;
    if version != PROTOCOL_VERSION {
        return Err(ProtocolError::UnsupportedVersion(version));
    }
    let seq = object
        .get("seq")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid("seq must be a non-negative integer"))?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("type must be a string"))?;
    let payload = object
        .get("payload")
        .filter(|p| p.is_object())
        .cloned()
        .ok_or_else(|| invalid("payload must be an object"))?;

    fn from<T: serde::de::DeserializeOwned>(
        kind: &str,
        payload: Value,
    ) -> Result<T, ProtocolError> {
        serde_json::from_value(payload).map_err(|e| invalid(format!("invalid {kind}: {e}")))
    }

    let body = match kind {
        "node.hello" => {
            let hello: NodeHello = from(kind, payload)?;
            if hello.name.is_empty() {
                return Err(invalid("node.hello name must not be empty"));
            }
            Body::NodeHello(hello)
        }
        "node.inventory" => Body::NodeInventory(from(kind, payload)?),
        "node.heartbeat" => {
            let heartbeat: NodeHeartbeat = from(kind, payload)?;
            if let Some(health) = &heartbeat.health {
                health.check()?;
            }
            Body::NodeHeartbeat(heartbeat)
        }
        "command.ack" => Body::CommandAck(from(kind, payload)?),
        "command.result" => Body::CommandResult(from(kind, payload)?),
        "hub.welcome" => Body::HubWelcome(from(kind, payload)?),
        "hub.error" => Body::HubError(from(kind, payload)?),
        "command" => {
            let command: Command = from(kind, payload)?;
            if command.fencing_token.is_empty()
                || !command.fencing_token.bytes().all(|b| b.is_ascii_digit())
                || command.fencing_token.parse::<u64>().is_err()
            {
                return Err(invalid(
                    "fencing_token must be a decimal 64-bit integer string",
                ));
            }
            if command.command_id.is_empty() || command.device_udid.is_empty() {
                return Err(invalid("command_id and device_udid must not be empty"));
            }
            Body::Command(command)
        }
        "artifact.upload_request" => {
            let request: ArtifactUploadRequest = from(kind, payload)?;
            if request.request_id.is_empty()
                || request.request_id.len() > 128
                || request.device_udid.is_empty()
                || request.content_type.is_empty()
                || request.content_type.len() > 255
            {
                return Err(invalid(
                    "artifact.upload_request needs request_id, device_udid and content_type",
                ));
            }
            if request.size_bytes == 0 {
                return Err(invalid(
                    "artifact.upload_request size_bytes must be at least 1",
                ));
            }
            if request.sha256.len() != 64
                || !request
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err(invalid("sha256 must be 64 lowercase hex digits"));
            }
            if matches!(&request.session_id, Some(s) if s.is_empty())
                || matches!(&request.name, Some(n) if n.is_empty() || n.len() > 255)
            {
                return Err(invalid("session_id and name must not be empty"));
            }
            Body::ArtifactUploadRequest(request)
        }
        "artifact.upload_complete" => {
            let complete: ArtifactUploadComplete = from(kind, payload)?;
            if complete.request_id.is_empty()
                || complete.request_id.len() > 128
                || complete.artifact_id.is_empty()
            {
                return Err(invalid(
                    "artifact.upload_complete needs request_id and artifact_id",
                ));
            }
            Body::ArtifactUploadComplete(complete)
        }
        "hub.artifact" => {
            let answer: HubArtifact = from(kind, payload)?;
            if answer.request_id.is_empty() {
                return Err(invalid("hub.artifact request_id must not be empty"));
            }
            if matches!(&answer.upload, Some(u) if u.method != "PUT" || u.url.is_empty()) {
                return Err(invalid("hub.artifact upload must be a PUT with a url"));
            }
            Body::HubArtifact(answer)
        }
        "session.metrics" => Body::SessionMetrics(from(kind, payload)?),
        "session.crash" => {
            let crash: SessionCrash = from(kind, payload)?;
            if crash.session_id.is_empty() || crash.session_id.len() > 128 {
                return Err(invalid(
                    "session.crash session_id must be 1 to 128 characters",
                ));
            }
            if crash.process.is_empty() || crash.process.len() > 256 {
                return Err(invalid("session.crash process must be 1 to 256 characters"));
            }
            if crash.summary.len() > 8192 {
                return Err(invalid("session.crash summary must be at most 8192 bytes"));
            }
            if matches!(&crash.artifact, Some(a) if a.len() > 256) {
                return Err(invalid(
                    "session.crash artifact must be at most 256 characters",
                ));
            }
            Body::SessionCrash(crash)
        }
        "app.reinstall_request" => {
            let request: AppReinstallRequest = from(kind, payload)?;
            let too_long = |text: &Option<String>| matches!(text, Some(t) if t.len() > 255);
            if request.request_id.is_empty()
                || request.request_id.len() > 128
                || request.device_udid.is_empty()
                || request.command_id.is_empty()
                || request.command_id.len() > 128
                || request.package_id.is_empty()
                || request.package_id.len() > 255
                || too_long(&request.version)
                || too_long(&request.build_number)
            {
                return Err(invalid(
                    "app.reinstall_request needs request_id, device_udid, command_id and package_id",
                ));
            }
            Body::AppReinstallRequest(request)
        }
        "hub.app_reinstall" => {
            let answer: HubAppReinstall = from(kind, payload)?;
            if answer.request_id.is_empty() {
                return Err(invalid("hub.app_reinstall request_id must not be empty"));
            }
            let bad_build = |b: &AppReinstallBuild| {
                b.app_id.is_empty()
                    || b.size_bytes == 0
                    || b.download.url.is_empty()
                    || b.download.expires_at.is_empty()
                    || b.sha256.len() != 64
                    || !b
                        .sha256
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            };
            if matches!(&answer.app, Some(b) if bad_build(b)) {
                return Err(invalid(
                    "hub.app_reinstall app needs app_id, size_bytes, sha256 and download",
                ));
            }
            Body::HubAppReinstall(answer)
        }
        other => return Err(invalid(format!("unknown message type {other:?}"))),
    };
    Ok(Message { seq, body })
}

/// Parse a message a Node received. Rejects types only a Node may send.
pub fn parse_hub_message(text: &str) -> Result<Message, ProtocolError> {
    let message = parse(text)?;
    if message.body.sent_by_node() {
        return Err(invalid(format!(
            "{} cannot be sent by the Hub",
            message.body.type_name()
        )));
    }
    Ok(message)
}
