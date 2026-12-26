use std::fs::OpenOptions;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command as OsCommand, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{Manager, RunEvent, WebviewWindowBuilder, WindowEvent};

mod pilot;

const DEFAULT_PORT: u16 = 13774;

/// The shell's only channel to the page. Tauri denies app-defined commands for a remote origin
/// ("not allowed by ACL"), so host state comes in and host actions go out over loopback HTTP.
/// It also answers the取证 problem: WKWebView gives the host no screenshot grant and no readable
/// title for remote URLs, but a GET from the page always arrives.
fn spawn_reporter(listener: std::net::TcpListener, path: PathBuf, app: tauri::AppHandle) {
    let settings_path = path.with_file_name("shell-client-settings.json");
    std::thread::spawn(move || {
        let mut last = String::new();
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            use std::io::Read;
            let mut buffer = [0u8; 8192];
            let mut received = Vec::new();
            match stream.read(&mut buffer) {
                Ok(0) => continue,
                Ok(n) => received.extend_from_slice(&buffer[..n]),
                Err(_) => continue,
            }
            let head = String::from_utf8_lossy(&received).to_string();
            let request_line = head.lines().next().unwrap_or_default().to_string();
            let wants_body = request_line.starts_with("POST ");
            if wants_body {
                if let Some(length) = content_length(&head) {
                    while body_of(&received).map(|b| b.len() < length).unwrap_or(true) {
                        match stream.read(&mut buffer) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => received.extend_from_slice(&buffer[..n]),
                        }
                    }
                }
            }
            let head = String::from_utf8_lossy(&received).to_string();
            let request_line = head.lines().next().unwrap_or_default().to_string();
            if request_line.starts_with("OPTIONS ") {
                let _ = write!(
                    stream,
                    "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\n{CORS}\r\n\r\n"
                );
                let _ = stream.flush();
                continue;
            }
            if request_line.contains("/reveal") {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            if request_line.starts_with("GET /settings") {
                let body = std::fs::read_to_string(&settings_path)
                    .unwrap_or_else(|_| SEED_SETTINGS.to_string());
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{CORS}\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
                continue;
            }
            if request_line.starts_with("POST /settings") {
                if let Some(body) = body_of(&received).filter(|b| is_json_object(b)) {
                    let _ = std::fs::write(&settings_path, body);
                }
                let _ = write!(stream, "HTTP/1.1 204 No Content\r\n{CORS}\r\n");
                let _ = stream.flush();
                continue;
            }
            let _ = write!(stream, "HTTP/1.1 204 No Content\r\n{CORS}\r\n");
            let _ = stream.flush();
            if let Some(query) = request_line.split("/boot?").nth(1) {
                // The cache-buster changes every ping; only a real state change is worth a line.
                let stable = query.split("&r=").next().unwrap_or(query).to_string();
                if stable == last {
                    continue;
                }
                last = stable;
                if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
                    let _ = writeln!(file, "{request_line}");
                }
            }
        }
    });
}

/// Local-first defaults for a personal build: Chinese UI, and the first-run wizard skipped.
const SEED_SETTINGS: &str = r#"{"language":"zh","onboardingCompletedAt":"2020-01-01T00:00:00.000Z","githubStarPromptDismissed":true}"#;

/// Server settings a fresh install starts with, so the thread-naming rule ships inside the app
/// rather than being pasted by hand. `threadTitleInstructions` is upstream's own setting
/// (`packages/contracts/src/settings.ts`); `threadTitlePrefix` is written as a plain value and is
/// read by whichever build defines the setting.
const SEED_SERVER_SETTINGS: &[(&str, &str)] = &[
    (
        "threadTitleInstructions",
        "Write only the subject of the thread. No date, no category, no vertical bar, no prefix, no suffix. Keep the one detail that would make a similar title wrong.",
    ),
    ("threadTitlePrefix", "mmdd"),
];

/// Lays the seed into the file the backend reads on boot: `<home>/userdata/settings.json`, the
/// path `apps/server/src/config.ts` derives from the `t3Home` this shell passes in the envelope.
/// The marker beside it records, per key, the exact text this build shipped, which is what makes
/// rewriting a rule safe: a stored value is replaced only while it still equals the text the shell
/// itself wrote, the precise condition under which no human touched it. Any other value is the
/// owner's and survives. A recorded key the file no longer has stays gone, because the server
/// strips a setting that equals its default, so a cleared rule would otherwise come back.
/// An existing file that does not parse is left exactly as it is: the server keeps such a file for
/// the owner to repair, and overwriting it would destroy what they wrote. A marker that does not
/// parse is left exactly as it is too, for the same reason.
fn seed_server_settings(home: &Path) {
    let settings_path = home.join("userdata").join("settings.json");
    let mut stored: Option<serde_json::Map<String, serde_json::Value>> =
        match std::fs::read_to_string(&settings_path) {
            Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(serde_json::Value::Object(values)) => Some(values),
                _ => return,
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return,
        };
    let marker_path = home.join("shell-title-seed.json");
    // `keys` is the shape the first builds wrote and is still the shape an older build reads;
    // `shipped` is what each of those keys was written as, so a later build can tell its own text
    // from the owner's. A marker that is there but unreadable ends the seed rather than starting it
    // over: without the record the shell cannot tell what it promised, so it changes nothing.
    let marker = match std::fs::read_to_string(&marker_path) {
        Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(serde_json::Value::Object(values)) => values,
            _ => return,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(_) => return,
    };
    let mut handled: Vec<String> = marker
        .get("keys")
        .and_then(|keys| keys.as_array())
        .map(|keys| {
            keys.iter()
                .filter_map(|key| key.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let mut shipped: serde_json::Map<String, serde_json::Value> = marker
        .get("shipped")
        .and_then(|entries| entries.as_object())
        .cloned()
        .unwrap_or_default();

    let mut wrote = false;
    let mut marker_changed = false;
    for (key, value) in SEED_SERVER_SETTINGS {
        let recorded = handled.iter().any(|seeded| seeded == key);
        let current = stored
            .as_ref()
            .and_then(|values| values.get(*key))
            .and_then(|entry| entry.as_str())
            .map(str::to_string);
        let ours = shipped
            .get(*key)
            .and_then(|text| text.as_str())
            .map(str::to_string);

        // Two writes are allowed. Where the owner has nothing for the key yet, lay the rule down.
        // Where the file still holds the text this shell wrote, refresh it to the shipped wording,
        // which is the exact condition under which no human edited it. A value that is neither is
        // the owner's own wording, however it got there.
        let mut carries = current.as_deref() == Some(*value);
        if !carries {
            let seed = match (&current, &ours) {
                (Some(text), Some(text_shipped)) => text == text_shipped,
                (None, _) => !recorded,
                _ => false,
            };
            if seed {
                stored.get_or_insert_with(serde_json::Map::new).insert(
                    (*key).to_string(),
                    serde_json::Value::String(value.to_string()),
                );
                wrote = true;
                carries = true;
            }
        }
        if !recorded {
            handled.push((*key).to_string());
            marker_changed = true;
        }
        // The record mirrors the file: it holds a text only while that text is what the file says.
        if carries && ours.as_deref() != Some(*value) {
            shipped.insert(
                (*key).to_string(),
                serde_json::Value::String(value.to_string()),
            );
            marker_changed = true;
        } else if !carries && ours.is_some() {
            shipped.remove(*key);
            marker_changed = true;
        }
    }
    if !wrote && !marker_changed {
        return;
    }
    let body = match stored.as_ref() {
        Some(map) => serde_json::Value::Object(map.clone()),
        None => return,
    };
    let Ok(bytes) = serde_json::to_vec_pretty(&body) else {
        return;
    };
    if wrote && write_atomically(&settings_path, &bytes).is_err() {
        return;
    }
    let marker_body = json!({ "keys": handled, "shipped": shipped }).to_string();
    let _ = write_atomically(&marker_path, marker_body.as_bytes());
}

/// Written beside the target and renamed onto it, so a kill mid-write cannot leave half a
/// settings file that the server would read as unparseable and run the whole app on defaults.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    std::fs::create_dir_all(dir)?;
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?
        .to_string_lossy()
        .to_string();
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

const CORS: &str = "Access-Control-Allow-Origin: *";

fn content_length(head: &str) -> Option<usize> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("content-length") {
            value.trim().parse::<usize>().ok()
        } else {
            None
        }
    })
}

fn body_of(raw: &[u8]) -> Option<&[u8]> {
    raw.windows(4).position(|w| w == b"\r\n\r\n").map(|i| &raw[i + 4..])
}

fn is_json_object(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    let trimmed = text.trim_start();
    trimmed.starts_with('{') && trimmed.ends_with('}') && trimmed.len() > 2
}

struct Backend {
    child: Mutex<Option<Child>>,
}

fn stop_backend(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Backend>() {
        if let Some(mut child) = state.child.lock().ok().and_then(|mut guard| guard.take()) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// `T3_SHELL_HOME` moves the whole data directory, which is the only way to try a build against a
/// throwaway home instead of the one the installed app already owns.
fn shell_home(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("T3_SHELL_HOME") {
        if !value.trim().is_empty() {
            return Ok(PathBuf::from(value));
        }
    }
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("t3-home"))
        .map_err(|e| e.to_string())
}

/// Whether nothing is accepting connections on a loopback port.
fn port_is_free(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_err()
}

fn shell_port() -> u16 {
    std::env::var("T3_SHELL_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT)
}

/// A fresh unbounded-use desktop seed per launch. The server accepts this literal
/// token while no rotating secret is configured (apps/server/src/auth/PairingGrantStore.ts).
fn random_hex(len: usize) -> String {
    let mut bytes = vec![0u8; len / 2 + 1];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut bytes);
    }
    bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
        .chars()
        .take(len)
        .collect()
}

/// The bundled tree wins; a bare `cargo run` binary has no bundle to sit in, so it falls back to
/// the untracked `src-tauri/backend/` the assembly script produces.
fn backend_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut searched = Vec::new();
    if let Ok(root) = app.path().resource_dir() {
        let dir = root.join("backend");
        if dir.join("t3").exists() {
            return Ok(dir);
        }
        searched.push(dir.display().to_string());
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("backend");
    if dev.join("t3").exists() {
        return Ok(dev);
    }
    searched.push(dev.display().to_string());
    Err(format!(
        "bundled backend not found; looked in {}",
        searched.join(", ")
    ))
}

/// `desktopBridge` contract (packages/contracts/src/ipc.ts). Only the fields the
/// local-first flow reads are backed by real data; desktop-only extras stay inert
/// so the app's own feature detection turns them off, as it does in a browser.
fn bridge_script(http_base: &str, token: &str, report_port: u16, probe: bool) -> String {
    let http = serde_json::to_string(http_base).unwrap();
    let seed = serde_json::to_string(token).unwrap();
    let probe_flag = if probe { "true" } else { "false" };
    format!(
        r##"(async () => {{
  if (window.desktopBridge) return;
  const HTTP = {http};
  const SEED = {seed};
  const REPORT_PORT = {report_port};
  const PROBE = {probe_flag};
  const BOOTSTRAP = {{
    id: "primary",
    label: "server",
    httpBaseUrl: HTTP,
    wsBaseUrl: HTTP.replace(/^http/, "ws").replace(/\/$/, ""),
    bootstrapToken: SEED,
    runningDistro: null,
  }};
  let bearer = null;
  let bearerAt = 0;
  const exchange = async (rejectedToken) => {{
    if (bearer === rejectedToken) bearer = null;
    if (bearer && Date.now() - bearerAt < 3600000) return bearer;
    for (let i = 0; i < 40; i++) {{
      try {{
        const res = await fetch("/oauth/token", {{
          method: "POST",
          headers: {{ "content-type": "application/x-www-form-urlencoded" }},
          body: new URLSearchParams({{
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: SEED,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            client_label: "T3 Code",
            client_device_type: "desktop",
            client_os: "macOS",
          }}),
        }});
        if (res.status === 502 || res.status === 503 || res.status === 504) throw new Error("retry");
        if (!res.ok) throw new Error("bearer exchange failed: " + res.status);
        const data = await res.json();
        if (!data.access_token) throw new Error("bearer exchange returned no token");
        bearer = data.access_token;
        bearerAt = Date.now();
        return bearer;
      }} catch (e) {{
        await new Promise((r) => setTimeout(r, 500));
      }}
    }}
    throw new Error("backend did not accept the desktop seed");
  }};
  const noopUnsub = () => () => {{}};
  // Tauri exposes IPC as `__TAURI__.core.invoke` (global bundle) or `__TAURI_INTERNALS__.invoke`
  // (always injected when a capability grants this origin). Try both.
  const ipc = () => {{
    const g = window.__TAURI__;
    if (g && g.core && typeof g.core.invoke === "function") return g.core.invoke.bind(g.core);
    const i = window.__TAURI_INTERNALS__;
    if (i && typeof i.invoke === "function") return i.invoke.bind(i);
    return null;
  }};
  const invokeCmd = async (cmd, args) => {{
    const fn = ipc();
    if (!fn) throw new Error("tauri ipc unavailable");
    return await fn(cmd, args);
  }};
  const globals = () => {{
    const g = window.__TAURI__ && window.__TAURI__.core ? "T" : "";
    const i = window.__TAURI_INTERNALS__ ? "I" : "";
    return g + i || "N";
  }};

  // Standalone regression probe: any uncaught error in the page is a contract gap the host cannot
  // see otherwise (the original crash surfaced exactly this way, as a missing bridge member).
  const errors = [];
  const noteError = (text) => {{
    const short = String(text).replace(/\s+/g, " ").slice(0, 140);
    if (short && !errors.includes(short) && errors.length < 4) errors.push(short);
  }};
  window.addEventListener("error", (event) =>
    noteError(event.message || (event.error && event.error.message) || "error"),
  );
  window.addEventListener("unhandledrejection", (event) =>
    noteError((event.reason && (event.reason.message || event.reason)) || "rejection"),
  );

  // Route walk: every settings view reads a different slice of the bridge, so a passive boot check
  // proves little. Hash navigation is the app's own router, so this exercises real renders without
  // synthesising input, and the error listener above catches any member a view is missing.
  const routes = ["#/", "#/settings/providers", "#/settings/labs", "#/settings/appearance", "#/settings/threads", "#/"];
  let routeIndex = -1;
  let pluginProbe = "-";
  const walk = async () => {{
    if (!PROBE) return;
    for (let i = 0; i < routes.length; i++) {{
      routeIndex = i;
      location.hash = routes[i];
      await new Promise((r) => setTimeout(r, 2500));
      await report();
    }}
    routeIndex = -1;
    // The command palette builds its items eagerly, including the port-forward submenu that reads
    // preview.listPortForwards(); it is where a wrong bridge shape first showed up as a crash.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {{ key: "k", metaKey: true, bubbles: true }}),
    );
    await new Promise((r) => setTimeout(r, 2500));
    routeIndex = 99;
    await report();
    window.dispatchEvent(new KeyboardEvent("keydown", {{ key: "Escape", bubbles: true }}));
  }};
  const win = () => {{
    const w = window.__TAURI__ && window.__TAURI__.window;
    return w && w.getCurrent ? w.getCurrent() : null;
  }};
  window.desktopBridge = {{
    // identity
    getClientPlatform: () => "darwin",
    getAppBranding: () => null,
    getSystemLocale: () => navigator.language || "en-US",
    getPreferredSystemLanguages: () => navigator.languages || ["en-US"],
    getRelayTelemetryEnabled: () => false,
    connectConfig: null,
    isCustomFrontend: () => false,
    restoreBundledFrontend: async () => {{}},
    chooseCustomFrontend: async () => {{}},

    // local environment (the real work)
    getLocalEnvironmentEnabled: () => true,
    setLocalEnvironmentEnabled: async () => {{}},
    getLocalEnvironmentBootstraps: () => [BOOTSTRAP],
    getLocalEnvironmentBearerToken: exchange,
    getHostEnvironmentId: async () => "primary",

    // files
    getPathForFile: (file) => (file && (file.path || file.name)) || "",
    pickFolder: async (options) => {{
      try {{
        return await invokeCmd("plugin:dialog|open", {{
          options: {{
            directory: true,
            multiple: false,
            default_path: (options && options.initialPath) || undefined,
          }},
        }});
      }} catch (e) {{
        return null;
      }}
    }},
    pickProjectFavicon: async () => null,
    pickThemeFiles: async () => null,
    setTheme: async () => {{}},
    startFileDrag: async () => false,
    toLocalBackendPath: async (_backendId, path) => path,
    readMedia: async () => null,
    writeClipboardPng: async () => {{}},

    // shell
    openExternal: async (url) => {{
      try {{
        await invokeCmd("plugin:opener|open_url", {{ url }});
        return true;
      }} catch (e) {{
        return false;
      }}
    }},
    openSystemSettings: async () => false,
    checkSystemPermission: async () => false,
    probeRemoteEditors: async () => [],
    pasteAsText: async () => {{}},
    showContextMenu: async () => null,
    onMenuAction: noopUnsub,
    onQuitShortcut: noopUnsub,

    // windows
    revealWindow: async () => {{
      new Image().src = "http://127.0.0.1:" + REPORT_PORT + "/reveal?r=" + Math.random();
    }},
    allowThreadPopout: async () => {{}},
    revealThreadPopout: async () => {{}},
    getWindowZoomFactor: () => 1,
    getWindowFullscreenState: () => false,
    onWindowFullscreenStateChange: noopUnsub,
    onWindowHiddenStateChange: noopUnsub,
    onTrackpadScrollBegin: noopUnsub,
    onTrackpadScrollEnd: noopUnsub,
    onSystemResume: noopUnsub,
    setNotificationBadge: async () => {{}},
    onNotificationBadgeClear: noopUnsub,

    // client settings and connections
    getClientSettings: async () => {{
      try {{
        const res = await fetch("http://127.0.0.1:" + REPORT_PORT + "/settings");
        return res.ok ? await res.json() : null;
      }} catch (e) {{
        return null;
      }}
    }},
    setClientSettings: async (settings) => {{
      try {{
        await fetch("http://127.0.0.1:" + REPORT_PORT + "/settings", {{
          method: "POST",
          headers: {{ "content-type": "text/plain" }},
          body: JSON.stringify(settings),
        }});
      }} catch (e) {{
        // A failed write must not break the UI; the in-memory snapshot still applies.
      }}
    }},
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => false,
    discoverSshHosts: async () => [],
    resolveSshHost: async () => null,
    ensureSshEnvironment: async () => null,
    releaseSshTunnelClaim: async () => {{}},
    disconnectSshEnvironment: async () => {{}},
    fetchSshEnvironmentDescriptor: async () => null,
    bootstrapSshBearerSession: async () => null,
    fetchSshSessionState: async () => null,
    onSshPasswordPrompt: noopUnsub,
    onSshPasswordPromptSettled: noopUnsub,
    resolveSshPasswordPrompt: async () => {{}},

    // exposure, wsl and updates are all off on this host
    getServerExposureState: async () => ({{
      mode: "local",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }}),
    setServerExposureMode: async () => ({{
      mode: "local",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }}),
    setTailscaleServeEnabled: async () => ({{
      mode: "local",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }}),
    getAdvertisedEndpoints: async () => [],
    getWslState: async () => ({{
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }}),
    setWslBackendEnabled: async () => ({{
      enabled: false, distro: null, available: false, wslOnly: false, distros: [], preflightError: null,
    }}),
    setWslDistro: async () => ({{
      enabled: false, distro: null, available: false, wslOnly: false, distros: [], preflightError: null,
    }}),
    setWslOnly: async () => ({{
      enabled: false, distro: null, available: false, wslOnly: false, distros: [], preflightError: null,
    }}),
    getPrimaryPasteEnabled: () => true,
    getDatabaseMigrationProgress: async () => null,
    getUpdateState: async () => ({{
      enabled: false,
      status: "disabled",
      channel: "latest",
      currentVersion: "0.1.0",
      hostArch: "arm64",
      appArch: "arm64",
      runningUnderArm64Translation: false,
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: [],
      omittedReleaseCount: 0,
      downloadPercent: null,
      checkedAt: null,
      message: null,
      errorContext: null,
      canRetry: false,
    }}),
    setUpdateChannel: async () => ({{ enabled: false, status: "disabled", channel: "latest" }}),
    checkForUpdate: async () => ({{ ok: false }}),
    downloadUpdate: async () => ({{ ok: false }}),
    installUpdate: async () => ({{ ok: false }}),
    onUpdateState: noopUnsub,

    // snapshot and preview stay inert
    requestSnapShotPermissions: async () => {{}},
    getSnapShotState: async () => ({{
      mode: "unavailable",
      shortcut: "",
      shortcutRegistered: false,
      shortcutMessage: null,
    }}),
    setupSnapShot: async () => {{}},
    previewSnapShotConfig: async () => null,
    applySnapShotConfig: async () => null,
    checkSnapShotShortcut: async () => ({{ available: false }}),
    setSnapShotShortcutSuppressed: async () => {{}},
    listPendingSnapShots: async () => [],
    readSnapShot: async () => null,
    setSnapShotAnimationDestination: async () => {{}},
    dismissSnapShotAnimation: async () => {{}},
    acknowledgeSnapShot: async () => {{}},
    onSnapShotEvent: noopUnsub,
    restartAudioService: async () => false,

    // Deliberately absent (feature-detected by the app, and a guessed shape is worse than none):
    // preview, cliCommand, webLinks, appActivation. See check-bridge.mjs for the evidence.
  }};

  // Nothing above the assignment may await: apps/web/src/env.ts reads window.desktopBridge while
  // its modules load, and a later assignment silently downgrades the app to browser behaviour
  // (localStorage settings, English, the first-run wizard).
  try {{
    await invokeCmd("plugin:opener|open_url", {{ url: "t3shellprobe://x", with: null }});
    pluginProbe = "OPENED";
  }} catch (e) {{
    const m = String((e && e.message) || e);
    pluginProbe = /not allowed by ACL/i.test(m) ? "ACL" : "SCOPE";
  }}
  let settingsProbe = "-";
  try {{
    const res = await fetch("http://127.0.0.1:" + REPORT_PORT + "/settings");
    const raw = await res.text();
    settingsProbe = res.status + "|" + raw.slice(0, 60);
  }} catch (e) {{
    settingsProbe = "ERR:" + String((e && e.message) || e).slice(0, 40);
  }}

  // Boot watchdog: the shell has no screen-recording grant, so the page reports itself through two
  // channels. The file is exact; the window title is readable by the host unconditionally, so it is
  // re-asserted every second to outrace the app's own title writes.
  const classify = () => {{
    const text = (document.body && document.body.innerText) || "";
    if (/failed to start/i.test(text)) return "crash";
    if (/authentication required|pair this device/i.test(text)) return "auth";
    if (document.querySelector('[aria-label="Threads"], nav')) return "ready";
    if (/you're set|agent ready|no projects yet|what should we work on/i.test(text)) return "ready";
    if (text.length > 40) return "rendered";
    return "booting";
  }};
  const report = async () => {{
    const state = classify();
    const seen = ((document.body && document.body.innerText) || "")
      .replace(/\s+/g, " ")
      .slice(0, 70);
    const ping = new Image();
    ping.src =
      "http://127.0.0.1:" + REPORT_PORT + "/boot?s=" + state +
      "&g=" + globals() + "&p=" + pluginProbe + "&q=" + encodeURIComponent(settingsProbe) +
      "&h=" + encodeURIComponent(routeIndex === 99 ? "palette" : routeIndex < 0 ? location.hash || "/" : routes[routeIndex]) +
      "&x=" + encodeURIComponent(errors.join(" ~ ").slice(0, 300)) +
      "&t=" + encodeURIComponent(seen) + "&r=" + Math.random();
  }};
  await report();
  setTimeout(walk, 4000);
  // Probe mode asserts often so no route is missed. Normal runs keep watching for a long time at a
  // low rate: a crash can surface well after boot (that is how the preview stub went unnoticed),
  // and the reporter deduplicates, so an unchanged state costs nothing.
  const ping = setInterval(report, PROBE ? 150 : 1000);
  setTimeout(() => clearInterval(ping), PROBE ? 45000 : 600000);
}})();"##
    )
}

/// One NDJSON envelope down the pipe the backend reads with `--bootstrap-fd 0`.
fn write_bootstrap_envelope(child: &mut Child, envelope: &serde_json::Value) -> Result<(), String> {
    let stdin = child.stdin.as_mut().ok_or("backend stdin closed")?;
    stdin
        .write_all(envelope.to_string().as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .map_err(|e| e.to_string())
}

fn start_backend(app: &tauri::AppHandle) -> Result<(Child, String, u16, PathBuf), String> {
    let dir = backend_dir(app)?;
    let exe = dir.join("t3");
    let port = shell_port();
    // Checked before the spawn, so anything answering here is definitely not this launch's backend.
    // A leftover child from an earlier run otherwise satisfies `wait_ready`, and the page then hangs
    // on a token exchange that foreign server was never given the seed for.
    if !port_is_free(port) {
        return Err(format!(
            "127.0.0.1:{port} is already serving, so this backend could not take the port; quit the \
             other T3 Code instance or set T3_SHELL_PORT"
        ));
    }
    let home = shell_home(app)?;
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    seed_server_settings(&home);
    let log_path = home.join("server.log");
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| e.to_string())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let seed = random_hex(48);
    let envelope = json!({
        "mode": "desktop",
        "noBrowser": true,
        "port": port,
        "host": "127.0.0.1",
        "t3Home": home.to_string_lossy(),
        "desktopBootstrapToken": seed,
        "tailscaleServeEnabled": false,
        "tailscaleServePort": 443,
    });

    let mut child = OsCommand::new(&exe)
        .arg("--bootstrap-fd")
        .arg("0")
        .current_dir(&dir)
        .env("T3CODE_HOME", &home)
        .env("PATH", shell_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err))
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", exe.display()))?;

    {
        if let Err(error) = write_bootstrap_envelope(&mut child, &envelope) {
            // The child is alive and holds the port by now, so a failed write must not return with it
            // running: the next launch would then see a foreign server on its own port.
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    }
    let _ = child.stdin.take();

    Ok((child, seed, port, home))
}

/// The backend owns a bounded readiness window: a fresh data directory runs migrations for
/// several seconds, and a webview that navigates too early never retries on its own.
fn wait_ready(port: u16, timeout: Duration) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    false
}

/// Providers are launched from a login shell; give the backend a usable PATH.
fn shell_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let base = std::env::var("PATH").unwrap_or_default();
    [
        format!("{home}/.local/bin"),
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        base,
    ]
    .join(":")
}

/// Everything between the backend spawning and the window existing, so a failure anywhere in it
/// returns to `setup`, which stops the child: an interrupted launch must not leave a backend
/// holding the port for the next launch to mistake for its own.
fn boot_window(
    handle: &tauri::AppHandle,
    home: &Path,
    seed: &str,
    port: u16,
) -> Result<(), String> {
    let http_base = format!("http://127.0.0.1:{port}");
    let report_port = port + 1;
    let report_addr: SocketAddr = ([127, 0, 0, 1], report_port).into();
    // This channel carries the client settings the page asks for at module load, so a busy port is
    // a broken launch rather than a cosmetic loss of the boot log.
    let Ok(listener) = std::net::TcpListener::bind(report_addr) else {
        return Err(format!(
            "the shell's settings channel could not bind {report_addr}; quit the other T3 Code \
             instance or set T3_SHELL_PORT"
        ));
    };
    spawn_reporter(listener, home.join("shell-boot.log"), handle.clone());

    let probe = std::env::var("T3_SHELL_PROBE").is_ok();
    if !wait_ready(port, Duration::from_secs(90)) {
        let log = home.join("server.log");
        return Err(format!(
            "backend did not accept connections on {http_base}; see {}",
            log.display()
        ));
    }

    let window = WebviewWindowBuilder::new(
        handle,
        "main",
        tauri::WebviewUrl::External(http_base.parse().unwrap()),
    )
    .title("T3 Code")
    .inner_size(1440.0, 960.0)
    .min_inner_size(900.0, 600.0)
    .initialization_script(&bridge_script(&http_base, seed, report_port, probe))
    .initialization_script(&pilot::script(
        report_port,
        std::env::var("T3_SHELL_PILOT").is_ok(),
    ))
    .build()
    .map_err(|e| e.to_string())?;
    window.set_focus().unwrap_or_default();

    eprintln!("t3-shell: backend on {http_base}, home {}", home.display());
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // A second launch must not start a second backend: it would fail on the port and on the
        // userdata ownership lock and sit in wait_ready until it times out.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            let handle = app.handle().clone();
            let (child, seed, port, home) = start_backend(&handle)?;
            handle.manage(Backend {
                child: Mutex::new(Some(child)),
            });
            if let Err(error) = boot_window(&handle, &home, &seed, port) {
                stop_backend(&handle);
                return Err(error.into());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // The backend only serves this window, so closing it ends the app instead of leaving
            // a process with no window that a Dock reopen would have nothing to redraw.
            if let WindowEvent::Destroyed = event {
                let handle = window.app_handle().clone();
                stop_backend(&handle);
                handle.exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building t3-shell")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                stop_backend(app_handle);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("t3-shell-seed-{}", tag));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch home");
        dir
    }

    fn settings_file(home: &Path) -> PathBuf {
        home.join("userdata").join("settings.json")
    }

    fn read_settings(home: &Path) -> serde_json::Value {
        let raw = std::fs::read_to_string(settings_file(home)).expect("seeded settings file");
        serde_json::from_str(&raw).expect("seeded settings parse as json")
    }

    fn marker_file(home: &Path) -> PathBuf {
        home.join("shell-title-seed.json")
    }

    fn read_marker(home: &Path) -> serde_json::Value {
        let raw = std::fs::read_to_string(marker_file(home)).expect("seed marker file");
        serde_json::from_str(&raw).expect("seed marker parses as json")
    }

    fn write_marker(home: &Path, marker: serde_json::Value) {
        std::fs::write(marker_file(home), marker.to_string()).expect("seed marker written");
    }

    #[test]
    fn a_fresh_home_boots_with_the_title_rule() {
        let home = scratch_home("absent");
        seed_server_settings(&home);
        let settings = read_settings(&home);
        assert_eq!(settings["threadTitlePrefix"], "mmdd");
        let instructions = settings["threadTitleInstructions"].as_str().unwrap();
        assert!(instructions.contains("No date") && instructions.contains("no vertical bar"));

        let before = std::fs::read(settings_file(&home)).unwrap();
        seed_server_settings(&home);
        assert_eq!(before, std::fs::read(settings_file(&home)).unwrap());
    }

    #[test]
    fn a_value_the_owner_changed_is_never_replaced() {
        let home = scratch_home("owned");
        std::fs::create_dir_all(home.join("userdata")).unwrap();
        std::fs::write(
            settings_file(&home),
            "{\"threadTitleInstructions\":\"\",\"telemetryTier\":\"off\"}\n",
        )
        .unwrap();
        seed_server_settings(&home);
        let settings = read_settings(&home);
        assert_eq!(settings["threadTitleInstructions"], "");
        assert_eq!(settings["telemetryTier"], "off");
        assert_eq!(settings["threadTitlePrefix"], "mmdd");
    }

    #[test]
    fn an_unparseable_file_is_left_byte_for_byte() {
        let home = scratch_home("broken");
        std::fs::create_dir_all(home.join("userdata")).unwrap();
        let raw = "{\"threadTitleInstructions\": oops".to_string();
        std::fs::write(settings_file(&home), &raw).unwrap();
        seed_server_settings(&home);
        assert_eq!(std::fs::read_to_string(settings_file(&home)).unwrap(), raw);
    }

    #[test]
    fn a_rule_the_owner_cleared_stays_cleared_on_the_next_launch() {
        let home = scratch_home("cleared");
        seed_server_settings(&home);
        // Clearing the rule puts it back on its default, which the server then strips from the file.
        std::fs::write(settings_file(&home), "{\"telemetryTier\":\"off\"}\n").unwrap();
        seed_server_settings(&home);
        let settings = read_settings(&home);
        assert_eq!(settings.get("threadTitleInstructions"), None);
        assert_eq!(settings.get("threadTitlePrefix"), None);
        assert_eq!(settings["telemetryTier"], "off");
    }

    #[test]
    fn a_home_seeded_with_the_older_text_upgrades_to_the_new_one() {
        let home = scratch_home("upgraded");
        std::fs::create_dir_all(home.join("userdata")).unwrap();
        let older = "Write a title for the thread.";
        std::fs::write(
            settings_file(&home),
            json!({"threadTitleInstructions": older}).to_string(),
        )
        .unwrap();
        write_marker(
            &home,
            json!({ "keys": ["threadTitleInstructions"], "shipped": { "threadTitleInstructions": older } }),
        );

        seed_server_settings(&home);

        let shipped = SEED_SERVER_SETTINGS[0].1;
        let settings = read_settings(&home);
        assert_eq!(settings["threadTitleInstructions"], shipped);
        assert_eq!(settings["threadTitlePrefix"], "mmdd");
        assert_eq!(
            read_marker(&home)["shipped"]["threadTitleInstructions"],
            shipped
        );
    }

    #[test]
    fn a_home_the_owner_reworded_keeps_its_text_across_the_upgrade() {
        let home = scratch_home("reworded");
        std::fs::create_dir_all(home.join("userdata")).unwrap();
        let older = "Write a title for the thread.";
        let owned = "Name the file and the bug.";
        std::fs::write(
            settings_file(&home),
            json!({"threadTitleInstructions": owned, "threadTitlePrefix": "MMDD"}).to_string(),
        )
        .unwrap();
        write_marker(
            &home,
            json!({
                "keys": ["threadTitleInstructions", "threadTitlePrefix"],
                "shipped": { "threadTitleInstructions": older, "threadTitlePrefix": "mmdd" },
            }),
        );
        let before = std::fs::read(settings_file(&home)).unwrap();

        seed_server_settings(&home);

        assert_eq!(before, std::fs::read(settings_file(&home)).unwrap());
        let settings = read_settings(&home);
        assert_eq!(settings["threadTitleInstructions"], owned);
        assert_eq!(settings["threadTitlePrefix"], "MMDD");
    }

    #[test]
    fn a_port_another_process_holds_is_not_reported_as_free() {
        let held = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let held_port = held.local_addr().unwrap().port();
        // Released here, so the free case cannot be an artefact of a port nobody ever bound.
        let released = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        assert!(!port_is_free(held_port));
        assert!(port_is_free(released));
    }
}
