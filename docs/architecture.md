# 架构（一页纸）

> 面向准备部署或阅读本仓的工程人员。深度设计见 [`../design/`](../design/) 与
> [`../docs/superpowers/specs/2026-12-21-dsh-0.3.0-architecture-upgrade-design.md`](superpowers/specs/2026-12-21-dsh-0.3.0-architecture-upgrade-design.md)；
> 部署步骤见配套仓库 `dsh-platform-deploy` 的 `docs/deployment.md`。

## 组件

```
浏览器 ── TLS ── Ingress / Istio gateway（按 host + 可选单段前缀路由；前缀必须由入口剥离）
  │
  └─ 控制面 Pod（无状态；emptyDir 的 DSH_HOME，无 PVC）
       ├─ oauth2-proxy sidecar :4180      ← Pod 唯一入口（Service 只暴露它）
       │    OIDC 会话（cookie store，无 Redis / DB）
       │    向上游注入 X-Forwarded-User / -Groups（已认证身份）
       └─ dsh web 127.0.0.1:3080          ← 只绑 loopback，Service 不指向它
            ├─ identity-bridge            0.3.0 原生 AuthenticationProvider + __DSH_TRANSPORT__
            │                             + __DSH_OIDC_USER__ / 侧边栏 OIDC 账号菜单与退出登录
            │                             + ctx.dshAuth（直接验证 sidecar 注入的身份头，无 DSH Cookie）
            ├─ workspace-k8s              工作区生命周期（ensure / sleep / delete / 状态面板 / 3 个 directoryFlow）
            ├─ fs-k8s / subprocess-k8s    把 ctx.fs（含 0.3.0 原子变更）/ ctx.subprocess 路由到工作区 Pod
            ├─ workspace-picker           ctx.directoryPicker → 工作区 PVC
            ├─ session-persistence-rdb    ctx.sessionPersistence → PostgreSQL（纯 v4 / 零拷贝 fork / zstd）
            ├─ storage-db / platform-domain / storage-domain → PostgreSQL（含 credentials / session-auto-resume）
            ├─ session-auto-resume        重启后从 PostgreSQL 恢复中断 turn（默认 policy: ask）
            └─ logging-stdout             Cordis 4.2 日志 → Pod stdout
  │
  └─ 工作区 Pod（每工作区一个，由 workspace-k8s 动态创建/回收）
       ├─ sandbox-daemon :4390           files（含原子 delete / 双锁 move）/ commands / pty（**无认证**）
       └─ PVC（ReadWriteOnce）挂到 /workspaces/<id>
```

数据面：会话与事件、`storage-domain` 单元（工作区记录、定时任务、auto-resume 标记）、平台凭据都在 PostgreSQL；
工作区**文件**只在工作区 PVC 里。控制面不持有任何工作区字节。

## 身份与信任模型

- 身份**只**来自认证代理注入的请求头（默认 `X-Forwarded-User` / `X-Forwarded-Groups` /
  `X-Forwarded-Email` / `X-Forwarded-Preferred-Username`，可在 `identity-bridge` 配置中改名；
  拒绝 `X-Auth-Request-*`）。
- 该信任是**拓扑性的**：DSH 进程绑 loopback、Pod 内没有第二个调用方、
  Service / Ingress 都不指向应用端口。所以「谁能连到这个端口」等于「谁能冒充任意用户」。
- `identity-bridge` 通过 DSH 0.3.0 原生 `ctx.connection.authentication.register(provider)` 接管认证，
  无用户头时 fail-closed 返回 `401`，有用户头时按用户 ID 复用 `{ kind: 'owner' }` Peer，不再签发
  launch token 或 DSH 浏览器 Cookie，从而解锁同 Host 多前缀共存；同时通过 `webserver/index-inject`
  按 Peer 注入 `__DSH_OIDC_USER__`，由 `./client` 挂载至 `sidebar.footer.action` 展示当前 OIDC 账号并提供退出登录（`/oauth2/sign_out`，子路径自动带前缀与回跳）。
- **租户级授权目前未实现**：`ctx.dshAuth` 已提供身份主体，但所有通过认证的用户仍共享同一份控制面状态，
  见 README「已知限制」。

## 工作区生命周期

`workspace-k8s` 是唯一的 lifecycle owner：

| 阶段 | 触发 | 动作 |
|---|---|---|
| provision | 首次 ensure / 从 sleep 唤醒 | 建 PVC（若无）+ 建 Pod + headless Service，等 Ready（上限 180s） |
| running | Pod Ready | 记录 Pod IP；控制面用 `http://<podIP>:4390` 调用 daemon（DNS 仅回退） |
| sleep | 空闲 `WS_IDLE_TIMEOUT_MS`（默认 5 分钟）且无遗留命令 | 删 Pod，保留 PVC |
| grace | 有遗留命令 | 延长到 `WS_GRACE_MS`（默认 3 小时）后强制回收 |
| deleted | 用户删除 | 删 Pod + Service + **PVC（数据随之删除）** |
| reconcile | 周期性 + 启动时 | 收敛漂移：孤儿 Pod、丢失的 PVC、镜像漂移后的回收 |

## 运行时配置（镜像 profile 读取的环境变量）

| 变量 | 默认 | 作用 |
|---|---|---|
| `WS_NAMESPACE` | 无（必填） | 工作区 Pod / PVC / Service 所在命名空间 |
| `WS_IMAGE` | 与平台 tag 对齐的 daemon 镜像 | 工作区执行镜像 |
| `WS_STORAGE_CLASS` | 空（集群默认） | 工作区 PVC 的 StorageClass |
| `WS_STORAGE_SIZE` | `2Gi` | 每个工作区 PVC 的容量 |
| `WS_RUNTIME_CLASS` | 空（集群默认） | 工作区 Pod 隔离运行时的 RuntimeClass（如 `gvisor` / `kata`） |
| `WS_IDLE_TIMEOUT_MS` | `300000` | 空闲多久进入 sleep |
| `WS_GRACE_MS` | `10800000` | 有遗留命令时的宽限上限 |
| `WS_RECONCILE_INTERVAL_MS` | `60000` | 周期性收敛间隔（0 关闭） |
| `WS_METRIC_INTERVAL_MS` | `15000` | metrics.k8s.io 采样间隔（需 metrics-server） |
| `WS_CPU_LIMIT` / `WS_MEM_LIMIT` | `2` / `2Gi` | 工作区 Pod 的 requests=limits |
| `WS_NETWORK_POLICY` | 未开启 | 设为 `1` 时为每个工作区建 NetworkPolicy 仅放行控制面访问 4390 |
| `WS_CONTROL_PLANE_POD_LABELS` | chart 默认标签 | 控制面 Pod 标签 JSON（开启 `WS_NETWORK_POLICY=1` 时生效） |
| `WS_DAEMON_ENDPOINT` | `http://127.0.0.1:4390` | 静态回退端点（仅在无 resolver 的组合里生效） |
| `DSH_TRUSTED_HOSTS` | 空 | 追加到官方 Host/Origin fence 的 authority 列表（逗号分隔，裸 `host[:port]`） |
| `DSH_AUTO_RESUME_POLICY` | `ask` | `@deepseek-ai/dsh-session-auto-resume` 重启恢复策略（`ask` / `resume` / `off`） |
| `DSH_LOG_LEVEL` | `warn` | 平台插件日志级别（`error` / `warn` / `info` / `debug`） |
| `DSH_PG_CONNECTION_STRING` | 无（必填） | PostgreSQL 连接串 |

工作区 Pod 侧：`DAEMON_ROOT`（默认 `/workspace`）、`DAEMON_PORT`（默认 `4390`）、
`DAEMON_RUNTIME_ROOT`（daemon 自身运行态，不得落在工作区内）、
`DAEMON_COMMAND_TIMEOUT_MS`（默认 3 小时）。

## 网络与安全边界（部署方必须自己补的部分）

1. **daemon 无认证**：`sandbox-daemon` 监听 `0.0.0.0:4390`，提供文件读写、命令执行与 PTY，
   没有任何凭据校验。平台可以按工作区创建一条 NetworkPolicy 把它围到控制面
   （`workspace.networkPolicy.enabled=true`；默认**关闭**，因为策略在不支持 NetworkPolicy 的
   CNI 上等于没有，而 selector 写错会让所有工作区不可达）。保持关闭时，需要部署方在命名空间上
   提供默认拒绝，并只放行控制面 Pod 到 4390。
2. **控制面必须能直连 Pod IP**：解析顺序是 Pod IP → `<id>-svc.<ns>.svc.cluster.local`。
   默认拒绝 egress、Istio STRICT mTLS 或集群外控制面都会让 fs / 命令 / PTY 全部不可用。
3. **不要发布应用端口**：见 README「部署硬前提」。
4. **TLS 终止在 Ingress / 网关**：sidecar 与应用之间是 Pod 内明文 loopback。

## 官方扩展点（升级 DSH 的复核清单）

| 扩展点 | 用途 |
|---|---|
| `ctx.connection.authentication.register(provider)` | 0.3.0 原生 `AuthenticationProvider`，以 sidecar 请求头取代 token/cookie 鉴权 |
| `webserver/index-inject`（`{kind:'global'}`） | 注入 `__DSH_TRANSPORT__`，让远端浏览器按 host 语义工作 |
| 客户端槽位 `main` / `sidebar.panellist` / `conversation.view` 与 3 个 `directoryFlow` 槽位 | 工作区状态面板、详情页与名称式新建对话框 |
| `ctx.fs` / `ctx.subprocess` / `ctx.directoryPicker` / `ctx.sessionPersistence` / `ctx.storageDomain` / `ctx.credentials` | 平台提供方的替换点 |
| profile patch 层（`docker/profiles/*.cordis.patch.yml`） | disable 官方本地执行与 token/remote-connection 行、重述 `web-runtime` / `connection` / `storage-domain` / `working-directory`、挂载 `session-auto-resume` |
