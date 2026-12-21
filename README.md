# dsh-platform

DeepSeek Harness 多用户平台——插件 monorepo（pnpm workspace）。

**状态：预览版（preview）**。当前 DSH 基线 `0.3.0-rc.4`（Node `^24.22.3 || >=26.13.1`）；发布物是控制面镜像
`ghcr.io/visecy/dsh-web-platform`（插件内置）、工作区 daemon 镜像
`ghcr.io/visecy/dsh-platform/dsh-sandbox-daemon` 与 npm 上的 `@visecy/dsh-*` 插件包。
预览版**不面向生产**：不支持多副本、多租户隔离、非 Kubernetes 部署等，先读
[已知限制](#已知限制预览版明确不支持)。

**架构**：方案 1（执行世界 seam）。会话 / agent loop / Web UI 在控制面宿主；执行
（fs / subprocess / PTY）经官方 seam 路由到「每工作区一个」的 k8s 执行 pod。
一页纸的组件与数据流见 [`docs/architecture.md`](docs/architecture.md)；完整设计见
[`design/`](design/)。

**部署**：控制面 chart、工作区运行时参考、IdP 配置样例与本地集群脚本在配套仓库
[`dsh-platform-deploy`](https://github.com/Visecy/dsh-platform-deploy)，运维步骤见该仓库的
`docs/deployment.md`。本仓 README 只讲插件与开发。

## 兼容性矩阵

平台按 tag 发布：镜像与插件版本都由 tag 决定，DSH 版本是**显式 pin**（不是 semver 范围）。

| 平台版本 | 目标 DSH | 说明 |
|---|---|---|
| `v0.2.0`（当前 `main`） | `0.3.0-rc.4`（npm `latest`） | 四处真值必须一致：`pnpm-lock.yaml`、各 `packages/*/package.json` 的 `@deepseek-ai/dsh-*` 依赖、`docker/dsh-web-platform.Dockerfile` 的 `DSH_VERSION`、`.github/workflows/release.yml` 的 build-args |
| `v0.1.89` – `v0.1.95` | `0.2.1-rc.2` | 历史版本，不再回归验证 |
| `v0.1.80` – `v0.1.88` | `0.2.0-rc.2` | 历史版本，不再回归验证 |

**升级 DSH 版本时**：先改上表四处真值，再跑 `pnpm typecheck` + `pnpm build` + `pnpm test` + 三个 smoke（见
[开发与验证](#开发与验证)），并逐条复核下面「与官方产物耦合的地方」。

**认证（DSH 0.3.0 原生 `AuthenticationProvider`）**：同 pod 的 oauth2-proxy sidecar 是唯一入口（chart 传 `--host 127.0.0.1`），
profile 禁用了官方 `authentication-token` 与 `remote-connection` 行。`@visecy/dsh-identity-bridge` 通过
0.3.0 原生扩展点 `ctx.connection.authentication.register(provider)` 接管认证，直接验证 sidecar 注入的
`X-Forwarded-User` / `X-Forwarded-Groups` 请求头，不再使用 launch token、DSH 浏览器 cookie 或 302/303 跳转握手；
同时通过 `webserver/index-inject` 注入 `__DSH_TRANSPORT__ = { ownsHost: true }`，并暴露 `ctx.dshAuth`。

因为不再签发 `Path=/` 的 DSH 会话 cookie，**同一域名下多个子路径（如 `/dsh-a/`、`/dsh-b/`）挂载多个 DSH 实例不再冲突**。
对外 URL 仍由 `dsh web --public-url` 统一告知（部署 chart 从 `oauth2Proxy.publicOrigin` 推导）。

### 部署硬前提（违反即等于没有认证）

身份**完全**来自请求头，所以下面三条是认证成立的前提，不是建议：

1. **不得发布应用端口**：没有 Service / Ingress / NodePort 指向 DSH 进程本身
   （`kubectl port-forward` 同样算直达）；
2. **只能经认证代理到达**：进程必须绑在 loopback——chart 传 `--host 127.0.0.1`，同 pod 的
   oauth2-proxy sidecar 是唯一调用方；官方 CLI 自己就拒绝 `--host 0.0.0.0`
   （`scripts/check-loopback-bind.mjs` 在 harness 里对这条做回归断言）；
3. **NetworkPolicy 兜底**：入口策略只放行预期来源。它是纵深防御，不是第 2 条的替代品——
   策略依赖 CNI 支持、peer 是 label selector（`replicaCount > 1` 时会放行兄弟副本）、
   而且根本不参与评估 loopback 流量。

**违反任一条的后果**：任何能连到这个端口的调用者，只要自己写 `X-Forwarded-User` /
`X-Forwarded-Groups` 就能冒充任意用户——上游身份头没有签名，唯一屏障是拓扑。

子路径是**代理约定**：部署可以把控制面挂到 `https://host/<prefix>/`，反向代理需要（a）在把请求交给本进程前剥掉前缀，
（b）把 `/` 与裸 `/<prefix>` 301 到带尾斜杠的 `<root>/`（前端资源是 `./` 相对引用），
（c）把 `oauth2Proxy.publicOrigin` 设为带前缀的 root（chart 会派生出 `--public-url`、
`--redirect-url` 与 sidecar 的 `--cookie-path`）。由于 0.3.0 原生 header 认证不签发 DSH cookie，
同一 host 上可以共存多个不同前缀的 DSH 实例（前提是各自 oauth2-proxy 的 `--cookie-name` / `--cookie-path` 相互隔离）。
详见部署仓 §4.4。

工作区执行 pod 的 daemon（files / commands / pty）**没有认证**。平台可以按工作区创建一条
NetworkPolicy 把它围到控制面（`workspace.networkPolicy.enabled=true`，**默认关闭**：只有支持
NetworkPolicy 的 CNI 会执行，selector 写错会让所有工作区不可达）。默认关闭时，必须由部署方在
命名空间上提供默认拒绝 / 显式放行，否则同集群任意 Pod 都能读写工作区文件并执行命令。
见 `docs/architecture.md` 与部署仓的 deployment 文档。

### 已知限制（预览版明确不支持）

| 场景 | 现状 |
|---|---|
| 非 Kubernetes 部署（单机 Docker / docker-compose） | ❌ 不支持：执行世界完全路由到工作区 Pod，profile 禁用了官方本地 fs / subprocess 行 |
| 控制面多副本（HA / 水平扩容） | ❌ 不支持：DSH 控制面仍为单活有状态宿主（in-memory SessionStore、生命周期状态与闲置回收在进程内），跨副本会互相冲突；但已接入 0.3.0 `@deepseek-ai/dsh-session-auto-resume`（默认 `policy: 'ask'`），重启后可从 PostgreSQL 恢复中断的 turn |
| 多租户隔离与授权 | ❌ 未实现：`ctx.dshAuth` 已从 sidecar 头提取身份但尚未接入租户级隔离。**所有通过认证的用户共享同一份控制面状态**（会话、工作区、模型凭据），且都能列出 / 休眠 / 删除彼此的工作区 |
| ARM64 / 多架构镜像 | ✅ release workflow 构建 `linux/amd64` + `linux/arm64` 双架构镜像 |
| air-gapped / 离线安装 | ❌ 未提供镜像搬运与离线清单 |
| `pod-security.kubernetes.io/enforce=restricted` 命名空间 | ✅ 控制面与工作区 Pod 都已 runAsNonRoot、丢弃全部 capability、设置 `seccompProfile: RuntimeDefault`（控制面容器另有 `readOnlyRootFilesystem`）；工作区 daemon 需要可写的 `/tmp` |
| 子路径发布（`https://host/dsh`） | ✅ 支持：需要**前缀剥离型**反向代理 + 把 `/` 与裸 `/<prefix>` 301 到 `<root>/`；0.3.0 原生 header 认证无 DSH cookie，支持同 host 多前缀共存。操作步骤见部署仓 `docs/deployment.md` §4.4 |
| 工作区共享存储（ReadWriteMany） | ❌ PVC 固定 `ReadWriteOnce` |
| 数据库 | ⚠️ PostgreSQL 必需：镜像 profile 写死 `type: postgres`；代码层存在 SQLite 后端，但镜像不提供该路径 |
| 控制面 ↔ 工作区网络 | ⚠️ 控制面必须能直连工作区 Pod IP 的 daemon 端口（4390）；默认拒绝 egress 的策略、Istio STRICT mTLS 或集群外控制面都会切断全部 fs / 命令 / PTY |

## 包清单

| 包 | 职责 | 状态 |
|---|---|---|
| sandbox-daemon | 工作区执行 pod 内 daemon（files / commands / pty，含 0.3.0 `/files/delete` 与双锁 `/files/move`） | 可用；镜像 `ghcr.io/visecy/dsh-platform/dsh-sandbox-daemon` |
| fs-k8s | `ctx.fs` 提供方（→ daemon，含 0.3.0 `writeBytes`/`patchText`/`deleteFile`/`moveFile`） | 可用；发布到 npm |
| subprocess-k8s | `ctx.subprocess` 提供方（→ daemon） | 可用；发布到 npm |
| workspace-k8s | 工作区生命周期状态机 + lifecycle owner + 官方槽位状态面板（覆盖全部 3 个 `directoryFlow` 槽位） | 可用；发布到 npm |
| workspace-picker | `ctx.directoryPicker` 的 k8s PVC 实现 | 可用；发布到 npm |
| identity-bridge | 0.3.0 原生 `AuthenticationProvider`（header 认证 + `__DSH_TRANSPORT__` + `ctx.dshAuth`） | 可用；镜像从本仓检出安装 |
| session-persistence-rdb | `ctx.sessionPersistence` 的 SQLite / PostgreSQL 后端（纯 v4、零拷贝 fork 共享前缀、Node 24 zstd 压缩） | 可用；镜像内置（私有包） |
| storage-db | `ctx.storage` 的 SQLite / PostgreSQL 后端（含 0.3.0 `deleteRecords` 与 `compatibleVersions`） | 可用；镜像内置（私有包） |
| platform-domain | 平台状态（工作区 / 设置 / 凭据）的 storage-domain 规格与持久化 `ctx.credentials` | 可用；镜像内置（私有包） |
| logging-stdout | Cordis 日志的 stdout sink（Cordis 4.2 `ctx[Context.root]`） | 可用；镜像内置（私有包） |

## 与官方产物耦合的地方（升级 DSH 时必须复核）

**全部路径零编译产物补丁、零 webserver fork**：镜像里的 `@deepseek-ai/*` 与 npm 发布的一致。

升级时仍需复核（跑 `pnpm typecheck` + `pnpm build` + `pnpm test` + 三个 smoke 即可发现变化）：

1. `identity-bridge`：`ctx.connection.authentication.register(provider)`（`AuthenticationProvider` 契约）、
   `webserver/index-inject` 的 `{ kind: 'global', name, value }` 行、以及浏览器端读取的
   `globalThis.__DSH_TRANSPORT__.ownsHost`。
2. `workspace-k8s` 客户端槽位：`main`（keyed）、`sidebar.panellist`（list）、`conversation.view`（list），
   以及三个 `directoryFlow` 槽位（`conversation.hero.workspace.directoryFlow`、`sidebar.workspaces.directoryFlow`、
   `workspace.picker.directoryFlow`）。
3. `docker/profiles/*.cordis.patch.yml` 里被 disable / 重述的官方行 id 与 config key：
   每个 patch 都必须在目标 DSH 版本的 `dsh --profile web --dump-default-config` 里仍然存在，
   否则 `patch: entry "…" not found` 只 warn 不报错。

## 开发与验证

```bash
pnpm install && pnpm typecheck && pnpm build && pnpm test

# 端到端配置验证：搭一个与镜像同构的临时 DSH home（profile bundles + 平台插件行）。
# 需要与本仓 DSH_VERSION 一致的 dsh CLI（当前 0.3.0-rc.4；镜像里装的就是它）。
bash scripts/harness-profile.sh /tmp/dsh-harness
DSH_HOME=/tmp/dsh-harness/home dsh --profile web --dump-config > /tmp/web.yml
DSH_HOME=/tmp/dsh-harness/home dsh --profile headless --dump-config > /tmp/headless.yml

# 零补丁冒烟：只装配【未打补丁】的官方 webserver + 官方 connection +
# identity-bridge，断言 401 fail-closed / 200 无 cookie 渲染 / __DSH_TRANSPORT__ /
# /api 策略 / x-forwarded-* 身份头 / 外国 Host 403。
node scripts/smoke-zero-patch.mjs --target /tmp/dsh-harness/home/profiles/web/node_modules

# 官方扩展点证据：原生 0.3.0 AuthenticationProvider + transport hook
node scripts/smoke-official-integration.mjs --target /tmp/dsh-harness/home/profiles/web/node_modules

# 子路径与同 Host 多前缀共存冒烟
node scripts/smoke-subpath.mjs --target /tmp/dsh-harness/home/profiles/web/node_modules --prefix /dsh
```

`--dump-config` 会解析 profile 的 bundle/patch 层并把每个 row 的最终配置打印出来；
未知 id / name 不匹配只会 warn，所以要确认 stderr 为空。

全 monorepo 10 个包均已纳入 `pnpm typecheck`（`tsc --noEmit`）CI 门禁；`pnpm -r test` 里 PostgreSQL
用例默认跳过（需要 `TEST_PG_URL`）。
