#!/usr/bin/env bash
# Installs the Xenon Node agent (crates/xenon-node) as a service that starts at boot or login.
# See docs/node-install.md.
#
#   curl -fsSL <url>/install-node.sh | sudo bash -s -- --hub-url http://hub:4723      # Linux
#   curl -fsSL <url>/install-node.sh | bash -s -- --hub-url http://hub:4723           # macOS
#
# Linux: a systemd system service running as the "xenon" user (needs root).
# macOS: a launchd agent of the logged-in user (never root), so the iOS capture helper can be
#        given camera permission in that user's session.
#
# The enrollment token is read from a file (--enrollment-token-file), stdin
# (--enrollment-token-file -) or a hidden prompt; never from the command line, so it stays out of
# shell history and process listings. It is written only to a mode 0600 config file.
#
# Running it again upgrades: the binary and helpers are replaced, the config is kept unless a flag
# changes it, and the Node's stored credential (its state file) is never touched. --uninstall
# keeps the credential too; only --uninstall --purge deletes it.
#
# Written for bash 3.2 (macOS /bin/bash). Never add `set -x`: it would print the token.
set -euo pipefail
umask 077

REPO="Rabindra184/xenon-lab"
DEFAULT_RELEASE_BASE="https://github.com/${REPO}/releases"

log() { printf 'xenon-node install: %s\n' "$*" >&2; }
warn() { printf 'xenon-node install: warning: %s\n' "$*" >&2; }
die() {
  printf 'xenon-node install: error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: install-node.sh [options]

Install or upgrade:
  --hub-url URL                 Hub base URL, e.g. http://hub.lab:4723 (required on first install)
  --enrollment-token-file FILE  file holding an enrollment token: an organisation's single-use
                                xne_... token, or the Hub's XENON_NODE_TOKEN; "-" reads stdin.
                                Without it the installer prompts (hidden), unless the Node
                                already has a credential or a token is already configured.
  --name NAME                   Node name (default: kept from the existing install, else the
                                name of an existing ~/.xenon/node-<name>.json, else the host name)
  --version TAG                 release to install, e.g. v0.2.0 (default: latest)
  --archive FILE                install from a local release archive instead of downloading
  --binary FILE                 install this xenon-node binary (e.g. target/release/xenon-node)
  --capture-app DIR             macOS: install this XenonCapture.app (native/ios-capture)
  --ios-input-xctestrun FILE    macOS: xctestrun of the iOS input runner (native/ios-input-runner);
                                without it iOS streams are view-only
  --android-agent DIR           install the Xenon Android agent APKs from DIR (agent-debug.apk and
                                agent-debug-androidTest.apk) instead of the archive's; needed with
                                --binary for on-phone network shaping of real Android phones
  --codesign-identity ID        macOS: sign the capture helper with this certificate, so an
                                upgrade does not ask for camera permission again. "auto" takes
                                the first Apple Development certificate in the keychain (a free
                                Apple ID has one once Xcode is signed in); or a certificate's
                                SHA-1; "-" goes back to ad hoc. Remembered for upgrades.
  --env KEY=VALUE               extra Node setting (XENON_*, RUST_LOG, ANDROID_HOME, ANDROID_SDK_ROOT or
                                JAVA_HOME), repeatable; not for secrets
  --user NAME                   Linux: run the service as NAME instead of the "xenon" user
  --no-deps                     do not install adb / libimobiledevice / ideviceinstaller
  --no-start                    write the service but do not start it
  --upgrade                     non-interactive upgrade of an existing install
  --dry-run                     check the options and print what would be installed or removed,
                                with the files it would write (token redacted); changes nothing,
                                downloads nothing, never prompts

Remove:
  --uninstall                   remove the service, binary, helpers and config (which holds the
                                token); keep the Node's credential and logs
  --purge                       with --uninstall: also delete the credential and everything the
                                Node kept beside it (capture CA key, cleanup records, recordings
                                and logs not yet uploaded); the Node then needs a new enrollment
                                token

Testing and layout:
  --prefix DIR                  install directory (macOS default ~/.xenon; Linux default /usr/local)
  --label NAME                  service name (macOS default dev.xenon.node; Linux default xenon-node)
  --release-base-url URL        where releases live (default the GitHub releases of the repo)
  -h, --help
USAGE
}

# ── small helpers ────────────────────────────────────────────

# Quote for POSIX sh.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# Escape for XML text.
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

have() { command -v "$1" >/dev/null 2>&1; }

# A precondition of a real install; a dry run only reports it.
must() {
  if [ "$DRY_RUN" = 1 ]; then warn "$* (a real run stops here)"; else die "$*"; fi
}

has_tty() { { : </dev/tty; } 2>/dev/null; }

# A config value must survive both `sh` sourcing and systemd's EnvironmentFile parsing, which agree
# on KEY='value' as long as the value has no single quote, backslash or line break.
check_value() {
  case "$2" in
    *"'"* | *\\* | *$'\n'* | *$'\r'*)
      die "$1 must not contain quotes, backslashes or line breaks"
      ;;
  esac
}

# Read KEY from our own KEY='value' config without sourcing it.
config_get() {
  local key="$1" file="$2" line value
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key="*)
        value="${line#"$key="}"
        value="${value#\'}"
        value="${value%\'}"
        printf '%s' "$value"
        return 0
        ;;
    esac
  done <"$file"
  return 1
}

sha256_of() {
  if have sha256sum; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# ── argument parsing ─────────────────────────────────────────

HUB_URL=""
TOKEN_FILE=""
NAME=""
VERSION=""
ARCHIVE=""
BINARY=""
CAPTURE_APP=""
ANDROID_AGENT=""
INPUT_XCTESTRUN=""
CODESIGN=""
EXTRA_ENV=()
RUN_USER=""
NO_DEPS=0
NO_START=0
UPGRADE=0
DRY_RUN=0
UNINSTALL=0
PURGE=0
PREFIX=""
LABEL=""
RELEASE_BASE="${XENON_RELEASE_BASE_URL:-$DEFAULT_RELEASE_BASE}"

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --hub-url) HUB_URL="${2:?--hub-url needs a value}"; shift 2 ;;
      --enrollment-token-file) TOKEN_FILE="${2:?--enrollment-token-file needs a file or -}"; shift 2 ;;
      --enrollment-token | --token)
        die "pass the token with --enrollment-token-file FILE (or - for stdin), or answer the prompt; a token on the command line ends up in shell history"
        ;;
      --name) NAME="${2:?--name needs a value}"; shift 2 ;;
      --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
      --archive) ARCHIVE="${2:?--archive needs a file}"; shift 2 ;;
      --binary) BINARY="${2:?--binary needs a file}"; shift 2 ;;
      --capture-app) CAPTURE_APP="${2:?--capture-app needs a directory}"; shift 2 ;;
      --android-agent) ANDROID_AGENT="${2:?--android-agent needs a directory}"; shift 2 ;;
      --ios-input-xctestrun) INPUT_XCTESTRUN="${2:?--ios-input-xctestrun needs a file}"; shift 2 ;;
      --codesign-identity) CODESIGN="${2:?--codesign-identity needs auto, a SHA-1 or -}"; shift 2 ;;
      --env) EXTRA_ENV+=("${2:?--env needs KEY=VALUE}"); shift 2 ;;
      --user) RUN_USER="${2:?--user needs a name}"; shift 2 ;;
      --no-deps) NO_DEPS=1; shift ;;
      --no-start) NO_START=1; shift ;;
      --upgrade) UPGRADE=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --uninstall) UNINSTALL=1; shift ;;
      --purge) PURGE=1; shift ;;
      --prefix) PREFIX="${2:?--prefix needs a directory}"; shift 2 ;;
      --label) LABEL="${2:?--label needs a value}"; shift 2 ;;
      --release-base-url) RELEASE_BASE="${2:?--release-base-url needs a URL}"; shift 2 ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $1" ;;
    esac
  done
  if [ "$PURGE" = 1 ] && [ "$UNINSTALL" = 0 ]; then
    die "--purge only goes with --uninstall"
  fi
  if [ -n "$ARCHIVE" ] && [ -n "$BINARY" ]; then
    die "use --archive or --binary, not both"
  fi
}

# ── platform and layout ──────────────────────────────────────

OS=""
PLATFORM=""
BIN_DIR=""
BIN=""
CONFIG_DIR=""
CONFIG=""
SERVICE_FILE=""
STATE_DIR=""
LOG_DIR=""
CAPTURE_DEST=""
AGENT_DEST=""
WRAPPER=""

detect_platform() {
  local kernel arch
  kernel="$(uname -s)"
  arch="$(uname -m)"
  # Lets a test render the other platform's files; never used for a real install.
  if [ -n "${XENON_INSTALL_OS:-}" ]; then
    [ "$DRY_RUN" = 1 ] || die "XENON_INSTALL_OS only works with --dry-run"
    case "$XENON_INSTALL_OS" in
      macos) kernel=Darwin ;;
      linux) kernel=Linux arch=x86_64 ;;
      *) die "XENON_INSTALL_OS must be macos or linux" ;;
    esac
  fi
  case "$kernel" in
    Darwin)
      OS=macos
      PLATFORM=macos-universal
      ;;
    Linux)
      OS=linux
      case "$arch" in
        x86_64 | amd64) PLATFORM=linux-x86_64 ;;
        aarch64 | arm64) PLATFORM=linux-aarch64 ;;
        *) die "no Xenon Node build for Linux on $arch" ;;
      esac
      ;;
    *) die "unsupported system $kernel (macOS and Linux only)" ;;
  esac
}

set_layout() {
  if [ "$OS" = macos ]; then
    [ "$(id -u)" != 0 ] || must "on macOS run this as the user the Node should run as, not with sudo: the service is that user's launchd agent"
    : "${HOME:?HOME is not set}"
    LABEL="${LABEL:-dev.xenon.node}"
    PREFIX="${PREFIX:-$HOME/.xenon}"
    BIN_DIR="$PREFIX/bin"
    BIN="$BIN_DIR/xenon-node"
    WRAPPER="$BIN_DIR/xenon-node-service"
    CONFIG_DIR="$PREFIX"
    CONFIG="$PREFIX/node.env"
    # Where a new install keeps the Node's credential and the files beside it. The default
    # prefix is where the Node keeps them when XENON_NODE_STATE is unset, so a Node first run by
    # hand keeps its identity; with --prefix they stay under it, apart from any other install.
    # An existing install keeps the path in its config.
    STATE_DIR="$PREFIX"
    LOG_DIR="$PREFIX/logs"
    CAPTURE_DEST="$PREFIX/XenonCapture.app"
    AGENT_DEST="$PREFIX/android-agent"
    SERVICE_FILE="$HOME/Library/LaunchAgents/$LABEL.plist"
  else
    [ "$(id -u)" = 0 ] || must "on Linux run this as root (sudo): it installs a system service"
    LABEL="${LABEL:-xenon-node}"
    PREFIX="${PREFIX:-/usr/local}"
    BIN_DIR="$PREFIX/bin"
    BIN="$BIN_DIR/xenon-node"
    # Read by the service user: created with umask 022, files 0644.
    AGENT_DEST="$PREFIX/share/xenon/android-agent"
    CONFIG_DIR="/etc/xenon"
    CONFIG="$CONFIG_DIR/$LABEL.env"
    STATE_DIR="/var/lib/$LABEL"
    SERVICE_FILE="/etc/systemd/system/$LABEL.service"
  fi
}

# ── getting the binaries ─────────────────────────────────────

WORK=""
cleanup() { if [ -n "$WORK" ]; then rm -rf "$WORK"; fi; }

download() {
  local asset="$1" dest="$2" url
  if [ -n "$VERSION" ]; then
    url="$RELEASE_BASE/download/$VERSION/$asset"
  else
    url="$RELEASE_BASE/latest/download/$asset"
  fi
  if have curl && curl -fsSL --retry 3 -o "$dest" "$url" 2>/dev/null; then
    return 0
  fi
  # A private repository's releases need the operator's GitHub sign-in; gh keeps that token
  # itself, so it never passes through this script. Under sudo, use the invoking user's gh.
  [ "$RELEASE_BASE" = "$DEFAULT_RELEASE_BASE" ] && have gh || return 1
  local tag_args=() as_user=()
  if [ -n "$VERSION" ]; then tag_args=("$VERSION"); fi
  if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] && have sudo; then
    as_user=(sudo -u "$SUDO_USER" -H)
  fi
  ${as_user[@]+"${as_user[@]}"} gh auth status >/dev/null 2>&1 || return 1
  local drop
  drop="$(mktemp -d "${TMPDIR:-/tmp}/xenon-node-gh.XXXXXX")"
  if [ ${#as_user[@]} -gt 0 ]; then chown "$SUDO_USER" "$drop"; fi
  if ${as_user[@]+"${as_user[@]}"} gh release download ${tag_args[@]+"${tag_args[@]}"} --repo "$REPO" \
    --pattern "$asset" --dir "$drop" --clobber >/dev/null 2>&1 && [ -f "$drop/$asset" ]; then
    mv -f "$drop/$asset" "$dest"
    rm -rf "$drop"
    return 0
  fi
  rm -rf "$drop"
  return 1
}

# Sets PAYLOAD to a directory holding xenon-node (and, on macOS, XenonCapture.app).
PAYLOAD=""
fetch_payload() {
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/xenon-node-install.XXXXXX")"
  trap cleanup EXIT
  if [ -n "$BINARY" ]; then
    [ -f "$BINARY" ] || die "no binary at $BINARY"
    PAYLOAD="$WORK/payload"
    mkdir -p "$PAYLOAD"
    cp "$BINARY" "$PAYLOAD/xenon-node"
    if [ -n "$CAPTURE_APP" ]; then
      [ -d "$CAPTURE_APP" ] || die "no app at $CAPTURE_APP"
      cp -R "$CAPTURE_APP" "$PAYLOAD/XenonCapture.app"
    fi
    if [ -n "$ANDROID_AGENT" ]; then copy_agent "$ANDROID_AGENT" "$PAYLOAD/android-agent"; fi
    return
  fi
  local asset="xenon-node-$PLATFORM.tar.gz" archive
  if [ -n "$ARCHIVE" ]; then
    [ -f "$ARCHIVE" ] || die "no archive at $ARCHIVE"
    archive="$ARCHIVE"
  else
    archive="$WORK/$asset"
    have curl || have gh || die "need curl (or gh) to download the release; or pass --archive or --binary"
    log "downloading $asset (${VERSION:-latest})"
    download "$asset" "$archive" ||
      die "could not download $asset from $RELEASE_BASE. For a private repository sign in with 'gh auth login' first, or pass --archive or --binary"
    if download SHA256SUMS "$WORK/SHA256SUMS"; then
      local want got
      want="$(awk -v a="$asset" '$2 == a || $2 == "*"a {print $1}' "$WORK/SHA256SUMS")"
      got="$(sha256_of "$archive")"
      [ -n "$want" ] || die "SHA256SUMS has no entry for $asset"
      [ "$want" = "$got" ] || die "checksum mismatch for $asset"
    else
      die "could not download SHA256SUMS to check $asset"
    fi
  fi
  mkdir -p "$WORK/x"
  tar -xzf "$archive" -C "$WORK/x"
  PAYLOAD="$WORK/x/xenon-node-$PLATFORM"
  [ -f "$PAYLOAD/xenon-node" ] || die "$archive does not contain xenon-node-$PLATFORM/xenon-node"
  if [ -n "$CAPTURE_APP" ]; then
    rm -rf "$PAYLOAD/XenonCapture.app"
    cp -R "$CAPTURE_APP" "$PAYLOAD/XenonCapture.app"
  fi
  if [ -n "$ANDROID_AGENT" ]; then
    rm -rf "$PAYLOAD/android-agent"
    copy_agent "$ANDROID_AGENT" "$PAYLOAD/android-agent"
  elif [ -d "$PAYLOAD/android-agent" ]; then
    has_agent_apks "$PAYLOAD/android-agent" || die "$archive has an incomplete android-agent directory"
  fi
}

AGENT_APKS="agent-debug.apk agent-debug-androidTest.apk"

has_agent_apks() {
  local apk
  for apk in $AGENT_APKS; do [ -f "$1/$apk" ] || return 1; done
}

# Both APKs from DIR (or Gradle's output layout under it, as the Node itself searches).
find_agent_apk() {
  local f
  for f in "$1/$2" "$1/debug/$2" "$1/androidTest/debug/$2"; do
    if [ -f "$f" ]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

check_agent_dir() {
  local apk
  [ -d "$1" ] || die "no directory at $1 (--android-agent)"
  for apk in $AGENT_APKS; do
    find_agent_apk "$1" "$apk" >/dev/null || die "no $apk under $1 (--android-agent)"
  done
}

copy_agent() {
  local apk
  check_agent_dir "$1"
  mkdir -p "$2"
  for apk in $AGENT_APKS; do cp "$(find_agent_apk "$1" "$apk")" "$2/$apk"; done
}

# ── dependencies ─────────────────────────────────────────────

install_deps() {
  [ "$NO_DEPS" = 0 ] || return 0
  if [ "$OS" = macos ]; then
    local missing=()
    have adb || missing+=(adb)
    have idevice_id || missing+=(idevice_id)
    # iOS cleanup after each lease (ADR-0013); without it every iPhone is quarantined.
    have ideviceinstaller || missing+=(ideviceinstaller)
    [ ${#missing[@]} -gt 0 ] || return 0
    if ! have brew; then
      warn "missing ${missing[*]}; install Homebrew, then: brew install libimobiledevice ideviceinstaller && brew install --cask android-platform-tools"
      return 0
    fi
    have idevice_id || { log "installing libimobiledevice"; brew install libimobiledevice >&2 || warn "brew install libimobiledevice failed"; }
    have ideviceinstaller || { log "installing ideviceinstaller"; brew install ideviceinstaller >&2 || warn "brew install ideviceinstaller failed"; }
    have adb || { log "installing android-platform-tools"; brew install --cask android-platform-tools >&2 || warn "brew install android-platform-tools failed"; }
  else
    have adb && return 0
    log "installing adb"
    if have apt-get; then
      if ! DEBIAN_FRONTEND=noninteractive apt-get update -qq >&2; then
        warn "apt-get update failed"
      elif ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq adb >/dev/null &&
        ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq android-tools-adb >/dev/null; then
        warn "could not install adb with apt-get"
      fi
    elif have dnf; then
      dnf install -y -q android-tools >&2 || warn "could not install adb with dnf"
    elif have pacman; then
      pacman -S --noconfirm --needed android-tools >&2 || warn "could not install adb with pacman"
    else
      warn "no known package manager; install adb yourself"
    fi
  fi
}

# ── configuration ────────────────────────────────────────────

TOKEN=""
TOKEN_PROMPTED=0
read_token() {
  local file="$1"
  if [ "$file" = "-" ]; then
    IFS= read -r TOKEN || [ -n "$TOKEN" ] || die "no token on stdin"
  else
    [ -r "$file" ] || die "cannot read $file"
    IFS= read -r TOKEN <"$file" || [ -n "$TOKEN" ] || die "$file is empty"
  fi
  TOKEN="${TOKEN%$'\r'}"
  [ -n "$TOKEN" ] || die "the enrollment token is empty"
}

prompt_token() {
  has_tty || die "no enrollment token: pass --enrollment-token-file FILE (or - for stdin)"
  printf 'Enrollment token (xne_... from your organisation, or the Hub'"'"'s XENON_NODE_TOKEN; input hidden): ' >/dev/tty
  IFS= read -rs TOKEN </dev/tty || true
  printf '\n' >/dev/tty
  [ -n "$TOKEN" ] || die "the enrollment token is empty"
}

# Picks the Node name: flag, existing config, the only existing credential file, host name.
# A Node's credential (crates/xenon-node/src/state.rs), as opposed to the other JSON files a Node
# that ran keeps under the same name (node-<name>.cleanup.json, .net.json, ...).
is_node_credential() {
  [ -f "$1" ] && grep -q '"credential"' "$1"
}

choose_name() {
  if [ -n "$NAME" ]; then return; fi
  NAME="$(config_get XENON_NODE_NAME "$CONFIG" || true)"
  if [ -n "$NAME" ]; then return; fi
  local found=() f
  for f in "$STATE_DIR"/node-*.json; do
    if is_node_credential "$f"; then found+=("$f"); fi
  done
  if [ ${#found[@]} -eq 1 ]; then
    NAME="$(basename "${found[0]}" .json)"
    NAME="${NAME#node-}"
    log "keeping the identity of the existing Node credential ${found[0]}"
    return
  fi
  if [ "$OS" = macos ]; then NAME="$(scutil --get LocalHostName 2>/dev/null || true)"; fi
  [ -n "$NAME" ] || NAME="$(hostname -s 2>/dev/null || uname -n)"
  NAME="${NAME%%.*}"
}

# The macOS release archive carries XenonCapture.app; a bare --binary only with --capture-app.
payload_has_capture() {
  if [ -n "$PAYLOAD" ]; then
    [ -d "$PAYLOAD/XenonCapture.app" ]
  else
    [ -n "$CAPTURE_APP" ] || [ -z "$BINARY" ]
  fi
}

# Release archives carry android-agent/ (ADR-0021); a bare --binary only with --android-agent.
# A dry run of an archive lists it without unpacking; a download can only be assumed to.
payload_has_agent() {
  if [ -n "$ANDROID_AGENT" ]; then return 0; fi
  if [ -n "$PAYLOAD" ]; then
    has_agent_apks "$PAYLOAD/android-agent"
  elif [ -n "$ARCHIVE" ]; then
    # Not `grep -q`: under pipefail, tar killed by SIGPIPE after an early match reads as a miss.
    tar -tzf "$ARCHIVE" 2>/dev/null | grep "^xenon-node-$PLATFORM/android-agent/agent-debug.apk\$" >/dev/null
  else
    [ -z "$BINARY" ]
  fi
}

# Works out every setting and checks it before anything on the host changes.
STATE_PATH=""
CAPTURE_SETTING=""
XCTESTRUN_SETTING=""
CODESIGN_SETTING=""
AGENT_SETTING=""
resolve_config() {
  local old_token="" existing_state

  if [ -z "$HUB_URL" ]; then HUB_URL="$(config_get XENON_HUB_URL "$CONFIG" || true)"; fi
  if [ -z "$HUB_URL" ] && [ "$UPGRADE" = 0 ] && [ "$DRY_RUN" = 0 ] && has_tty; then
    printf 'Hub URL (e.g. http://hub.lab:4723): ' >/dev/tty
    IFS= read -r HUB_URL </dev/tty || true
  fi
  [ -n "$HUB_URL" ] || die "--hub-url is required"
  case "$HUB_URL" in
    http://* | ws://*) ;;
    # Mutual TLS: the Node makes its own client certificate on first start (docs/adr/0016).
    https://* | wss://*) ;;
    *) die "--hub-url must start with http://, https://, ws:// or wss://" ;;
  esac
  check_value XENON_HUB_URL "$HUB_URL"

  choose_name
  case "$NAME" in
    "" | *[!A-Za-z0-9._-]*) die "Node name '$NAME' may only use letters, digits, '.', '_' and '-'; pass --name" ;;
  esac

  existing_state="$(config_get XENON_NODE_STATE "$CONFIG" || true)"
  STATE_PATH="${existing_state:-$STATE_DIR/node-$NAME.json}"

  old_token="$(config_get XENON_ENROLLMENT_TOKEN "$CONFIG" || true)"
  if [ -n "$TOKEN_FILE" ]; then
    read_token "$TOKEN_FILE"
  elif [ -n "$old_token" ]; then
    TOKEN="$old_token"
  elif [ -f "$STATE_PATH" ]; then
    log "the Node already has a credential ($STATE_PATH); no enrollment token needed"
  elif [ "$UPGRADE" = 1 ]; then
    : # an upgrade never prompts; the Node keeps whatever it had
  elif [ "$DRY_RUN" = 1 ]; then
    TOKEN_PROMPTED=1
    has_tty || warn "no enrollment token and no terminal to ask on (a real run stops here)"
  else
    prompt_token
  fi
  [ -z "$TOKEN" ] || check_value XENON_ENROLLMENT_TOKEN "$TOKEN"

  if [ "$OS" = macos ]; then
    if [ -d "$CAPTURE_DEST" ] || payload_has_capture; then CAPTURE_SETTING="$CAPTURE_DEST"; fi
    XCTESTRUN_SETTING="${INPUT_XCTESTRUN:-$(config_get XENON_IOS_INPUT_XCTESTRUN "$CONFIG" || true)}"
    if [ -n "$XCTESTRUN_SETTING" ] && [ ! -f "$XCTESTRUN_SETTING" ]; then warn "no xctestrun at $XCTESTRUN_SETTING"; fi
    CODESIGN_SETTING="${CODESIGN:-$(config_get XENON_CODESIGN_IDENTITY "$CONFIG" || true)}"
    if [ "$CODESIGN_SETTING" = "-" ]; then CODESIGN_SETTING=""; fi
    [ -z "$CODESIGN_SETTING" ] || check_value XENON_CODESIGN_IDENTITY "$CODESIGN_SETTING"
  else
    SVC_USER="${RUN_USER:-$(config_get XENON_SERVICE_USER "$CONFIG" || true)}"
    SVC_USER="${SVC_USER:-xenon}"
    if [ -n "$RUN_USER" ] && ! id "$RUN_USER" >/dev/null 2>&1; then die "no user $RUN_USER"; fi
  fi

  # The installed APKs, unless the operator points XENON_ANDROID_AGENT elsewhere (--env now, or
  # an earlier value other than ours, which is kept like any other setting).
  local old_agent
  old_agent="$(config_get XENON_ANDROID_AGENT "$CONFIG" || true)"
  if extra_sets XENON_ANDROID_AGENT; then
    AGENT_SETTING=""
  elif [ -n "$old_agent" ] && [ "$old_agent" != "$AGENT_DEST" ]; then
    AGENT_SETTING=""
    log "keeping XENON_ANDROID_AGENT='$old_agent' set earlier; the agent APKs are still installed to $AGENT_DEST (--env XENON_ANDROID_AGENT=$AGENT_DEST switches to them)"
  elif [ -d "$AGENT_DEST" ] || payload_has_agent; then
    AGENT_SETTING="$AGENT_DEST"
  fi

  local kv key
  for kv in ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
    key="${kv%%=*}"
    case "$key" in
      XENON_ENROLLMENT_TOKEN) die "pass the token with --enrollment-token-file, not --env" ;;
      XENON_[A-Z0-9_]* | RUST_LOG | ANDROID_HOME | ANDROID_SDK_ROOT | JAVA_HOME) ;;
      *) die "--env takes XENON_*, RUST_LOG, ANDROID_HOME, ANDROID_SDK_ROOT or JAVA_HOME, not $kv" ;;
    esac
    [ "$kv" != "$key" ] || die "--env needs KEY=VALUE, got $kv"
    check_value "$key" "${kv#*=}"
  done

  # Appium's uiautomator2 driver needs the SDK and JDK locations, which launchd does not pass on.
  # Snapshot them from this shell like PATH (not secrets, so the wrapper holds them); a value given
  # with --env is loaded from node.env after the wrapper's and wins.
  SVC_SDK_ENV=()
  local sdk_var sdk_val
  for sdk_var in ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME; do
    sdk_val="${!sdk_var:-}"
    [ -n "$sdk_val" ] || continue
    case "$sdk_val" in
      *"'"* | *\\* | *$'\n'* | *$'\r'*)
        warn "$sdk_var in this shell has a quote, backslash or line break; not passing it to the service (use --env $sdk_var=... with a plain path)"
        continue
        ;;
    esac
    SVC_SDK_ENV+=("$sdk_var=$sdk_val")
  done
  # An earlier install's node.env is kept, so a setting made then still counts.
  if [ "$OS" = macos ]; then
    local have_sdk=0 k
    for kv in ${SVC_SDK_ENV[@]+"${SVC_SDK_ENV[@]}"} ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
      case "${kv%%=*}" in ANDROID_HOME | ANDROID_SDK_ROOT) have_sdk=1 ;; esac
    done
    for k in ANDROID_HOME ANDROID_SDK_ROOT; do
      if [ "$have_sdk" = 0 ] && config_get "$k" "$CONFIG" >/dev/null 2>&1; then have_sdk=1; fi
    done
    if [ "$have_sdk" = 0 ]; then
      warn "neither ANDROID_HOME nor ANDROID_SDK_ROOT is set here or with --env: Android sessions will fail ('Neither ANDROID_HOME nor ANDROID_SDK_ROOT environment variable was exported'). Re-run from a shell that has them, or pass --env ANDROID_HOME=/path/to/sdk (and --env JAVA_HOME=...)."
    fi
  fi
}

# Prints the config file. With "redact" the token is replaced, for --dry-run.
render_config() {
  local redact="${1:-}" kv line lkey
  printf '# Xenon Node settings, written by install-node.sh (docs/node-install.md).\n'
  printf '# Mode 0600: it holds the enrollment token. Re-run the installer to change it.\n'
  printf "XENON_HUB_URL='%s'\n" "$HUB_URL"
  printf "XENON_NODE_NAME='%s'\n" "$NAME"
  printf "XENON_NODE_STATE='%s'\n" "$STATE_PATH"
  # printf is a builtin: the token never appears in a process's arguments.
  if [ -n "$TOKEN" ] && [ -n "$redact" ]; then
    printf "XENON_ENROLLMENT_TOKEN=<redacted>\n"
  elif [ -n "$TOKEN" ]; then
    printf "XENON_ENROLLMENT_TOKEN='%s'\n" "$TOKEN"
  elif [ "$TOKEN_PROMPTED" = 1 ]; then
    printf "XENON_ENROLLMENT_TOKEN=<asked for at install>\n"
  fi
  if [ -n "$CAPTURE_SETTING" ]; then printf "XENON_IOS_CAPTURE_APP='%s'\n" "$CAPTURE_SETTING"; fi
  if [ -n "$XCTESTRUN_SETTING" ]; then printf "XENON_IOS_INPUT_XCTESTRUN='%s'\n" "$XCTESTRUN_SETTING"; fi
  if [ -n "$AGENT_SETTING" ]; then printf "XENON_ANDROID_AGENT='%s'\n" "$AGENT_SETTING"; fi
  # The installer's own bookkeeping for upgrades; the Node ignores it.
  if [ -n "$SVC_USER" ]; then printf "XENON_SERVICE_USER='%s'\n" "$SVC_USER"; fi
  if [ -n "$CODESIGN_SETTING" ]; then printf "XENON_CODESIGN_IDENTITY='%s'\n" "$CODESIGN_SETTING"; fi
  # Keep settings added earlier with --env (or by hand) unless this run sets them again.
  # XENON_ANDROID_AGENT: ours is written above (or dropped with the APKs); someone else's is kept.
  local drop_agent=0
  if [ -n "$AGENT_SETTING" ] || [ "$(config_get XENON_ANDROID_AGENT "$CONFIG" || true)" = "$AGENT_DEST" ]; then
    drop_agent=1
  fi
  if [ -f "$CONFIG" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        "" | "#"*) continue ;;
      esac
      lkey="${line%%=*}"
      case "$lkey" in
        XENON_HUB_URL | XENON_NODE_NAME | XENON_NODE_STATE | XENON_ENROLLMENT_TOKEN | XENON_IOS_CAPTURE_APP | XENON_IOS_INPUT_XCTESTRUN | XENON_SERVICE_USER | XENON_CODESIGN_IDENTITY) continue ;;
      esac
      if extra_sets "$lkey"; then continue; fi
      if [ "$lkey" = XENON_ANDROID_AGENT ] && [ "$drop_agent" = 1 ]; then continue; fi
      printf '%s\n' "$line"
    done <"$CONFIG"
  fi
  for kv in ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
    printf "%s='%s'\n" "${kv%%=*}" "${kv#*=}"
  done
}

write_config() {
  mkdir -p "$CONFIG_DIR"
  chmod 700 "$CONFIG_DIR"
  local tmp="$CONFIG.tmp.$$"
  : >"$tmp"
  chmod 600 "$tmp"
  render_config >>"$tmp"
  mv -f "$tmp" "$CONFIG"
  TOKEN=""
  log "config written to $CONFIG (mode 0600)"
}

extra_sets() {
  local kv
  for kv in ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
    [ "${kv%%=*}" != "$1" ] || return 0
  done
  return 1
}

# Replace a file without leaving a half-written binary for a running service to exec.
place() {
  local src="$1" dest="$2" mode="$3"
  cp "$src" "$dest.new.$$"
  chmod "$mode" "$dest.new.$$"
  mv -f "$dest.new.$$" "$dest"
}

# The Android agent's two APKs, swapped in whole beside the old ones (ADR-0049 shaping runs in
# it). World-readable: on Linux the service user reads them, and they hold nothing secret.
install_agent() {
  if [ ! -d "$PAYLOAD/android-agent" ]; then
    if [ -d "$AGENT_DEST" ]; then log "no agent APKs in this install; keeping the ones in $AGENT_DEST from an earlier one (--android-agent DIR replaces them)"; fi
    return 0
  fi
  local apk
  (umask 022 && mkdir -p "$(dirname "$AGENT_DEST")")
  rm -rf "$AGENT_DEST.new"
  (umask 022 && mkdir "$AGENT_DEST.new")
  for apk in $AGENT_APKS; do
    cp "$PAYLOAD/android-agent/$apk" "$AGENT_DEST.new/$apk"
    chmod 644 "$AGENT_DEST.new/$apk"
  done
  rm -rf "$AGENT_DEST"
  mv "$AGENT_DEST.new" "$AGENT_DEST"
}

# ── macOS ────────────────────────────────────────────────────

GUI_DOMAIN=""
macos_domain() { GUI_DOMAIN="gui/$(id -u)"; }

macos_stop() {
  if launchctl print "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
    # bootout returns before the job is gone; bootstrap right after it can fail.
    sleep 1
  fi
}

macos_install_files() {
  mkdir -p "$BIN_DIR" "$LOG_DIR" "$(dirname "$SERVICE_FILE")"
  chmod 700 "$PREFIX"
  place "$PAYLOAD/xenon-node" "$BIN" 755
  xattr -d com.apple.quarantine "$BIN" >/dev/null 2>&1 || true
  if [ -d "$PAYLOAD/XenonCapture.app" ]; then
    rm -rf "$CAPTURE_DEST.new"
    cp -R "$PAYLOAD/XenonCapture.app" "$CAPTURE_DEST.new"
    xattr -dr com.apple.quarantine "$CAPTURE_DEST.new" >/dev/null 2>&1 || true
    sign_capture "$CAPTURE_DEST.new"
    rm -rf "$CAPTURE_DEST"
    mv "$CAPTURE_DEST.new" "$CAPTURE_DEST"
  fi
  install_agent
}

# The release archive's helper is signed ad hoc, and macOS ties camera permission to the
# signature: a new ad-hoc build is a new app and prompts again. Signed with a certificate, the
# permission follows the bundle id and the certificate instead, across upgrades (XEN-046).
# A failure leaves the ad-hoc signature in place: the helper still works, it just prompts.
sign_capture() {
  local app="$1" identity="$CODESIGN_SETTING" bundle_id
  [ -n "$identity" ] || return 0
  if [ "$identity" = auto ]; then
    # The SHA-1, not the name: the name holds the Apple ID's email address.
    identity="$(security find-identity -v -p codesigning 2>/dev/null | awk '/"Apple Development: / { print $2; exit }')"
    if [ -z "$identity" ]; then
      warn "no Apple Development certificate in the keychain (sign in to Xcode with an Apple ID and build once); the capture helper stays ad-hoc signed and will ask for camera permission after upgrades"
      return 0
    fi
  fi
  bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist" 2>/dev/null || true)"
  if codesign --force --sign "$identity" --identifier "${bundle_id:-dev.xenon.ios-capture}" "$app" >/dev/null 2>&1; then
    log "capture helper signed with your certificate: camera permission now survives upgrades"
  else
    warn "could not sign the capture helper (keychain locked? over SSH, run 'security unlock-keychain' first); it stays ad-hoc signed and will ask for camera permission after upgrades"
  fi
}

render_wrapper() {
  # launchd starts agents with PATH=/usr/bin:/bin:/usr/sbin:/sbin; adb, idevice_id and appium live
  # in Homebrew or npm prefixes, so the wrapper carries the installer's PATH.
  local svc_path="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:${PATH}" kv
  # shellcheck disable=SC2016 # single-quoted lines are the wrapper's own shell code
  {
    printf '#!/bin/sh\n'
    printf '# Starts the Xenon Node for launchd; written by install-node.sh.\n'
    printf '# The settings live in node.env (mode 0600), not in the launchd plist.\n'
    printf 'set -eu\n'
    printf 'log=%s\n' "$(shq "$LOG_DIR/node.log")"
    printf '# Keep one previous log; rotate at about 50 MB.\n'
    printf 'if [ -f "$log" ] && [ "$(wc -c <"$log")" -gt 52428800 ]; then mv -f "$log" "$log.1"; fi\n'
    printf 'exec >>"$log" 2>&1\n'
    printf 'PATH=%s\n' "$(shq "$svc_path")"
    printf 'export PATH\n'
    for kv in ${SVC_SDK_ENV[@]+"${SVC_SDK_ENV[@]}"}; do
      printf '%s=%s\nexport %s\n' "${kv%%=*}" "$(shq "${kv#*=}")" "${kv%%=*}"
    done
    printf '# The log is a file, not a terminal: no colour codes.\n'
    printf 'NO_COLOR=1\n'
    printf 'export NO_COLOR\n'
    printf 'set -a\n'
    printf '. %s\n' "$(shq "$CONFIG")"
    printf 'set +a\n'
    printf 'exec %s\n' "$(shq "$BIN")"
  }
}

render_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$(xml "$LABEL")</string>
  <key>ProgramArguments</key>
  <array><string>$(xml "$WRAPPER")</string></array>
  <key>RunAtLoad</key><true/>
  <!-- Restart after a crash or a non-zero exit; a clean stop (SIGTERM, exit 0) stays stopped. -->
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <!-- Only in a logged-in session: the iOS capture helper needs one for camera permission. -->
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>WorkingDirectory</key><string>$(xml "$PREFIX")</string>
</dict>
</plist>
PLIST
}

macos_write_service() {
  local tmp="$WRAPPER.new.$$"
  render_wrapper >"$tmp"
  chmod 700 "$tmp"
  mv -f "$tmp" "$WRAPPER"

  tmp="$SERVICE_FILE.new.$$"
  render_plist >"$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$SERVICE_FILE"
  plutil -lint "$SERVICE_FILE" >/dev/null || die "launchd rejected $SERVICE_FILE"
}

macos_start() {
  if [ "$NO_START" = 1 ]; then
    log "not started (--no-start); it starts at the next login, or: launchctl bootstrap $GUI_DOMAIN $SERVICE_FILE"
    return
  fi
  if ! launchctl print "$GUI_DOMAIN" >/dev/null 2>&1; then
    warn "no logged-in desktop session for $(id -un); the Node starts when this user logs in (enable automatic login so it starts after a reboot)"
    return
  fi
  launchctl bootstrap "$GUI_DOMAIN" "$SERVICE_FILE" 2>/dev/null ||
    { sleep 2 && launchctl bootstrap "$GUI_DOMAIN" "$SERVICE_FILE"; } ||
    die "launchctl bootstrap $GUI_DOMAIN $SERVICE_FILE failed"
  launchctl enable "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  log "started $LABEL; logs in $LOG_DIR/node.log"
}

macos_install() {
  macos_domain
  resolve_config
  install_deps
  macos_stop
  macos_install_files
  write_config
  macos_write_service
  macos_start
  check_appium
  if [ -z "$(config_get XENON_IOS_INPUT_XCTESTRUN "$CONFIG" || true)" ]; then
    log "iOS input: build native/ios-input-runner and re-run with --ios-input-xctestrun <file>; until then iOS streams are view-only"
  fi
  if ! is_auto_login; then
    log "note: after a reboot the Node starts only once $(id -un) logs in; turn on automatic login for this user so it survives a reboot unattended"
  fi
}

# WebDriver sessions (/wd/hub) need Appium and its driver for each platform. A macOS service runs
# as the installing user, so the drivers listed here are the ones it will find (Appium keeps them
# in that user's ~/.appium); a machine that already had Appium proved nothing about its drivers.
check_appium() {
  local installed=""
  if ! have appium; then
    warn "appium is not on PATH; WebDriver sessions (/wd/hub) need it: npm i -g appium, then appium driver install uiautomator2 (Android) and appium driver install xcuitest (iOS)"
    return 0
  fi
  if ! installed="$(NO_COLOR=1 appium driver list --installed 2>&1)"; then
    warn "appium could not list its drivers, so WebDriver sessions (/wd/hub) will fail too: $(printf '%s' "$installed" | grep -v '^[[:space:]]*$' | tail -n 1)"
    return 0
  fi
  case "$installed" in
    *uiautomator2*) ;;
    *) warn "Appium's UiAutomator2 driver is not installed; WebDriver sessions on Android phones need it: appium driver install uiautomator2" ;;
  esac
  case "$installed" in
    *xcuitest*) check_xcuitest_version "$installed" ;;
    *) warn "Appium's XCUITest driver is not installed; WebDriver sessions on iPhones need it: appium driver install xcuitest" ;;
  esac
}

# XCUITest drivers 10.9.0 to 10.13.0 fail every browserName: Safari session on a real iPhone with
# "WebDriverAgent is not initialized": 10.9.0 made the wda getter throw until its client exists,
# and they read WebDriverAgent's port through it for Safari's first page before making the
# client; 10.13.1 catches it. Earlier drivers (9.x on Appium 2 too) are fine. Only a warning:
# other sessions work, and the fix is the driver's. All of 10.x needs Appium 3, so 10.43.1 (the
# last 10.x) installs wherever the broken ones did; 13.x needs Appium 4.
XCUITEST_BROKEN_FROM=10.9.0
XCUITEST_FIXED_IN=10.13.1
check_xcuitest_version() {
  local version esc
  esc="$(printf '\033')"
  # A line reads "- xcuitest@10.9.0 [installed (npm)]", colored unless NO_COLOR is honoured.
  version="$(printf '%s\n' "$1" | sed "s/${esc}\[[0-9;]*m//g" |
    sed -n 's/.*xcuitest@\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)"
  [ -n "$version" ] || return 0
  if ! version_lt "$version" "$XCUITEST_BROKEN_FROM" && version_lt "$version" "$XCUITEST_FIXED_IN"; then
    warn "Appium's XCUITest driver is $version; from $XCUITEST_BROKEN_FROM until $XCUITEST_FIXED_IN Safari sessions (browserName: Safari) on iPhones fail with \"WebDriverAgent is not initialized\": appium driver uninstall xcuitest, then appium driver install xcuitest@10.43.1"
  fi
}

# version_lt A B: true when dotted version A is below B (numeric, three parts; a pre-release
# suffix is ignored).
version_lt() {
  local a1 a2 a3 b1 b2 b3
  IFS=. read -r a1 a2 a3 <<<"${1%%-*}"
  IFS=. read -r b1 b2 b3 <<<"${2%%-*}"
  a1=${a1:-0} a2=${a2:-0} a3=${a3:-0} b1=${b1:-0} b2=${b2:-0} b3=${b3:-0}
  [ "$((10#$a1))" -lt "$((10#$b1))" ] && return 0
  [ "$((10#$a1))" -gt "$((10#$b1))" ] && return 1
  [ "$((10#$a2))" -lt "$((10#$b2))" ] && return 0
  [ "$((10#$a2))" -gt "$((10#$b2))" ] && return 1
  [ "$((10#$a3))" -lt "$((10#$b3))" ]
}

is_auto_login() {
  [ "$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || true)" = "$(id -un)" ]
}

macos_uninstall() {
  macos_domain
  local state=""
  state="$(config_get XENON_NODE_STATE "$CONFIG" || true)"
  macos_stop
  rm -f "$SERVICE_FILE" "$WRAPPER" "$BIN" "$CONFIG"
  rm -rf "$CAPTURE_DEST" "$AGENT_DEST"
  rmdir "$BIN_DIR" 2>/dev/null || true
  purge_or_keep "$state"
  if [ "$PURGE" = 1 ]; then rm -rf "$LOG_DIR"; fi
  log "removed $LABEL"
}

# ── Linux ────────────────────────────────────────────────────

SVC_USER=""
SVC_GROUP=""

has_systemd() { [ -d /run/systemd/system ] && have systemctl; }

linux_ensure_user() {
  if ! id "$SVC_USER" >/dev/null 2>&1; then
    local nologin=/usr/sbin/nologin
    [ -x "$nologin" ] || nologin=/sbin/nologin
    [ -x "$nologin" ] || nologin=/bin/false
    if have useradd; then
      useradd --system --user-group --home-dir "$STATE_DIR" --no-create-home --shell "$nologin" "$SVC_USER"
    elif have adduser; then
      adduser -S -D -H -h "$STATE_DIR" -s "$nologin" "$SVC_USER" # BusyBox
    else
      die "cannot create the $SVC_USER user (no useradd)"
    fi
    log "created system user $SVC_USER"
  fi
  SVC_GROUP="$(id -gn "$SVC_USER")"
  # USB access for adb: our udev rule hands Android debug interfaces to this group.
  if getent group plugdev >/dev/null 2>&1; then
    have usermod && usermod -a -G plugdev "$SVC_USER" 2>/dev/null || true
  fi
}

linux_install_files() {
  # The service user must be able to reach the binary: not under the script's umask 077.
  (umask 022 && mkdir -p "$BIN_DIR")
  mkdir -p "$STATE_DIR"
  place "$PAYLOAD/xenon-node" "$BIN" 755
  install_agent
  chown "$SVC_USER:$SVC_GROUP" "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  if [ -f "$STATE_PATH" ]; then
    chown "$SVC_USER:$SVC_GROUP" "$STATE_PATH"
    chmod 600 "$STATE_PATH"
  fi
}

UDEV_RULES=/etc/udev/rules.d/51-xenon-adb.rules

render_udev() {
  cat <<RULES
# Written by install-node.sh: lets the Xenon Node's user reach Android debug (adb) interfaces.
# Matches the adb interface class (ff/42/01) on any vendor.
SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ENV{ID_USB_INTERFACES}=="*:ff4201:*", MODE="0660", GROUP="$SVC_GROUP"
RULES
}

linux_write_udev() {
  local rules="$UDEV_RULES"
  (umask 022 && mkdir -p /etc/udev/rules.d)
  render_udev >"$rules.new.$$"
  chmod 644 "$rules.new.$$"
  mv -f "$rules.new.$$" "$rules"
  if have udevadm && [ -d /run/udev ]; then
    udevadm control --reload-rules >/dev/null 2>&1 || true
    udevadm trigger --subsystem-match=usb >/dev/null 2>&1 || true
  fi
}

render_unit() {
  local extra_groups=""
  if getent group plugdev >/dev/null 2>&1; then extra_groups="SupplementaryGroups=plugdev"; fi
  cat <<UNIT
# Xenon Node agent; written by install-node.sh (docs/node-install.md).
[Unit]
Description=Xenon Node agent
Documentation=https://github.com/${REPO}/blob/main/docs/node-install.md
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_GROUP
$extra_groups
# Read by systemd itself, as root: the file stays root-only (mode 0600).
EnvironmentFile=$CONFIG
Environment=HOME=$STATE_DIR
WorkingDirectory=$STATE_DIR
ExecStart=$BIN
Restart=on-failure
RestartSec=5
# The Node stops scrcpy, Appium and adb port forwards on SIGTERM.
KillSignal=SIGTERM
TimeoutStopSec=20
NoNewPrivileges=yes
ProtectSystem=full
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$STATE_DIR

[Install]
WantedBy=multi-user.target
UNIT
}

linux_write_service() {
  render_unit >"$SERVICE_FILE.new.$$"
  chmod 644 "$SERVICE_FILE.new.$$"
  mv -f "$SERVICE_FILE.new.$$" "$SERVICE_FILE"
}

linux_start() {
  if ! has_systemd; then
    warn "systemd is not running here; wrote $SERVICE_FILE but did not enable or start it"
    return
  fi
  systemctl daemon-reload
  if [ "$NO_START" = 1 ]; then
    systemctl enable "$LABEL.service" >/dev/null 2>&1
    log "enabled $LABEL at boot; not started (--no-start)"
    return
  fi
  systemctl enable "$LABEL.service" >/dev/null 2>&1
  systemctl restart "$LABEL.service"
  log "started $LABEL; logs: journalctl -u $LABEL -f"
}

linux_install() {
  resolve_config
  if has_systemd && systemctl is-active --quiet "$LABEL.service" 2>/dev/null; then
    systemctl stop "$LABEL.service" || true
  fi
  install_deps
  linux_ensure_user
  linux_install_files
  write_config
  chown root:root "$CONFIG"
  chmod 600 "$CONFIG"
  linux_write_udev
  linux_write_service
  linux_start
  have appium || warn "appium is not on PATH; WebDriver sessions (/wd/hub) need it and its UiAutomator2 driver: npm i -g appium && appium driver install uiautomator2"
}

linux_uninstall() {
  local state="" user=""
  state="$(config_get XENON_NODE_STATE "$CONFIG" || true)"
  user="$(config_get XENON_SERVICE_USER "$CONFIG" || true)"
  if has_systemd; then
    systemctl disable --now "$LABEL.service" >/dev/null 2>&1 || true
  fi
  rm -f "$SERVICE_FILE" "$BIN" "$CONFIG" "$UDEV_RULES"
  rm -rf "$AGENT_DEST"
  rmdir "$(dirname "$AGENT_DEST")" 2>/dev/null || true
  rmdir "$CONFIG_DIR" 2>/dev/null || true
  if has_systemd; then systemctl daemon-reload || true; fi
  purge_or_keep "$state"
  if [ "$PURGE" = 1 ] && [ -d "$STATE_DIR" ]; then rm -rf "$STATE_DIR"; fi
  log "removed $LABEL${user:+ (the $user user is left in place)}"
}

# Prints the Node's state file and every file and folder it keeps beside it, one per line, those
# that exist. The Node names them by replacing the state file's extension (Rust's
# `with_extension`: `<stem>.cert.pem`, `.key.pem` (docs/adr/0016), `.capture-ca.key`,
# `.cleanup.json`, `.recordings`, `.device-logs`, ...), so they share its stem and new ones need
# no list here. Another Node's credential in the same folder whose stem extends this one (a Node
# named "mac" beside one named "mac.local") is left out, with everything under its own stem. A
# state file named by hand (XENON_NODE_STATE=/srv/state.json) may share its folder with anything,
# so only the files ADR-0016 and ADR-0034 name are taken beside it.
node_state_files() {
  local state="$1" dir file stem f o skip
  local others=()
  dir="$(dirname "$state")"
  file="$(basename "$state")"
  stem="${file%.*}"
  if [ -z "$stem" ]; then return 0; fi
  case "$stem" in
    node-?*) ;;
    *)
      for f in "$state" "$dir/$stem.cert.pem" "$dir/$stem.key.pem" "$dir/$stem.capture-ca.key"; do
        if [ -e "$f" ]; then printf '%s\n' "$f"; fi
      done
      return 0
      ;;
  esac
  if [ "$stem" = "$file" ] && [ -e "$state" ]; then printf '%s\n' "$state"; fi
  for f in "$dir/$stem".*.json; do
    if [ "$f" != "$state" ] && is_node_credential "$f"; then others+=("${f%.json}."); fi
  done
  for f in "$dir/$stem".*; do
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
    skip=0
    for o in ${others[@]+"${others[@]}"}; do
      case "$f" in "$o"*) skip=1 ;; esac
    done
    if [ "$skip" = 0 ]; then printf '%s\n' "$f"; fi
  done
}

purge_or_keep() {
  local state="$1" f
  if [ -z "$state" ]; then return; fi
  if [ "$PURGE" = 1 ]; then
    node_state_files "$state" | while IFS= read -r f; do rm -rf -- "$f"; done
    log "deleted the Node credential $state and everything the Node kept beside it (certificates, capture CA key, cleanup records, spooled logs and recordings); enrolling again needs a new token"
  elif [ -f "$state" ]; then
    log "kept the Node credential $state; reinstalling reuses it"
  fi
}

# ── dry run ──────────────────────────────────────────────────
# Everything here only reads the host and prints to stdout; logs and warnings go to stderr.

dry_file() {
  printf '\n--- %s (mode %s) ---\n' "$1" "$2"
}

dry_run_install() {
  local source
  if [ -n "$BINARY" ]; then
    [ -f "$BINARY" ] || die "no binary at $BINARY"
    source="the binary $BINARY"
  elif [ -n "$ARCHIVE" ]; then
    [ -f "$ARCHIVE" ] || die "no archive at $ARCHIVE"
    source="the archive $ARCHIVE"
  else
    source="xenon-node-$PLATFORM.tar.gz (${VERSION:-latest}) from $RELEASE_BASE, checked against SHA256SUMS"
  fi
  if [ -n "$CAPTURE_APP" ] && [ ! -d "$CAPTURE_APP" ]; then die "no app at $CAPTURE_APP"; fi
  if [ -n "$ANDROID_AGENT" ]; then check_agent_dir "$ANDROID_AGENT"; fi
  resolve_config
  if [ "$OS" = linux ]; then
    SVC_GROUP="$(id -gn "$SVC_USER" 2>/dev/null || printf '%s' "$SVC_USER")"
  fi
  printf 'Dry run: nothing is changed.\n'
  printf 'Would install Xenon Node %s -> %s on %s\n' "'$NAME'" "$HUB_URL" "$PLATFORM"
  printf '  from      %s\n' "$source"
  printf '  binary    %s\n' "$BIN"
  printf '  config    %s\n' "$CONFIG"
  printf '  service   %s (%s)\n' "$SERVICE_FILE" "$LABEL"
  printf '  credential %s%s\n' "$STATE_PATH" "$([ -f "$STATE_PATH" ] && printf ' (exists, kept)')"
  if [ "$TOKEN_PROMPTED" = 1 ]; then printf '  token     asked for on the terminal, input hidden\n'; fi
  if payload_has_agent; then
    if [ -n "$ANDROID_AGENT" ] || [ -n "$ARCHIVE" ]; then
      printf '  android   %s (agent-debug.apk, agent-debug-androidTest.apk)\n' "$AGENT_DEST"
    else
      printf '  android   %s, if the release carries the agent APKs\n' "$AGENT_DEST"
    fi
  elif [ -d "$AGENT_DEST" ]; then
    printf '  android   %s (installed earlier, kept)\n' "$AGENT_DEST"
  else
    printf '  android   no agent APKs: real Android phones get no on-phone network shaping\n'
  fi
  if [ "$OS" = macos ]; then
    printf '  runs as   %s, in their login session (launchd agent)\n' "$(id -un)"
    printf '  wrapper   %s\n' "$WRAPPER"
    printf '  logs      %s/node.log\n' "$LOG_DIR"
    if [ -n "$CAPTURE_SETTING" ]; then printf '  helper    %s\n' "$CAPTURE_DEST"; fi
    if [ -n "$CAPTURE_SETTING" ] && [ -n "$CODESIGN_SETTING" ]; then printf '  signing   the helper, with certificate %s\n' "$CODESIGN_SETTING"; fi
    if [ "$NO_DEPS" = 0 ]; then
      have idevice_id || printf '  brew      libimobiledevice\n'
      have ideviceinstaller || printf '  brew      ideviceinstaller\n'
      have adb || printf '  brew      android-platform-tools (cask)\n'
    fi
    printf '  start     %s\n' "$([ "$NO_START" = 1 ] && printf 'no (--no-start)' || printf 'launchctl bootstrap gui/%s' "$(id -u)")"
    dry_file "$CONFIG" 0600
    render_config redact
    dry_file "$WRAPPER" 0700
    render_wrapper
    dry_file "$SERVICE_FILE" 0644
    render_plist
  else
    printf '  runs as   %s%s\n' "$SVC_USER" "$(id "$SVC_USER" >/dev/null 2>&1 || printf ' (system user, created)')"
    printf '  state dir %s (0700 %s)\n' "$STATE_DIR" "$SVC_USER"
    printf '  udev      %s\n' "$UDEV_RULES"
    if [ "$NO_DEPS" = 0 ] && ! have adb; then printf '  package   adb\n'; fi
    printf '  start     %s\n' "$([ "$NO_START" = 1 ] && printf 'enable only (--no-start)' || printf 'systemctl enable + restart %s.service' "$LABEL")"
    dry_file "$CONFIG" "0600 root"
    render_config redact
    dry_file "$SERVICE_FILE" 0644
    render_unit
    dry_file "$UDEV_RULES" 0644
    render_udev
  fi
  TOKEN=""
}

dry_run_uninstall() {
  local state="" f
  state="$(config_get XENON_NODE_STATE "$CONFIG" || true)"
  printf 'Dry run: nothing is changed.\n'
  printf 'Would stop and remove %s, and delete:\n' "$LABEL"
  if [ "$OS" = macos ]; then
    for f in "$SERVICE_FILE" "$WRAPPER" "$BIN" "$CONFIG" "$CAPTURE_DEST" "$AGENT_DEST"; do printf '  %s\n' "$f"; done
  else
    for f in "$SERVICE_FILE" "$BIN" "$CONFIG" "$UDEV_RULES" "$AGENT_DEST"; do printf '  %s\n' "$f"; done
  fi
  if [ "$PURGE" = 1 ]; then
    if [ -n "$state" ]; then
      node_state_files "$state" | while IFS= read -r f; do printf '  %s\n' "$f"; done
    fi
    if [ "$OS" = macos ]; then printf '  %s\n' "$LOG_DIR"; else printf '  %s\n' "$STATE_DIR"; fi
  elif [ -n "$state" ]; then
    printf 'Would keep the credential %s and its certificate and key.\n' "$state"
  fi
}

# ── main ─────────────────────────────────────────────────────

main() {
  parse_args "$@"
  detect_platform
  set_layout
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$UNINSTALL" = 1 ]; then dry_run_uninstall; else dry_run_install; fi
    return
  fi
  if [ "$UNINSTALL" = 1 ]; then
    if [ "$OS" = macos ]; then macos_uninstall; else linux_uninstall; fi
    return
  fi
  if [ "$UPGRADE" = 1 ] && [ ! -f "$CONFIG" ]; then
    die "--upgrade needs an existing install (no $CONFIG)"
  fi
  fetch_payload
  if [ "$OS" = macos ]; then macos_install; else linux_install; fi
  log "installed Xenon Node '$NAME' -> $HUB_URL"
}

main "$@"
