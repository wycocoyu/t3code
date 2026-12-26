# tauri-shell · 把 T3 Code 装进原生 .app

不使用 Electron：Rust/Tauri 壳只做三件事——拉起随包的后端、注入 `desktopBridge` 契约、开窗指向 `http://127.0.0.1:<port>`。

业务逻辑 0 行重写，界面完全复用 `apps/web` 的构建产物。

## 一、为什么是这三件事

T3 的官方桌面端把 Electron 当宿主，但它与前端的契约只有一个 `window.desktopBridge`
（定义见 `packages/contracts/src/ipc.ts`）。本地首屏路径真正读取的字段只有 5 个：

| 字段                                              | 壳侧实现                                                      | 凭据                                                      |
| :------------------------------------------------ | :------------------------------------------------------------ | :-------------------------------------------------------- |
| `getLocalEnvironmentBootstraps`                   | 返回 `{id:"primary", httpBaseUrl, wsBaseUrl, bootstrapToken}` | `apps/web/src/connection/desktopLocal.ts`                 |
| `getLocalEnvironmentBearerToken`                  | 拿 seed 去 `POST /oauth/token` 换 bearer                      | `apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts` |
| `getLocalEnvironmentEnabled`                      | `true`                                                        | 同上                                                      |
| `getClientPlatform`                               | `"macos"`                                                     | 平台分支                                                  |
| `getSystemLocale` / `getPreferredSystemLanguages` | 转发 `navigator`                                              | i18n 初始化                                               |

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

壳依赖 `src-tauri/backend/` 这棵树，它由上游脚本产出，**不入库**（见 `.gitignore`）。
没有这棵树时 `cargo build` 直接失败（`tauri-build` 会校验 `bundle.resources`，报
`resource path backend doesn't exist`）；只想跑 `cargo test` / `check-bridge.mjs` 时，
指向一份已装后端的软链即可：
`ln -sfn "/Applications/T3 Code.app/Contents/Resources/backend" apps/tauri-shell/src-tauri/backend`。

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

| 变量            | 默认    | 作用                                                                                              |
| :-------------- | :------ | :------------------------------------------------------------------------------------------------ |
| `T3_SHELL_PORT` | `13774` | 后端监听端口，需与 `tauri.conf.json` 窗口地址、`capabilities/default.json` 的 remote 白名单一致   |
| `T3_SHELL_HOME` | 未设    | 覆盖整个数据目录（默认为 `app_data_dir/t3-home`）；验收新装行为时指向一次性目录，绝不指向真实目录 |

壳自己把 `T3CODE_HOME` 导出给子进程，值就是上面解析出的数据目录，它不是输入项。

数据目录刻意与开发者模式分离，避免与 `scripts/dev-runner.ts` 抢 `server-owner.sqlite` 所有权锁。
后端日志写在该目录下的 `server.log`。

## 六、壳与页面之间的唯一通道：loopback HTTP

Tauri v2 对**远程 origin** 只开放插件命令，自定义命令一律 `Command <name> not allowed by ACL`
（实测：`plugin:opener|open_url` 返回的是作用域错误而非 ACL 拒绝，说明插件路径是通的）。
所以壳不注册任何 `#[tauri::command]`，而是监听 `127.0.0.1:(port+1)`：

| 路径        | 方向  | 作用                                                                      |
| :---------- | :---- | :------------------------------------------------------------------------ |
| `/boot?...` | 页→壳 | 启动自检上报（状态/路由/未捕获错误），去重后追写 `t3-home/shell-boot.log` |
| `/reveal`   | 页→壳 | `desktopBridge.revealWindow()` 的真实实现                                 |

页面用 `new Image().src` 发请求，不受 CORS 与 CSP 约束，因此一定可达。

### 启动自检

壳拿不到屏幕录制权限，WKWebView 也不向宿主暴露网页内容，取证只能靠页面自报：
页面向 loopback 端口发 `Image()` 请求，上报当前路由、启动状态与未捕获 JS 错误（去重后写入
`t3-home/shell-boot.log`）。

默认只采样启动曲线；置 `T3_SHELL_PROBE=1` 直接启动二进制，会额外走一遍
`#/ → settings/{providers,labs,appearance,threads} → #/` 并自动开一次命令面板：

```sh
T3_SHELL_PROBE=1 "/Applications/T3 Code.app/Contents/MacOS/t3-shell"
```

走查会改用户当前页面，**仅在显式开启时运行**。

## 七、契约守卫

`check-bridge.mjs` 从 `src/main.rs` 抽出注入脚本，做两件事：`node --check` 语法校验，
以及与 `bridge-contract.json` 比对成员完整性（该清单由 `packages/contracts/src/ipc.ts` 的
`DesktopBridge` 生成，86 个必填成员）。

它实际拦住过三个坑：注入脚本曾有语法错误（编译不报错，只在运行时静默失效）；
路由字符串 `"#/settings/..."` 里的 `"#` 会提前终止 `r#"..."#` 原始字面量，必须用 `r##"..."##`；
以及赋值前不得出现顶层 `await`——否则 `env.ts` 的 `isElectron` 读到 `undefined`，
应会被静默降级成浏览器行为（localStorage 设置、英文、重新弹首次向导）。

## 八、本机默认值

### 客户端设置种子

壳自己实现 `getClientSettings` / `setClientSettings`（存于 `t3-home/shell-client-settings.json`），
首次启动下发以下种子值，之后以用户改过的为准：

| 字段                        | 值                         | 作用                                        |
| :-------------------------- | :------------------------- | :------------------------------------------ |
| `language`                  | `zh`                       | 界面默认中文（上游默认 `en`，且不跟随系统） |
| `onboardingCompletedAt`     | `2020-01-01T00:00:00.000Z` | 跳过首次运行的 `Start` 向导                 |
| `githubStarPromptDismissed` | `true`                     | 不再弹加星提示                              |

前端会把返回值 `{...DEFAULT_CLIENT_SETTINGS, ...persisted}` 合并（`apps/web/src/hooks/useSettings.ts:145`），
所以只给这三个字段是安全的，其余走 schema 默认值。

### 服务端设置种子（`userdata/settings.json`）

标题规则要随包出厂，而不是让人手工粘贴。服务端设置只从磁盘读：
`apps/server/src/config.ts:171` 把 `settingsPath` 定为 `<t3Home>/userdata/settings.json`，
而 `t3Home` 正是壳在信封里自己传的数据目录。于是壳在拉起后端**之前**写好这个文件。

| 字段                      | 值                                                                     | 作用                                                                               |
| :------------------------ | :--------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| `threadTitleInstructions` | 只写主题；不带日期、分类、竖线、前后缀；保留能让相似标题出错的那个细节 | 上游已有设置，标题生成直接读它                                                     |
| `threadTitlePrefix`       | `mmdd`                                                                 | 新设置的取值，`feat/title-prefix` 合入后生效；未合入时该键会被旧服务端当未知键忽略 |

写入规则（`seed_server_settings`）：

- 文件不存在才建，已存在的文件逐键合并，只有下面「按值升级」那一条会动它的值。
- 现有文件解析失败时一个字节都不动：服务端会保留坏文件让人自己修，覆盖就是毁数据。
- 写盘走同目录临时文件 + `rename`，避免半截文件让整份设置回落到默认值。
- 同目录留一份 `shell-title-seed.json`，`keys` 记下种过哪些键，`shipped` 记下种进去的那句原文。
- 按值升级：只有文件里的值仍等于 `shipped` 记录的原文时，才改写成本版文案，那正是没人动过它的条件。
  其余任何值都按用户自己的处理，原样留下。改了随包文案的下一版因此能刷新老数据目录，手改的规则不丢。
- `keys` 记着而文件里已经没有的键不再补：服务端会把等于默认值的设置剔掉，没这层记录，
  用户清掉的规则会在下次启动被种子复活。
- 旧形状的 marker（只有 `keys`）照读，只是没有原文可比对，于是一律不改值。marker 解析失败时整轮
  种子跳过，与解析失败的 settings.json 同样留原样，不猜也绝不删。
- 想在新数据目录上重新体验首装：删掉 `userdata/settings.json` 与 `shell-title-seed.json` 再启动。

loopback 通道不参与这件事：它的 `/settings` 只管客户端设置，
而服务端的 `server.getSettings` 只走 WebSocket RPC（`packages/contracts/src/rpc.ts:1192`）。

### 真机验收

```sh
export T3_SHELL_HOME=/tmp/t3-seed-check/t3-home   # 一次性目录，绝不指向真实目录
export T3_SHELL_PILOT=1 T3_SHELL_PILOT_MODE=titles
T3_SHELL_PORT=13999 "$CARGO_TARGET_DIR/debug/t3-shell"
tail -20 "$T3_SHELL_HOME/shell-boot.log"          # s=pilot 的行里看 02-instructions
```

单实例插件只按 bundle identifier 抢 `/tmp/<identifier>_si.sock`，所以直接跑调试二进制会被已装
实例顶掉。只想验证而不关真实应用时，临时换标识构建（产物仍是未入库的 target，不动配置）：

```sh
TAURI_CONFIG='{"identifier":"dev.t3code.shellverify"}' cargo build
```

## 八·五、pilot 模式

`T3_SHELL_PILOT=1` 配合 `T3_SHELL_PILOT_MODE` 在 webview 里点真实 UI，进度以 `s=pilot` 上报到
`t3-home/shell-boot.log`：

| 模式             | 验的东西                                                                                                         |
| :--------------- | :--------------------------------------------------------------------------------------------------------------- |
| `thread`（默认） | 发一条消息、等子线程与分组树形成                                                                                 |
| `group`          | 行右键菜单的移除分组与新建分组全路径                                                                             |
| `providers`      | 欢迎页「添加更多智能体」里启用 Pi                                                                                |
| `features`       | 顶层分组入口与「增强功能」中的实时改名开关                                                                       |
| `titles`         | 种子是否真生效：Threads → Advanced 读标题指令与 Reset，在「增强功能」中读「会话标题日期」下拉当前选项            |
| `suggest`        | 分组提案真机链路：侧栏行数 →「增强功能」中的分组建议开关（关则打开）→ 模型行当前值 → 等提案出现 → 行菜单确认入组 |
| `reply`          | 先点开侧栏已有会话，再往该会话自己的输入框发一条，观察标题会不会重命名或出现双盖章                               |

读 `titles` 的输出时注意：`03-nondefault` 行里 `row=` 常常是空的，Base UI 的 settings-row 容器不一定有
可取 `innerText` 的文本节点。判断依据只看第一个布尔值（是否存在 Reset 入口）与`02-instructions` 的文本域内容，别把空白读成“没生效”。
同样的坑在 `04-prefix`：「增强功能」的下拉控件不一定带 `aria-label`，匹配不上时会打印
`NO CONTROL seen=...`。那一串 `seen=` 是页面上真实存在的下拉，先照它核对标签，别把它读成“控件没渲染”。

读 `suggest` 的输出时注意四点。其一，开关和模型行都是按控件自己的 `aria-label` 匹配的
（`Thread grouping suggestions` / `会话分组建议`，`Grouping suggestion model` / `分组建议模型`），
不再走 settings-row 容器的 `innerText`，就是上面 `titles` 那段记录的坑。
其二，`02-switch` 只报 found 与 `aria-checked`；找不到时 `02b-enhancements` 打的是
`route=|settingRows=|switches=|titles=`，靠这几项判断「增强功能」页面是否加载 —— body 开头永远是侧栏，
设置页也在同一个壳里，所以上 `text()` 前几百字区分不了页面。
其三，`02c-turned-on` 说明开关是本 pilot 按下去的，分组建议默认关闭。`03-model` 读的是
**增强功能**页的模型选择。模型行嵌在「会话分组建议」这一行里面，只有开关为开时才渲染，
所以 `NO CONTROL` 在开关为关时是正确结果而不是缺陷。其四，`04-proposal` 分开打
`name=|counts=|reason=`：一行式（`slim` / 文件夹）行的提案是个 chip，分组名在按钮里、理由只在 tooltip
里，所以那种行会报 `reason=tooltip-only`，这不是翻译缺失；`04-proposal :: NONE` 只说明 180 秒内
没有提案落地（提案要等某条会话跑完一轮才触发），不是 UI 没渲染。
其五，Base UI 不吃合成 `contextmenu`，所以 `05-menu` 只是情报；accept 直接点提案自己的按钮
（`06-accepted`）。`06b-after` 会轮询到多 15 秒，报 `groupedRows=|headings=|proposal=|waited=|rows=`：
成员行带 `data-sidebar-parent="group:…"`，而分组标题行带 `data-sidebar-row="group:…"`，
无项目分区里可能只出现前者，别拿 `headings=0` 当作 accept 失败，真正的证据是
`groupedRows>0` 且 `proposal=gone`。

## 九、当前边界

- 仅 macOS arm64 实测；`bundle.target` 只开了 `app`
- 端口被别的进程占住时会启动失败并给出明确报错，但外部 `SIGKILL` / `SIGTERM` 杀掉壳仍会留下孤儿后端：
  壳看不到那条退出路径，要不泄漏得引入信号处理（新依赖 + `unsafe`），当前靠启动前的端口检查兑底
- 单实例已验证：运行中重复 `open` 不会多起后端，只会把已有窗口带到前台
- 退出时随包后端由 `WindowEvent::Destroyed` / `RunEvent::Exit` 回收，已实测无残留
- 签名走本机默认可信证书，未做公证
- `receiveProviderAuthCallback` / `cancelProviderAuthCallback` 故意不实现：壳未注册自定义 URL scheme，
  缺这两个成员会让前端回退到浏览器式登录（外部打开 + 粘贴 code）

## 十、两个必须知道的坑

**壳必须等后端就绪再开窗。** 全新数据目录首启要跑迁移，而后端只在迁移完成后才 `Listening`；
webview 过早导航会拿到 connection refused，且 **不会自行重试**，表现为窗口永远空白。
`wait_ready()` 在建树窗口之前轮询 TCP 连通（上限 90s）就是为了堵这个坑。

**端口被上一轮残留的后端占住会拿不到会话。** 上一轮壳被强杀后其后端可能继续活着并占住
`T3_SHELL_PORT`，新一轮 `wait_ready` 会误认为已就绪，而页面拿的是自己那份 seed，换不到 token，
表现为窗口死挂。现在壳在 spawn **之前**先探端口，被占就直接报错退出（带 `T3_SHELL_PORT` 提示），
并在 `setup` 失败路径上回收子进程，不再留下孤儿占端。

**重置要同时清两处。** bearer 由 T3 前端目己持久化，存于 WKWebView 的站点数据里：
只删服务端的 `statev2.sqlite` 会留下一个旧服务器签发的死 token，页面会停在鉴权失败的界面上。
完整重置：

```sh
osascript -e 'tell application "T3 Code" to quit'
rm -rf "$HOME/Library/Application Support/dev.t3code.shell"
rm -rf "$HOME/Library/WebKit/dev.t3code.shell"
```
