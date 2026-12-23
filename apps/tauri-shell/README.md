# tauri-shell · 把 T3 Code 装进原生 .app

不使用 Electron：Rust/Tauri 壳只做三件事——拉起随包的后端、注入 `desktopBridge` 契约、开窗指向 `http://127.0.0.1:<port>`。

业务逻辑 0 行重写，界面完全复用 `apps/web` 的构建产物。

## 一、为什么是这三件事

T3 的官方桌面端把 Electron 当宿主，但它与前端的契约只有一个 `window.desktopBridge`
（定义见 `packages/contracts/src/ipc.ts`）。本地首屏路径真正读取的字段只有 5 个：

| 字段 | 壳侧实现 | 凭据 |
| :--- | :--- | :--- |
| `getLocalEnvironmentBootstraps` | 返回 `{id:"primary", httpBaseUrl, wsBaseUrl, bootstrapToken}` | `apps/web/src/connection/desktopLocal.ts` |
| `getLocalEnvironmentBearerToken` | 拿 seed 去 `POST /oauth/token` 换 bearer | `apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts` |
| `getLocalEnvironmentEnabled` | `true` | 同上 |
| `getClientPlatform` | `"macos"` | 平台分支 |
| `getSystemLocale` / `getPreferredSystemLanguages` | 转发 `navigator` | i18n 初始化 |

SnapShot、SSH、音频、角标等一律给惰性桩：桌面端自己的特性探测就会关掉它们，
与浏览器里的表现一致。

## 二、鉴权为什么不需要配对码

后端 `--bootstrap-fd 0` 从 stdin 读一行 NDJSON 信封（`packages/contracts/src/desktopBootstrap.ts`）。
信封里只给 `desktopBootstrapToken`、**不给** `desktopBootstrapSecret` 时，
服务端把该 token 直接种成一张 `remainingUses: "unbounded"` 的长效凭据
（`apps/server/src/auth/PairingGrantStore.ts:414`）。

于是：每次启动生成一个随机 seed → 交换出全权限会话 → 无登录、无配对、无网络依赖。

## 三、装配后端产物

本目录刻意**不放 `package.json`**：`pnpm-workspace.yaml` 按 `apps/*` 收集包，多一个无锁条目的包会让其他人 `--frozen-lockfile` 失败。壳只用 cargo 构建。

壳依赖 `src-tauri/backend/` 这棵树，它由上游脚本产出，**不入库**（见 `.gitignore`）：

```sh
export PATH="$HOME/.local/node-v26.15.1-darwin-arm64/bin:$PATH"
PNPM="$HOME/.cache/node/corepack/v1/pnpm/12.26.0/bin/pnpm.mjs"
cd apps/server && node "$PNPM" run build:exe          # → dist-exe/t3
cd ../web    && node "$PNPM" run build                # → dist/
cd ../..
mkdir -p apps/server/dist && cp -R apps/web/dist apps/server/dist/client
cargo build --release --manifest-path native/resource-monitor/Cargo.toml
mkdir -p apps/server/dist/resource-monitor
cp native/resource-monitor/target/release/t3-resource-monitor apps/server/dist/resource-monitor/
node scripts/build-cli-archive.ts --platform mac --arch arm64 --version 0.1.0-dev --output-dir /tmp/t3-archive
tar -xzf /tmp/t3-archive/t3-0.1.0-dev-darwin-arm64.tar.gz -C /tmp/t3-extract
mv /tmp/t3-extract/t3-0.1.0-dev-darwin-arm64 apps/tauri-shell/src-tauri/backend
```

## 四、跑起来

```sh
cd apps/tauri-shell/src-tauri
cargo tauri build            # → target/release/bundle/macos/T3 Code.app
open "target/release/bundle/macos/T3 Code.app"
```

调试期直接 `cargo run`（`backend_dir()` 会退回 `src-tauri/backend`）。

图标同样不入库，缺失时二选一重建：

```sh
cargo tauri icon ../../assets/dev/blueprint-web-icon-512x512.png
# 或手搓 icns
cd src-tauri && mkdir -p icons
cp ../../assets/dev/blueprint-web-icon-512x512.png icons/icon.png
for s in 32 128 256; do sips -z $s $s icons/icon.png --out icons/${s}x${s}.png >/dev/null; done
sips -z 256 256 icons/icon.png --out "icons/128x128@2x.png" >/dev/null
mkdir -p /tmp/iconset
for s in 16 32 64 128 256 512; do
  sips -z $s $s icons/icon.png --out /tmp/iconset/icon_${s}x${s}.png >/dev/null
  d=$((s*2)); sips -z $d $d icons/icon.png --out /tmp/iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns /tmp/iconset -o icons/icon.icns
```

## 五、可调项

| 变量 | 默认 | 作用 |
| :--- | :--- | :--- |
| `T3_SHELL_PORT` | `13774` | 后端监听端口，需与 `tauri.conf.json` 窗口地址、`capabilities/default.json` 的 remote 白名单一致 |
| `T3CODE_HOME` | `~/Library/Application Support/dev.t3code.shell/t3-home` | 数据目录；刻意与开发者模式分离，避免与 `scripts/dev-runner.ts` 抢 `server-owner.sqlite` 所有权锁 |

后端日志写在该目录下的 `server.log`。

## 六、当前边界

- 仅 macOS arm64 实测；`bundle.target` 只开了 `app`
- 单实例锁未做：重复启动会在端口与数据目录所有权上失败（后端自带所有权锁会拒绝）
- 退出时随包后端由 `WindowEvent::Destroyed` / `RunEvent::Exit` 回收
- 签名走本机默认可信证书，未做公证

## 七、两个必须知道的坑

**壳必须等后端就绪再开窗。** 全新数据目录首启要跑迁移，而后端只在迁移完成后才 `Listening`；
webview 过早导航会拿到 connection refused，且 **不会自行重试**，表现为窗口永远空白。
`wait_ready()` 在建树窗口之前轮询 TCP 连通（上限 90s）就是为了堵这个坑。

**重置要同时清两处。** bearer 由 T3 前端目己持久化，存于 WKWebView 的站点数据里：
只删服务端的 `statev2.sqlite` 会留下一个旧服务器签发的死 token，页面会停在鉴权失败的界面上。
完整重置：

```sh
osascript -e 'tell application "T3 Code" to quit'
rm -rf "$HOME/Library/Application Support/dev.t3code.shell"
rm -rf "$HOME/Library/WebKit/dev.t3code.shell"
```
