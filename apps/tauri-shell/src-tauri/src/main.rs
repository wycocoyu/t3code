use std::fs::OpenOptions;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command as OsCommand, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{Manager, RunEvent, WebviewWindowBuilder, WindowEvent};

const DEFAULT_PORT: u16 = 13774;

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

fn backend_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let root = app.path().resource_dir().map_err(|e| e.to_string())?;
    let dir = root.join("backend");
    if dir.join("t3").exists() {
        Ok(dir)
    } else {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("backend");
        if dev.join("t3").exists() {
            Ok(dev)
        } else {
            Err(format!("bundled backend not found under {}", dir.display()))
        }
    }
}

/// `desktopBridge` contract (packages/contracts/src/ipc.ts). Only the fields the
/// local-first flow reads are backed by real data; desktop-only extras stay inert
/// so the app's own feature detection turns them off, as it does in a browser.
fn bridge_script(http_base: &str, token: &str) -> String {
    let http = serde_json::to_string(http_base).unwrap();
    let seed = serde_json::to_string(token).unwrap();
    format!(
        r#"(() => {{
  if (window.desktopBridge) return;
  const HTTP = {http};
  const SEED = {seed};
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
  const exchange = async () => {{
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
            client_os: "macos",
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
  const invokeCmd = async (cmd, args) => {{
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (!core || typeof core.invoke !== "function") throw new Error("tauri ipc unavailable");
    return await core.invoke(cmd, args);
  }};
  const win = () => {{
    const w = window.__TAURI__ && window.__TAURI__.window;
    return w && w.getCurrent ? w.getCurrent() : null;
  }};
  window.desktopBridge = {{
    // identity
    getClientPlatform: () => "macos",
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
    getLocalEnvironmentBearerToken: () => exchange(),
    getHostEnvironmentId: async () => "primary",

    // files
    getPathForFile: (file) => (file && (file.path || file.name)) || "",
    pickFolder: async (options) => {{
      try {{
        return await invokeCmd("plugin:dialog|open", {{
          directory: true,
          multiple: false,
          defaultPath: (options && options.initialPath) || undefined,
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
      const w = win();
      if (!w) return;
      try {{
        await w.unminimize();
        await w.setFocus();
      }} catch (e) {{
        // A window that refuses focus is not worth failing the caller over.
      }}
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
    getClientSettings: async () => null,
    setClientSettings: async () => {{}},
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

    cliCommand: {{
      getState: async () => ({{ installed: false, onPath: false, version: null }}),
      install: async () => ({{ installed: false, onPath: false, version: null }}),
      uninstall: async () => ({{ installed: false, onPath: false, version: null }}),
      addToPath: async () => ({{ installed: false, onPath: false, version: null }}),
    }},
    webLinks: {{
      setReady: async () => {{}},
      onOpen: noopUnsub,
    }},
    appActivation: {{
      setReady: async () => {{}},
      complete: async () => {{}},
      onRequest: noopUnsub,
    }},
    preview: new Proxy({{}}, {{
      get: () => async () => null,
    }}),
  }};
}})();"#
    )
}

fn start_backend(app: &tauri::AppHandle) -> Result<(Child, String, u16, PathBuf), String> {
    let dir = backend_dir(app)?;
    let exe = dir.join("t3");
    let port = shell_port();
    let home = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("t3-home");
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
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
        let stdin = child.stdin.as_mut().ok_or("backend stdin closed")?;
        stdin
            .write_all(envelope.to_string().as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| e.to_string())?;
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
            let (child, seed, port, home) = start_backend(&app.handle())?;
            app.manage(Backend {
                child: Mutex::new(Some(child)),
            });

            let http_base = format!("http://127.0.0.1:{port}");
            if !wait_ready(port, Duration::from_secs(90)) {
                let log = home.join("server.log");
                return Err(format!(
                    "backend did not accept connections on {http_base}; see {}",
                    log.display()
                )
                .into());
            }

            let window = WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(http_base.parse().unwrap()),
            )
            .title("T3 Code")
            .inner_size(1440.0, 960.0)
            .min_inner_size(900.0, 600.0)
            .initialization_script(&bridge_script(&http_base, &seed))
            .build()
            .map_err(|e| e.to_string())?;
            window.set_focus().unwrap_or_default();

            eprintln!(
                "t3-shell: backend on {http_base}, home {}",
                home.display()
            );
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
