# 变更日志（CHANGELOG）

本仓按 tag 发布：版本格式 `vMAJOR.MINOR.PATCH`，tag 是镜像与插件版本的唯一真值。
已发布的 tag 覆盖 `v0.1.2` … `v0.2.0`；`v0.2.0` 是当前最新 tag（DSH 基线 `0.3.0-rc.4`）。
**早期 tag（`v0.1.2` – `v0.1.87`）没有留下逐版本说明**，本文件不补造历史条目；
需要两次 tag 之间的具体改动请直接看 `git log` 与对应 tag 的 diff。
DSH 基线由 `scripts/check-dsh-version.mjs` 强制，与平台版本的对应关系见 README 的兼容性矩阵。

## 未发布（Unreleased）

- **侧边栏左下角 OIDC 账号显示与退出登录（`@visecy/dsh-identity-bridge`）**：
  - 服务端新增读取 `X-Forwarded-Email` / `X-Forwarded-Preferred-Username`，通过 `webserver/index-inject` 按登录用户的 `PeerScope` 注入 `globalThis.__DSH_OIDC_USER__`（含自动适配根路径/子路径的 `signOutUrl`）；
  - 新增 `./client` 浏览器端入口（`dsh.client`），注册至 DSH 官方 `sidebar.footer.action` 插槽，在左下角设置入口上方展示当前登录账号（展开态显示头像 + 名称，折叠态显示头像 + Tooltip），点击菜单可查看邮箱/用户组并执行退出登录（`/oauth2/sign_out`）。
- **修复 `@visecy/dsh-workspace-k8s` 在插件管理页误显示为“未启用”第三方插件**：移除其残留的 `dsh.bundle` 声明与未使用的 `cordis.patch.yml`（保留 `dsh.client` 加载前端工作区 UI），使平台基础设施组件与用户插件列表边界一致。
- **第三方插件运行时依赖预装（`dsh-web-platform.Dockerfile`）**：镜像 `web` profile 预装 `@deepseek-ai/dsh-home-paths`，确保 `dsh-rewind-plugin` 等社区插件在 `autoInstallPeers: false` 模式下可直接解析。

## v0.2.0（预览 · DSH 0.3.0 架构升级）

`v0.2.0` 将平台整体升级至 **DSH `0.3.0-rc.4`**（Node `^24.22.3 || >=26.13.1`、Cordis `^4.2.1`、
Schemastery `^3.20.1`、React `^19.3.1`、Zod `^4.6.6`），并趁未上线前完成了一轮不背负历史兼容包袱的架构重构。

### 破坏性变更与清理

- **移除 5 个废弃/空占位包**：删除 `auth-oidc`、`rbac`、`cluster-access`、`daemon-protocol`、`user-domain`。
- **移除 v0–v3 会话迁移链路**：`session-persistence-rdb` 改为纯 v4 格式，不再依赖 `@deepseek-ai/dsh-session-format-catalog`；不再兼容旧库旧格式日志。
- **移除 launch-token 跳转握手与 `DSH_PUBLIC_ORIGIN` 覆盖**：`identity-bridge` 彻底改为 DSH 0.3.0 原生 `AuthenticationProvider`。

### 核心架构改进

- **原生 0.3.0 认证（`@visecy/dsh-identity-bridge`）**：通过 `ctx.connection.authentication.register` 直接验证 oauth2-proxy sidecar 注入的 `X-Forwarded-User` / `X-Forwarded-Groups`，按用户复用 `{ kind: 'owner' }` Peer；profile 禁用 `authentication-token` 与 `remote-connection`，不再签发 `Path=/` 的 DSH Cookie，**解锁同 Host 多前缀共存**。
- **0.3.0 文件系统原子操作（`sandbox-daemon` + `fs-k8s`）**：实现 `writeBytes`、`patchText`（`@deepseek-ai/dsh-fs-patch` + CRLF 保留）、`deleteFile`（`POST /files/delete`）与词典序双锁 `moveFile`（`POST /files/move`）；修复 `writeText`/`editText` 换行符规整缺陷与 `createIfAbsent` → `FS_NOT_OBSERVED` 映射，并采用 `BigInt` stat 高精度版本令牌。
- **零拷贝 Fork 与 zstd 压缩（`session-persistence-rdb`）**：实现 0.3.0 `parentSource` 零拷贝共享前缀 fork，事件载荷 `>= 1 KiB` 使用 Node 24 原生 zstd 压缩。
- **存储与日志适配（`storage-db` + `logging-stdout`）**：`storage-db` 实现 0.3.0 `KvUnit.deleteRecords` 批量删除与 `compatibleVersions` 多版本读兼容；`logging-stdout` 适配 Cordis 4.2 `ctx[Context.root]`。
- **工作区运行时与重启恢复（`workspace-k8s` + profiles）**：
  - 接入官方 `@deepseek-ai/dsh-session-auto-resume`（默认 `policy: 'ask'` / `unsettledPolicy: 'ask'`，经 `DSH_AUTO_RESUME_POLICY` 可配），控制面重启后可从 PostgreSQL 恢复中断 turn；
  - 覆盖 0.3.0 新增的第 3 个目录流槽位 `workspace.picker.directoryFlow`，移除已在 0.3.0 内置的重复 `ui-directory-picker-browse` 行；
  - 修复 `WorkspaceLifecycleManager` 遗漏透传 `runtimeClassName` 的问题；
  - 重新 vendor `@deepseek-ai/dsh-workspace@0.3.0-rc.4` 测试夹具。
- **全仓类型检查门禁**：全部 10 个包补齐 `tsconfig.json`，CI 与发布流程启用全仓 `pnpm typecheck`（`tsc --noEmit`）。

### 验证

- 全仓 `pnpm typecheck`（10/10）、`pnpm -r build`、`pnpm -r test`、`check-dsh-version.mjs`、`check-package-manifests.mjs` 全部通过；
- 0.3.0-rc.4 真实 Profile `--dump-config`（web / headless）stderr 均为 0 字节，三个 auth/subpath 冒烟脚本（含同 Host 多前缀共存）全部通过；
- 真集群 `dsh-platform` 原地升级实测通过：Dex OIDC + Istio + 原生 0.3.0 认证 + WebSocket `/api/remote.mux` `26/26 ALL PASSED`，工作区 Pod 拉起与 0.3.0 Daemon `/files/{write,move,delete}`、`/commands/run`、`sleep`/`delete` 全链路通过。

## v0.1.95（预览）

`v0.1.95` 相对 `v0.1.94`：修复**终端创建后报 `this.handle.resize is not a function`**。
无依赖/DSH 基线变化。

### 修复：终端 handle 缺少 0.2.1 seam 成员

- 0.2.1 的 `SubprocessTerminalHandle` 要求 `resize(cols, rows)` 与
  `inspectActivity()`；官方 terminal wrapper 在 attach / retention 时调用它们。平台的
  `RemoteTerminalHandle` 只实现了 0.2.0 的成员，于是终端 tab 建出来后 resize 立刻
  TypeError（`this.handle.resize is not a function`）。
- 补齐：`resize` 走 daemon PTY ioctl；`inspectActivity` 报告 `unknown`（daemon 没有
  prompt/前台作业探测，声称 idle 会让 host 回收用户仍在用的终端）；同时补上
  `SubprocessHandle.control` 属性（本 provider 不提供该通道，属性必须存在）。
- 回归测试：resize 在活 PTY 上成功、`inspectActivity()` 返回 unknown、`control` 属性存在。
- 说明：这一轮是**真实浏览器 E2E**（headless Chrome + 真实登录 dex）逐个暴露出来的：
  v0.1.93 先报 zsh、v0.1.94 修掉 shell 发现后终端能创建，但 attach 时暴露 resize 缺失。
  本版后浏览器里新建终端可正常输入并执行命令。

## v0.1.94（预览）

`v0.1.94` 相对 `v0.1.93`：修复**新建终端报 `executable not found in PATH: zsh`**。
无依赖/DSH 基线变化。

### 修复：缺失的 shell 候选被当成硬错误

- 官方 terminal controller 用 `shellCandidates`（默认 `zsh,bash,fish,pwsh,powershell,cmd`）
  逐个调用 `resolveExecutable()` 发现可用 shell，并**只**跳过名字为
  `SubprocessExecutableNotFoundError` 的拒绝；其它错误整体抛出。平台的 daemon 对不存在的
  命令返回 `NOT_FOUND`，客户端包成 `DaemonError`，于是 zsh 未安装时整个终端创建失败。
- `subprocess-k8s` 现在把 daemon 的 `NOT_FOUND` 翻译成官方
  `SubprocessExecutableNotFoundError`（带 cause），shell 发现因此会跳过 zsh/fish/pwsh，
  只列出镜像里真实存在的 shell。
- 回归测试：`resolveExecutable('zsh')` 必须以官方 not-found 错误拒绝。
- live 验证：真实浏览器登录 → 新建终端 → 创建 PTY 并执行命令（见部署记录）。

## v0.1.93（预览）

`v0.1.93` 相对 `v0.1.92`：修复**新建终端仍然失败**（`sandbox daemon unreachable: fetch failed`）。
无依赖/DSH 基线变化。

### 修复：新建终端在 shell 解析阶段就打到 loopback daemon

- 官方 terminal controller 的启动顺序是：`terminalEnvironment()` 取默认 shell →
  `resolveExecutable('/bin/sh')` 校验 → 最后才解析 terminal 的 cwd。`resolveExecutable` 的
  seam 没有 cwd，v0.1.92 的实现对不含工作区前缀的路径直接回落 `WS_DAEMON_ENDPOINT`（控制面
  loopback `127.0.0.1:4390`），所以每次新建终端都在 shell 解析阶段失败——v0.1.92 的
  `terminalEnvironment` 修复只走通了第一步。
- 平台现在提供**默认工作区**解析：`workspaceEndpointResolver.resolveDefault()` 先取「最新一个
  位于工作区内的持久会话」的 cwd 对应工作区，其次取已在运行的工作区（不额外唤醒）；平台没有任何
  工作区时保持历史静态端点行为。`subprocess-k8s` 用它路由：
  1. 无 cwd 的 `resolveExecutable`（shell 查找）；
  2. cwd 不在任何工作区内的 `spawn` / `spawnTerminal`（例如工作区根 `/workspaces`），并把
     cwd 重写到默认工作区路径后再交给 daemon。
- 回归测试：wire 默认工作区选择（最新会话 / 运行中 / 无）、cwd-less `resolveExecutable` 必须
  走默认工作区、workspace-root 的 terminal 必须被重写并在真实 daemon 上跑出 PTY 输出。
- live 升级后用**真实 workspace pod daemon** 复刻 controller 调用序列验证：`terminalEnvironment`
  → `resolveExecutable('/bin/sh')` → `spawnTerminal(cwd=/workspaces)`；v0.1.92 上第二步即
  `fetch failed`，v0.1.93 全链路成功。

## v0.1.92（预览）

`v0.1.92` 是 0.2.1 线的稳定性热修复，包含两个 0.2.1 回归修复与子路径发布（P2）的测试/文档。
无依赖/DSH 基线变化。**原 v0.1.91 tag 未产出制品（发布流程取消，内容并入本版）**，不要引用
v0.1.91 的镜像/包。

### 修复：工作区一直停在「正在唤醒」

- **ensure 失败后丢掉重试**：`WorkspaceLifecycleManager` 的 `ensure` 在 catch 里同步 dispatch
  `pod-lost`，而 `ensureInflight` 要到 `finally` 才清除——重试路径看到自己的 inflight 标记后
  直接返回，工作区于是永久停在 `waking`（live 升级时实测：第一个 ensure 与正在终止的旧 pod
  竞争拿到 404，随后重试被吞）。
- **`waking` 状态接受 attach / session-created / ensure-requested 重试**：执行 pod 可能已被
  直连路径（fs / subprocess / `/workspaces/api/ensure` 的 `runtime.ensure`）拉起，而状态机
  没收到 `pod-ready`；下一次 attach（打开工作区、任何 fs/subprocess 操作都会触发）会重新跑
  ensure，adopt 现有 pod → `waitReady` → `pod-ready`，自行恢复。
- 回归测试：failed-ensure-retry（第一次 404、重试必须发生且最终 `running`）、
  `waking + user-attach` / `waking + session-created` → ensure。
- 建议所有 0.2.1 线部署（v0.1.89+）升级到 `v0.1.92`（含 v0.1.91 的终端修复）。

### 修复：新建终端报 `subprocess.terminalEnvironment is not a function`

- 0.2.1 给官方 `SubprocessRuntime` 抽象 seam 增加了 `terminalEnvironment()`（官方
  `dsh-api-terminal-controller` 在未配置 shell 时调用它取平台/默认 shell），而平台自带的
  `@visecy/dsh-subprocess-k8s` 只实现了 0.2.0 的成员，于是点「新建终端」在运行时崩溃
  （v0.1.89+ 都受影响；v0.1.87 的 0.2.0 线上没有这个调用）。
- 现按 seam 实现：pod 执行世界报告 `{ platform: 'posix', defaultShell: '/bin/sh' }`；
  `defaultShell` 仍会被官方 controller 通过同一 provider 的 `resolveExecutable()` 在 pod 内
  校验，daemon 镜像没有 `/bin/sh` 时会在分配 PTY 之前报错。
- 补 seam 契约回归测试（方法存在 + facts + pre-abort 拒绝）。**已知流程缺口**：插件包的
  `build-pkg.mjs` 用 esbuild（不做 typecheck），这类「官方抽象类新增成员」漏实现只会在运行时
  暴露；本次先以测试钉住，后续应给 CI 加 typecheck 闸门。
- 建议所有 v0.1.89 / v0.1.90 的部署升级到 `v0.1.91`（终端功能在 0.2.1 线上不可用）。

### 子路径发布（P2）

- P2 本身**不含平台生产逻辑**：P1 已让 identity-bridge 接受带前缀的 root 并从官方 advertised
  URL 派生 handoff；P2 只补代理语义的测试与 JSDoc、新增本地前缀剥离代理 e2e
  `scripts/smoke-subpath.mjs`，并把部署契约写进文档。
- 部署契约（由部署仓 chart 实现）：反向代理必须在应用之前剥掉前缀（官方 token exchange 只认
  `/`）；`/` 与裸 `/<prefix>` 必须 301 到带尾斜杠的 `<root>/`；`--redirect-url` 变为
  `<root>/oauth2/callback`；sidecar cookie 加 `--cookie-path=/<prefix>/`。v1 只支持单段前缀，
  且同一 host 仍只能有一个 DSH 实例（DSH cookie 是 authority 作用域 + `Path=/`）。
- `README.md`「已知限制」与 `docs/architecture.md` 的路由描述同步；操作步骤见部署仓
  `docs/deployment.md` §4.4；Istio 路径有真实集群 e2e，nginx-ingress 路径只有渲染断言。

## v0.1.90（预览）

`v0.1.90` 相对 `v0.1.89` 的内容：把官方 advertised URL 变成部署对外 URL 的单一真值。

- **对外 URL 单一真值（P1）**：identity-bridge 的 launch-token handoff 根现在优先取官方
  advertised URL（0.2.1 `--public-url` → `web-runtime.publicUrl` →
  `ctx.webApp.getAdvertisedUrl()`）。显式 `publicOrigin` 仍是覆盖项，并且现在接受
  `scheme://host[:port][/prefix/]`（为子路径发布铺路）；与监听地址相同的 loopback fallback
  会被忽略（保留反向代理感知的请求 origin），不在 connection `trustedHosts` 中的 advertised
  authority 会告警一次并回落到请求 origin，launch token 不会离开受信任拓扑。
- 部署 chart 把同一来源作为 `dsh web --public-url` 传入（`DSH_PUBLIC_ORIGIN` 显式覆盖仍兼容），
  从而消除 chart 与 identity-bridge 两套 origin 配置的漂移；对应部署仓 `v0.1.90` chart 已发布。

## v0.1.89（预览）

`v0.1.89` 相对 `v0.1.88` 的内容。**预览版，不面向生产**；明确的限制见 README「已知限制」。
本轮把 DSH 基线从 `0.2.0-rc.2` 升到 `0.2.1-rc.2`（npm `latest`），并把四个版本真值、
profile 补丁层、vendored 测试夹具与文档一起对齐。

### DSH 基线升级

- **四个真值同步到 `0.2.1-rc.2`**：`pnpm-lock.yaml`、各 `packages/*/package.json` 的
  `@deepseek-ai/dsh-*` 精确依赖、`docker/dsh-web-platform.Dockerfile` 的 `ARG DSH_VERSION`、
  `.github/workflows/release.yml` 的 `DSH_VERSION` build-arg；`scripts/check-dsh-version.mjs`
  断言一致。`scripts/harness-profile.sh` 的默认版本、profile 里工作区 daemon 镜像的
  `WS_IMAGE` 兜底值（`v0.1.89`）与 README/CONTRIBUTING/SECURITY 的版本陈述同步更新。
- **`@deepseek-ai/cordis` 依赖从 `^4.0.4` 提到 `^4.0.5`**：0.2.1 的官方包把 cordis 作为
  `~4.0.5` peer，继续解析到 4.0.4 会留下 unmet peer（`pnpm peers check` 现在干净）。
  cordis 是宿主的单例服务容器，多个副本会破坏插件服务解析，所以这个 pin 跟着官方走。
- **profile 补丁层校正**（`docker/profiles/*.cordis.patch.yml`）：按 0.2.0-rc.2 → 0.2.1-rc.2
  两个 `--dump-default-config` 的实测行差重写注释与 restatement。`web-runtime` 的官方 config
  集合新增 `publicUrl`、移除 `trustedHosts`；Host 栅栏整体移到 `connection` 行，且其注入的服务名
  从 0.2.0 的 `webRuntime` 变为 `webStartup`——不跟着改会让该行永久 pending、`trustedHosts`
  为空，反向代理入口的 `/api` 请求会被 Host/Origin 栅栏拒绝。
- 新增的 `schedule` / `ui-schedule`（官方自动化/提醒）保持默认启用：它们经
  `ctx.storageDomain` 持久化（`storage-domain` restatement 已把该 backend 接到 PostgreSQL），
  执行的是普通会话，不需要平台改造。
- **identity-bridge 按 0.2.1 API 复核，无需改代码**：`serveStatic` 签名未变，
  `authorizeIndex` / `authenticatedUrl` / `requestRejection` / `ConnectionIndexResponse` 都在
  （`authorizeIndex` 只多了一个可选 `secure` 参数），浏览器端仍读
  `__DSH_TRANSPORT__.ownsHost`。两个 smoke 在 0.2.1 上全绿。
- **smoke 脚本适配 0.2.1 的 client 条件导出**：`@deepseek-ai/dsh-client-connection` 从单一
  `lib/client.js` 拆成 `lib/client.browser.js` / `lib/client.node.js`；两个 smoke 现在按包
  `exports["./client"]` 的 `browser` 条件解析要检查的源码，而不是硬编码文件名。

### 工作区注册表语义（vendored 夹具 0.2.1-rc.2）

- 测试夹具 `packages/workspace-k8s/tests/vendor/dsh-workspace/` 整体重新 vendored 到
  `0.2.1-rc.2`（`npm pack` 的完整字节），peer 树按新 manifest 重新 materialize。
- **官方语义变化**：`sessionIds` 的候选过滤从 `host.sessionPath(id) === record.path` 改为
  `host.candidateMatches(id, path)`；存储 header 的 cwd 是全限定路径、解析失败为 `ENOENT` 的
  会话现在进入 `missingSessionPaths`、**仍算作候选成员**（保持可见，不会被下一次写入剪除）。
  `attachSession` 的 durable-membership 短路顺序不变。`@deepseek-ai/dsh-invariants` 随上游
  “移除 runtime invariant 插件与 `./invariant` 导出”一起消失，夹具 peer 清单同步删除。
- 影响：控制面先于 `/workspaces/<id>` 锚点启动的生产场景，从「会话被隐藏、下一次写入剪除」
  变为「被容忍」；原先断言「已认领但被索引隐藏」的用例改为断言新的容忍语义（不写、不剪除）。
  `rebind` 仍是非 ENOENT 隐藏场景的修复路径。

### 0.2.1 语义对齐（升级后按上游审计补）

- **凭据优先级跟到 0.2.1（stored-first）**：`platform-domain` 的 `ctx.credentials` 原先复刻的是
  0.2.0 语义——环境层覆盖 store，且被环境“遮挡”的 `set`/`unset` 直接拒绝。0.2.1 反过来了：
  已保存的凭据优先，进程环境与 `.env` 降为 fallback，`describe` 一律 `writable: true`，也不再
  有 shadow 拒绝。实现、类文档与 `tests/credentials.spec.ts` 一起翻转；否则 pod 环境里一个
  `DEEPSEEK_API_KEY` 会让 Models 页保存的 key 被静默忽略。
- **两个新行的决定**：`working-directory` 的部署 fallback 显式 restate 为 `/workspaces`（镜像
  没有 `WORKDIR`，否则控制面上的 `process.cwd()` 是 `/`，落在 fs-k8s/subprocess-k8s 的
  `/workspaces` 执行根之外）；`harness-dev-context` 关闭（它把控制面的“实现 checkout / Web GUI
  URL”注入每个会话的模型上下文，对在 workspace pod 里执行的 agent 是误导）。两个 profile 都
  同步（headless 只有前者）。
- **跨仓后续（部署 chart）**：0.2.1 新增 `--public-url`；本仓已把 `web-runtime.publicUrl` 转发为
  `ctx.webStartup.publicUrl`。部署 chart 需要把 `DSH_PUBLIC_ORIGIN` 同时传给
  `dsh web --public-url`，否则 `DSH_WEB_URL` 与运行时上下文仍是 loopback；这一项不在本仓内。

### 验证

- `pnpm install --frozen-lockfile`、`pnpm -r build`、`pnpm -r test` 全绿；提交的
  `packages/*/dist|lib` 与源码一致（`git diff --exit-code`）。
- `bash scripts/harness-profile.sh … 0.2.1-rc.2` 搭出与镜像同构的 web/headless profile；
  两个 `--dump-config` stderr 为空（无 `patch: entry "…" not found`），
  `check-plugin-imports`、`check-loopback-bind` 通过。
- `scripts/smoke-zero-patch.mjs` 与 `scripts/smoke-official-integration.mjs` 在 0.2.1-rc.2 上
  全绿（认证路径零编译产物补丁、零 webserver fork）。
- `node scripts/check-dsh-version.mjs`、`node scripts/check-package-manifests.mjs` 通过；
  `pnpm peers check` 无未满足 peer。
- 升级后按上游审计补的两处（`platform-domain` 凭据 stored-first、`working-directory` /
  `harness-dev-context` 行决策）另跑：`packages/platform-domain` vitest 20/20，web+headless
  `--dump-config` 仍 stderr 为空，生效行分别出现 `defaultDirectory: /workspaces` 与
  `harness-dev-context: disabled`，提交的 `dist` 可重复构建。
- 发布前由独立（fresh-context）验证者跑了两轮：第一轮全量 PASS；第二轮在审计补丁
  （`fb1e96a`、`3fb38bf`）之后复核版本真值、构建/测试、全新 harness 的 dump-config 与两个
  smoke，仍为 PASS。

## v0.1.88（预览）

`v0.1.88` 相对 `v0.1.87` 的内容。**预览版，不面向生产**；明确的限制见 README「已知限制」。
本轮的目标是让预览版第一次发布前，仓库自身的版本真值、CI 与文档都不再自相矛盾。

### 发布就绪修正（相对 `v0.1.87`）

- **版本真值统一**：README 兼容性矩阵、各包 `@deepseek-ai/dsh-*` 精确依赖、
  `docker/dsh-web-platform.Dockerfile` 的 `ARG DSH_VERSION`、`.github/workflows/release.yml`
  的 build-arg 现在都指向 `0.2.0-rc.2`，并由 `scripts/check-dsh-version.mjs` 在 CI 与发布流程中
  断言一致（此前四处各写各的，还留着指向旧版本的排除列表）。
- **部署文档与 chart 重写**：部署仓的 `docs/deployment.md` 重写为从零开始的快速开始
  （命名空间、数据库连接串 Secret、IdP 回调与两个 Secret、安装、验证、升级/回滚、备份、
  故障排查、已知限制）；控制面 chart 现在把全部 `WS_*` 运行时开关接到工作区 Pod
  （此前部分 knob 只有 values.yaml 没有出口），并支持可配置的 `imagePullSecrets`
  与工作区 Pod 的 `seccompProfile: RuntimeDefault`。
- **新增检查脚本**：`scripts/check-package-manifests.mjs`（按发布方式 `pnpm pack`，断言
  `main` / `types` / `exports` 承诺的文件真的在 tarball 里）与 `scripts/check-dsh-version.mjs`
  （DSH 版本只有一处真值）。
- **新增 main 分支 CI**：`.github/workflows/ci.yml` 在 `push: main` 与 PR 上跑安装 / 构建 /
  测试 / 提交产物一致性 / manifest 检查 / DSH 版本检查 / 两个包的 typecheck，并单独跑
  auth smoke（装 pin 的 `dsh` CLI、重建 harness profile、跑零补丁与官方集成两个冒烟）。
  此前唯一的 workflow 只在 `v*` tag 上运行。
- **公共目录清理**：内部流程文档（`.superpowers/`、`docs/superpowers/`）从公开树中移除，
  只保留面向使用者的 `docs/architecture.md` 与 `design/` 设计文档。
- **npm 元数据修正**：各包补上 `license: MIT`，并删除指向并不存在的 `dist/index.d.ts` 的
  `types` 字段（构建只产出 `dist/index.js`，esbuild 不做类型声明）。

## v0.1.87 及更早

- `v0.1.88` 是 `v0.1.89` 之前最后一个 tag，也是此前部署文档与 chart 默认 pin 的版本。
- `v0.1.80` – `v0.1.88` 面向 DSH `0.2.0-rc.2`；`v0.1.2` – `v0.1.79` 面向 `0.1.5-rc.1` 及更早，
  不再回归验证，也不提供逐版本说明。
- 这一区间的历史条目请以 `git log`、tag 的 diff 与 GitHub Releases 为准。
