/**
 * dsh-fs-k8s: ctx.fs provider routing file operations to a workspace pod's
 * sandbox daemon. Paths translate host workspace id <-> pod /workspace.
 *
 * Routing: each call resolves the daemon endpoint from the target's workspace
 * id via the resolver (typically workspace-k8s's workspaceEndpointResolver:
 * ensure + getEndpoint), so concurrent sessions on different workspaces reach
 * their own pod. Without a resolver, the static daemonEndpoint is used.
 */
import { posix } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  FileSystem,
  FsError,
  FsTargetKey,
  FsVersion,
  type FsDeleteOutcome,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsErrorCode,
  type FsInfo,
  type FsMoveOutcome,
  type FsPathInfo,
  type FsTarget,
  type FsWriteBytesOutcome,
  type FsWriteIntent,
  type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { DaemonFilesClient, DaemonError, type DaemonWriteIntent } from './client.ts'
import { PathTranslator } from './translate.ts'

export const name = '@visecy/dsh-fs-k8s'

export interface Config {
  /** Workspace pod daemon base URL (used when no resolver is configured). */
  daemonEndpoint: string
  /** Host-side workspace identifier root, e.g. /workspaces/<id>. */
  hostRoot: string
  /** Pod-side workspace root. Default '/workspaces' so host and pod paths match. */
  podRoot?: string
  /** Per-call endpoint resolution by workspace id (ensure + getEndpoint). */
  resolveEndpoint?: (workspaceId: string) => Promise<string> | string
  /**
   * Poll interval (ms) for `watch`. Watching is implemented as a cheap
   * `files/info` poll (type/size/mtime), not as an inotify subscription: the
   * bytes live in a per-workspace pod, so the control plane has nothing local
   * to subscribe to. Default 1000.
   */
  watchIntervalMs?: number
  /**
   * Ceiling (ms) the watch interval backs off to while polls keep failing.
   * Default 30000. A watcher that is polling a dead daemon must get quieter,
   * not busier.
   */
  watchMaxIntervalMs?: number
}

/**
 * The `workspaceEndpointResolver` service this provider consumes, read
 * structurally (this package depends on no other platform package, and a
 * static-endpoint composition supplies neither member).
 *
 * `WorkspaceEndpointResolver` in `@visecy/dsh-workspace-k8s` is the contract's
 * home: `resolve` wakes a registered workspace (and refuses to materialize one
 * that no record describes), `isWorkspace` answers membership alone, without
 * provisioning and without throwing.
 */
interface WorkspaceEndpointService {
  resolve?: (workspaceId: string) => Promise<string> | string
  /** Fail-open membership test for a first path segment under the host root. */
  isWorkspace?: (workspaceId: string) => Promise<boolean> | boolean
}

const BINARY_SAMPLE = 8192
const DEFAULT_MAX_BASIS_BYTES = 10 * 1024 * 1024

function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, BINARY_SAMPLE))
    return true
  } catch {
    return false
  }
}

function decodeStrictText(bytes: Uint8Array, verb: string, displayPath: string): string {
  if (bytes.includes(0)) {
    throw new FsError(`cannot ${verb} "${displayPath}": binary file`, 'FS_NOT_TEXT')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (cause) {
    throw new FsError(`cannot ${verb} "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause })
  }
}

function normalizeLf(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

function crlfOf(raw: string): boolean {
  const sample = raw.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  return crlf > sample.split('\n').length - 1 - crlf
}

function restoreLineEndings(content: string, crlf: boolean): string {
  return crlf ? normalizeLf(content).split('\n').join('\r\n') : content
}

function toDaemonIntent(expected: FsWriteIntent | undefined): DaemonWriteIntent | undefined {
  if (expected === undefined) return undefined
  return expected.kind === 'createIfAbsent'
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: expected.version }
}

function daemonCodeToFsCode(code: string): FsErrorCode {
  switch (code) {
    case 'NOT_FOUND':
      return 'FS_NOT_FOUND'
    case 'ALREADY_EXISTS':
      return 'FS_NOT_OBSERVED'
    case 'VERSION_CONFLICT':
      return 'FS_STALE_VERSION'
    case 'OUT_OF_ROOT':
    case 'PERMISSION_DENIED':
      return 'FS_PERMISSION_DENIED'
    case 'NOT_DIRECTORY':
      return 'FS_NOT_DIRECTORY'
    case 'NOT_REGULAR_FILE':
      return 'FS_NOT_REGULAR_FILE'
    case 'SAME_TARGET':
      return 'FS_SAME_TARGET'
    default:
      return 'FS_IO_ERROR'
  }
}

export class FsK8s extends FileSystem {
  private client: DaemonFilesClient
  private translate: PathTranslator
  private resolver: ((workspaceId: string) => Promise<string> | string) | undefined
  private watchIntervalMs: number
  private watchMaxIntervalMs: number
  /**
   * Paths already reported as outside every workspace. One line per path per
   * process: a file view probing several such paths is one condition, not one
   * line per operation (the same rule `degradedWatches` applies).
   */
  private reportedOutside = new Set<string>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.client = new DaemonFilesClient(config.daemonEndpoint)
    this.translate = new PathTranslator(config.hostRoot, config.podRoot ?? '/workspaces')
    this.resolver = config.resolveEndpoint
    this.watchIntervalMs = Math.max(1, Math.trunc(config.watchIntervalMs ?? 1000))
    this.watchMaxIntervalMs = Math.max(this.watchIntervalMs, Math.trunc(config.watchMaxIntervalMs ?? 30_000))
  }

  /** Attach the per-workspace resolver (from workspace-k8s wiring). */
  attachResolver(resolver: (workspaceId: string) => Promise<string> | string): void {
    this.resolver = resolver
  }

  private podPathOf(target: FsTarget): string {
    // targetKey encodes the pod path: dsh-k8s:<podPath>
    return target.targetKey.slice('dsh-k8s:'.length)
  }

  /** The workspace id from a host path like /workspaces/<id>/... */
  private workspaceOf(displayPath: string): string | undefined {
    const root = this.translate.hostRoot
    if (!displayPath.startsWith(root + '/')) return undefined
    const rest = displayPath.slice(root.length + 1)
    const seg = rest.split('/')[0]
    return seg === '' ? undefined : seg
  }

  /**
   * The pod-side path of the workspace directory a target belongs to
   * (`<podRoot>/<workspaceId>` — the PVC mount, which is also the daemon's
   * root), or undefined when the target is not inside a platform workspace
   * (a static-endpoint composition, or a path outside hostRoot).
   */
  private podWorkspaceRoot(target: FsTarget): string | undefined {
    const workspaceId = this.workspaceOf(target.displayPath)
    if (workspaceId === undefined) return undefined
    const base = this.translate.podRoot.endsWith('/')
      ? this.translate.podRoot.slice(0, -1)
      : this.translate.podRoot
    return `${base}/${workspaceId}`
  }

  /**
   * The path the DAEMON's file API expects, which is NOT the pod path.
   *
   * A workspace pod mounts its PVC at `/workspaces/<id>` and runs the daemon
   * with `DAEMON_ROOT=/workspaces/<id>`, so the daemon's file root IS the
   * workspace directory: `FilesService.confine()` resolves `join(root, path)`,
   * making `/` the daemon's own root and `/name` a direct child. Handing it the
   * pod path (`/workspaces/<id>/name`) would address
   * `<root>/workspaces/<id>/name` — a path that does not exist — which is how
   * every stat/read/list in the file view turned into "not found" while the
   * pod's own shell saw a full directory.
   *
   * `processPath`/`fileUrl` deliberately keep reporting the POD path: that one
   * is a real path in the pod and is what the subprocess provider uses as a
   * cwd.
   */
  private daemonPathOf(target: FsTarget): string {
    const podPath = this.podPathOf(target)
    const root = this.podWorkspaceRoot(target)
    if (root === undefined || root === '/') return podPath
    if (podPath === root) return '/'
    if (podPath.startsWith(root + '/')) return podPath.slice(root.length)
    // Not the deployed layout (a caller-built target, a static endpoint): pass
    // the path through unchanged rather than inventing a root it does not have.
    return podPath
  }

  /** The inverse of {@link daemonPathOf}: a daemon-reported path -> pod path. */
  private podPathForDaemon(daemonPath: string, target: FsTarget): string {
    const root = this.podWorkspaceRoot(target)
    if (root === undefined || root === '/') return daemonPath
    if (daemonPath === '' || daemonPath === '/') return root
    return daemonPath.startsWith('/') ? root + daemonPath : `${root}/${daemonPath}`
  }

  /**
   * Resolve the daemon endpoint for one target.
   *
   * The workspace id is the first path segment under the host root, so this is
   * also where "is this path even a workspace?" is decided — see the fence in
   * the body.
   */
  private async endpointFor(target: FsTarget): Promise<string> {
    const service = this.ctx.get('workspaceEndpointResolver') as WorkspaceEndpointService | undefined
    const resolver = this.resolver ?? service?.resolve
    if (resolver === undefined) return this.client.defaultEndpoint
    const ws = this.workspaceOf(target.displayPath)
    if (ws === undefined) return this.client.defaultEndpoint
    // A workspace id is just the FIRST path segment under the host root, so a
    // path that names no workspace — `.git` beside the anchors, a directory an
    // agent created, anything under a session whose cwd is the root — must not
    // be routed to a pod, and resolving it must never create one. The resolver
    // refuses that creation case (correctly: `ensure` would raise a PVC and a
    // pod for an id nobody registered), but its refusal is a platform-level
    // failure, and a path beside the anchors is not an error the caller can act
    // on. So the provider asks the membership question first and answers in its
    // own terms: one precise line, no ensure, no pod, and the session goes on.
    //
    // Fail-open, exactly like the fence: only a POSITIVE "no such workspace"
    // degrades, and a question that cannot be answered (an implementation that
    // throws, a composition with no bridge at all) proceeds as it did before
    // the fence existed.
    if (service?.isWorkspace !== undefined) {
      const known = await Promise.resolve(service.isWorkspace(ws)).catch(() => true)
      if (!known) throw this.outsideEveryWorkspace(target.displayPath, ws)
    }
    return resolver(ws)
  }

  /**
   * The degradation for a path whose first segment is not a registered
   * workspace.
   *
   * Why the operation is refused rather than served locally: the control plane
   * is not a file world. Its `/workspaces` is an emptyDir of realpath anchors
   * (`management.create` and the reconciler `mkdir` them), no workspace PVC is
   * ever mounted on it, and with `WS_DAEMON_ENDPOINT` unset the static
   * fallback (`http://127.0.0.1:4390`) has no listener — so serving these paths
   * from here would present an empty, disconnected tree as if it were the
   * user's files and swallow writes into a volume no pod can read. One precise
   * line is the honest answer, and it costs the session nothing.
   */
  private outsideEveryWorkspace(displayPath: string, workspaceId: string): FsError {
    const root = this.translate.hostRoot
    this.reportOutside(
      displayPath,
      `${displayPath} is outside every workspace of this platform `
      + `('${workspaceId}' is not registered under ${root})`,
    )
    return new FsError(
      `${displayPath} is not inside a workspace of this platform: no workspace named '${workspaceId}' is registered under ${root}, `
      + `so no pod or volume was created for it and the control plane keeps no copy of that path; `
      + `use a path under ${root}/<workspace-id>`,
      'FS_NOT_FOUND',
    )
  }

  /**
   * The degradation for a host path that is not even under the host root.
   *
   * `translate.toPod` refuses such a path with `path escapes workspace root:
   * <path>` — an assertion about the HOST path space, written for the control
   * plane's benefit and not a caller-facing answer. `resolve` used to forward
   * that text as `FS_PERMISSION_DENIED`, and one official caller treats that as
   * fatal on EVERY message: `@deepseek-ai/dsh-agent-instructions` finds the
   * project root by walking UP from the session cwd to `/`, probing
   * `<dir>/.git` at each step, and only `FS_NOT_FOUND` means "no marker here"
   * (`lib/index.js:410` `isMissingProviderPathError`, `:451` `existsAsMarker`
   * whose non-missing arm at `:458` rethrows, `:480` `findProjectRoot`). The
   * walk always ends at `/` (`dirname('/') === '/'`), so the last probe of any
   * session with no `.git` in its ancestry is `/.git` — and the turn died there
   * with
   *
   *   path escapes workspace root: /.git
   *
   * even though the session's cwd was a healthy `/workspaces/agents`
   * (`t_sessions.f_cwd` on the live cluster) and the fence had already answered
   * `/workspaces/.git` with `FS_NOT_FOUND` (7b536ea).
   *
   * So this answers the way 7b536ea taught, and the same way that fence answers
   * `/workspaces/.git`: the path is not inside a workspace of this platform, so
   * nothing exists at it from the platform's point of view. `/` is not a
   * workspace, no pod or volume exists above the workspace anchors, the control
   * plane mounts no file world there (its `/workspaces` is an emptyDir of
   * realpath anchors, and no daemon listens on the static fallback), so there is
   * no copy of such a path to serve — "absent" is both the true answer and the
   * one the caller can act on. Refusing here rather than serving something keeps
   * the containment fence exactly where it was: no target is handed out, no
   * daemon call is made, no bytes move.
   */
  private outsideTheWorkspaceRoot(displayPath: string): FsError {
    const path = posix.normalize(displayPath)
    const root = this.translate.hostRoot
    this.reportOutside(path, `${path} is outside the workspace root ${root} of this platform and names no workspace`)
    return new FsError(
      `${path} is outside the workspace root ${root} of this platform, so it names no workspace: `
      + `no pod or volume exists for it and the control plane keeps no copy of that path; `
      + `use a path under ${root}/<workspace-id>`,
      'FS_NOT_FOUND',
    )
  }

  /**
   * One `logger.warn` per path per process for a path this platform cannot
   * serve: a file view probing several such paths is one condition, not one
   * line per operation (the same rule `degradedWatches` applies).
   */
  private reportOutside(path: string, headline: string): void {
    if (this.reportedOutside.has(path)) return
    this.reportedOutside.add(path)
    try {
      this.ctx.logger?.warn?.(`fs-k8s: ${headline}; no pod or volume was created for it`)
    } catch {
      // A broken log sink must not replace the caller's precise answer with a
      // logging failure.
    }
  }

  private asFsError(e: unknown): FsError {
    if (e instanceof FsError) return e
    if (e instanceof DaemonError) {
      return new FsError(e.message, daemonCodeToFsCode(e.code))
    }
    return new FsError((e as Error).message, 'FS_IO_ERROR')
  }

  private mapError(e: unknown): never {
    throw this.asFsError(e)
  }

  /** `path` is `hostRoot` itself or lies underneath it. */
  private withinRoot(path: string): boolean {
    const rel = posix.relative(this.translate.hostRoot, path)
    return rel === '' || (!rel.startsWith('..') && !posix.isAbsolute(rel))
  }

  /**
   * The base a RELATIVE path resolves against when the caller supplies no
   * `opts.cwd`.
   *
   * A relative path has no meaning without one, and refusing to answer is not
   * neutral: `@deepseek-ai/dsh-headless` boots with
   * `fs.processPath(await fs.resolve("."))` (`lib/index.js:315`) because it is
   * ASKING for the session cwd — it cannot supply one. Answering "no workspace
   * here" made this provider the reason the headless profile could not start
   * (R5: the plugin layer must work under any profile, even though this
   * deployment is not required to).
   *
   * So the provider defines the base, in this order:
   *
   *   1. the harness process's own working directory, when it lies inside the
   *      workspace root. That is what `.` means on every real filesystem (POSIX
   *      resolves a relative path against the process cwd), and it is the case
   *      that makes a dsh started INSIDE a workspace pod name that workspace
   *      rather than the anchors directory above it — host and pod paths are
   *      identical in this deployment (`hostRoot === podRoot === /workspaces`),
   *      so the process cwd is a path this provider's world can address.
   *   2. otherwise the workspace root itself: the one directory this provider
   *      always serves. The deployment already declares it the process world's
   *      start (the profile mounts `@deepseek-ai/dsh-bash-local` with
   *      `cwd: '/workspaces'`), it really exists — `management.create` and the
   *      reconciler mkdir the anchor directories — and it is the only answer a
   *      static-endpoint composition (no resolver, no session, no workspace id)
   *      can give without inventing a workspace that does not exist. A caller
   *      that then operates on it gets the same one-line, non-fatal membership
   *      answer as any other path beside the anchors (7b536ea), instead of a
   *      boot failure.
   */
  private defaultBase(): string {
    const root = this.translate.hostRoot
    let cwd: string
    try {
      cwd = posix.normalize(process.cwd())
    } catch {
      // A process whose cwd has been removed has no relative-path base to
      // offer; the workspace root is still one (and must not become a throw).
      return root
    }
    return this.withinRoot(cwd) ? cwd : root
  }

  override async resolve(path: string, opts?: { cwd?: string }): Promise<FsTarget> {
    // ABSOLUTE paths are literal — `/.git` keeps answering "absent" (534565e),
    // and an absolute path under the root keeps routing to its workspace.
    // RELATIVE paths take the caller's `opts.cwd` (the seam's documented base)
    // or, when the caller cannot supply one, the provider's own — see
    // `defaultBase`. `join` normalizes as well, so a returned displayPath never
    // carries a stray `/.` or `..` segment.
    const abs = posix.isAbsolute(path) ? path : posix.join(opts?.cwd ?? this.defaultBase(), path)
    let podPath: string
    try {
      podPath = this.translate.toPod(abs)
    } catch {
      // The fence's own text (`path escapes workspace root: …`) is an internal
      // assertion, not an answer a caller can act on — see
      // `outsideTheWorkspaceRoot`.
      throw this.outsideTheWorkspaceRoot(abs)
    }
    return {
      targetKey: FsTargetKey(`dsh-k8s:${podPath}`),
      displayPath: posix.normalize(abs),
    }
  }

  override processPath(target: FsTarget): string {
    return this.podPathOf(target)
  }

  /**
   * DSH 0.1.2 adds this member to the fs seam: the harness asks whether an
   * absolute HOST path names the same file inside the execution world (image
   * attachments reach the model through it). A workspace pod is a separate
   * execution world — the PVC copy is not the host file — and no control-plane
   * directory is shared into the pod by default, so no host path ever maps.
   * Revisit when a real shared mount (e.g. an attachments volume bind-mounted
   * into workspace pods) is introduced.
   */
  override processPathFromHostPath(_hostPath: string): string | undefined {
    return undefined
  }

  override fileUrl(target: FsTarget): string {
    return 'file://' + this.podPathOf(target)
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const p = this.podPathOf(parent)
    const c = this.podPathOf(child)
    return c === p || c.startsWith(p.endsWith('/') ? p : p + '/')
  }

  /**
   * Target-shaped metadata: follows symbolic links (the seam's `stat`).
   */
  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    try {
      const info = await this.client.info(this.daemonPathOf(target), await this.endpointFor(target), { follow: true })
      if (info === undefined) return undefined
      return {
        version: FsVersion(info.version ?? `v-${info.modifiedTime ?? 0}-${info.size ?? 0}`),
        type: info.type === 'directory' ? 'directory' : info.type === 'file' ? 'file' : 'other',
        size: info.size,
      }
    } catch (e) {
      this.mapError(e)
    }
  }

  /**
   * Path-shaped metadata: does NOT follow symbolic links, so a consumer can
   * reject the path itself before any follow happens (the seam's `lstat`).
   * Previously this delegated to `stat`, which made the two members
   * indistinguishable and reported a symlink as `other`.
   */
  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const target = await this.resolve(path, opts)
    try {
      const info = await this.client.info(this.daemonPathOf(target), await this.endpointFor(target))
      if (info === undefined) return undefined
      return {
        version: FsVersion(info.version ?? `v-${info.modifiedTime ?? 0}-${info.size ?? 0}`),
        type: info.type === 'directory' ? 'directory' : info.type === 'file' ? 'file' : info.type === 'symlink' ? 'symlink' : 'other',
        size: info.size,
      }
    } catch (e) {
      this.mapError(e)
    }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    try {
      const bytes = await this.client.read(this.daemonPathOf(target), undefined, await this.endpointFor(target))
      if (!isText(bytes)) throw new FsError('binary or invalid UTF-8', 'FS_NOT_TEXT')
      return new TextDecoder('utf-8').decode(bytes)
    } catch (e) {
      this.mapError(e)
    }
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const text = await this.readText(target, signal)
    return {
      async *[Symbol.asyncIterator]() {
        yield text
      },
    }
  }

  /**
   * DSH 0.1.2 member: whole-file raw read with an inclusive `maxBytes` cap.
   * Implemented as a bounded window read of `maxBytes + 1` bytes so the cap is
   * enforced on the BYTES ACTUALLY READ rather than on a prior `info()` size —
   * a file that grows between the stat and the read now fails with
   * `FS_TOO_LARGE` instead of being silently truncated.
   */
  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const bytes = await this.readByteRange(target, { offset: 0, length: maxBytes + 1 }, signal)
    if (bytes.byteLength > maxBytes) {
      throw new FsError(`file exceeds ${maxBytes} bytes`, 'FS_TOO_LARGE')
    }
    return bytes
  }

  /**
   * DSH 0.1.5 member: one byte window of the regular file. The window is the
   * bound, not the file — the daemon performs a positional read so a large file
   * is never buffered whole, and an offset at or past EOF legitimately returns
   * an empty result (no `info()` pre-check: it would both race and reject that
   * legal empty window).
   */
  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    try {
      const endpoint = await this.endpointFor(target)
      return await this.client.read(this.daemonPathOf(target), { offset: range.offset, maxBytes: range.length }, endpoint)
    } catch (e) {
      this.mapError(e)
    }
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    try {
      const endpoint = await this.endpointFor(target)
      const entries = await this.client.list(this.daemonPathOf(target), endpoint)
      const out: FsDirEntry[] = []
      for (const e of entries) {
        const daemonPath = e.path.startsWith('/') ? e.path : this.daemonPathOf(target) + '/' + e.path
        const podPath = this.podPathForDaemon(daemonPath, target)
        const childTarget: FsTarget = { targetKey: FsTargetKey(`dsh-k8s:${podPath}`), displayPath: this.translate.toHost(podPath) }
        out.push({
          name: e.name,
          type: e.type === 'directory' ? 'directory' : e.type === 'file' ? 'file' : 'other',
          target: childTarget,
          size: e.size,
        })
      }
      return out
    } catch (e) {
      this.mapError(e)
    }
  }

  /**
   * The observed signature of one target: everything a poll can compare
   * cheaply. The daemon reports a content hash for regular files, but hashing
   * a large file on every tick is exactly the cost a poll must avoid, so the
   * signature is type + size + mtime (a directory has no size, and its mtime
   * moves when a direct entry is added, removed or renamed).
   */
  private async sample(daemonPath: string, endpoint: string): Promise<string | undefined> {
    const info = await this.client.info(daemonPath, endpoint, { follow: true })
    if (info === undefined) return undefined
    return `${info.type}:${info.size ?? ''}:${info.modifiedTime ?? ''}`
  }

  /**
   * The degradations already reported, keyed by target. The file view opens a
   * watcher per visible directory and re-opens them as the user navigates, so
   * "the daemon cannot report changes" is one condition per path per process,
   * not one line per attempt — and it must never repeat per poll either.
   */
  private degradedWatches = new Set<string>()

  /** Report one inert watcher, once per target, through the platform logger. */
  private reportWatchDegraded(target: FsTarget, error: unknown): void {
    if (this.degradedWatches.has(target.targetKey)) return
    this.degradedWatches.add(target.targetKey)
    const detail = error instanceof Error ? error.message : String(error)
    try {
      this.ctx.logger?.warn?.(
        `fs-k8s: live refresh unavailable for ${target.displayPath}: the sandbox daemon cannot report file changes (${detail}); listing and reading still work`,
      )
    } catch {
      // A broken log sink must not turn degradation into a file-view failure —
      // that is the very outcome this path exists to prevent.
    }
  }

  /**
   * DSH 0.2 member: observe one file, or a directory's direct entries, in the
   * workspace pod.
   *
   * The provider has no local inode to watch — the bytes live in a per-pod PVC
   * behind the daemon — so observation is a `files/info` poll of the daemon.
   * The contract is the seam's, not the implementation's:
   *
   *   - the promise resolves only once observation is ACTIVE (the first sample
   *     has been taken), and the returned close is asynchronous;
   *   - an absent target is a legal thing to observe (creation is a change);
   *   - `changed()` reports an observed-state move, `changed(error)` reports a
   *     failed poll — it must never surface as an unhandled rejection;
   *   - after `close()` resolves, no callback ever runs again and no timer is
   *     left behind (the timer is unref'd so a watcher never holds the process
   *     open either);
   *   - a signal aborted before initialization rejects instead of resolving;
   *   - a daemon that cannot answer the initial poll produces an INERT watcher,
   *     not a rejection (see below).
   *
   * Poll failures after initialization back off exponentially (base
   * `watchIntervalMs`, ceiling `watchMaxIntervalMs`) and are reported on every
   * failed poll, so the caller learns the watcher is blind rather than sitting
   * on a dead subscription. Once a poll succeeds again the interval resets to
   * the base.
   *
   * Initialization failure is deliberately NOT a rejection. The official
   * caller (`dsh-api-workspace-files`' change feed) wraps this call in a
   * try/catch and turns any throw into `workspace-file/watch-unsupported`,
   * which fails the file view's mount — so rejecting here costs the user the
   * WHOLE file view (listing, reading, everything) over what is only lost live
   * refresh. A daemon that cannot report change (an older sandbox-daemon image
   * whose `files/info` contract differs, a pod that is still starting up)
   * therefore degrades: the promise resolves with a watcher that never fires,
   * and the degradation is reported once through the platform logger, which
   * the stdout sink (`@visecy/dsh-logging-stdout`) puts in the pod log.
   * Genuinely invalid input — an aborted signal — still rejects.
   */
  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    signal.throwIfAborted()
    const daemonPath = this.daemonPathOf(target)
    let endpoint: string
    let last: string | undefined
    try {
      endpoint = await this.endpointFor(target)
      last = await this.sample(daemonPath, endpoint)
    } catch (e) {
      // An abort during initialization is the caller withdrawing the request,
      // not a daemon fault: that stays a rejection.
      signal.throwIfAborted()
      this.reportWatchDegraded(target, e)
      // Nothing was scheduled and nothing was handed to `changed`, so closing
      // an inert watcher is a no-op.
      return async (): Promise<void> => {}
    }
    // Initialization ends here: from this point on the watcher owns a timer and
    // the caller owns the returned close.
    signal.throwIfAborted()

    const base = this.watchIntervalMs
    const max = this.watchMaxIntervalMs
    let interval = base
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const stop = (): void => {
      if (closed) return
      closed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => { stop() }
    signal.addEventListener('abort', onAbort, { once: true })

    /** A consumer callback must not be able to kill the poll loop. */
    const notify = (error?: Error): void => {
      try {
        changed(error)
      } catch {
        // the consumer's failure is its own; observation continues
      }
    }

    const schedule = (ms: number): void => {
      if (closed) return
      timer = setTimeout(() => { void tick() }, ms)
      // A watcher must never keep a process (or a vitest worker) alive.
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }

    const tick = async (): Promise<void> => {
      if (closed) return
      let next: string | undefined
      try {
        next = await this.sample(daemonPath, endpoint)
      } catch (e) {
        if (closed) return
        interval = Math.min(interval * 2, max)
        notify(this.asFsError(e))
        schedule(interval)
        return
      }
      if (closed) return
      if (next !== last) {
        last = next
        interval = base
        notify()
      } else if (interval !== base) {
        interval = base
      }
      schedule(interval)
    }

    schedule(base)
    return async (): Promise<void> => { stop() }
  }

  override async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsWriteOutcome> {
    if (signal?.aborted) throw new FsError('write aborted', 'FS_ABORTED')
    try {
      const daemonPath = this.daemonPathOf(target)
      const endpoint = await this.endpointFor(target)
      let before: string | null = null
      try {
        const info = await this.client.info(daemonPath, endpoint, { follow: true })
        if (info !== undefined && info.type === 'file' && (info.size ?? 0) < DEFAULT_MAX_BASIS_BYTES) {
          const bytes = await this.client.read(daemonPath, undefined, endpoint)
          if (isText(bytes)) before = normalizeLf(new TextDecoder('utf-8').decode(bytes))
        }
      } catch {
        // absent
      }
      const outcome = await this.client.write(
        daemonPath,
        new TextEncoder().encode(content),
        toDaemonIntent(expected),
        endpoint,
      )
      return {
        operation: outcome.operation === 'create' ? 'create' : 'update',
        version: FsVersion(outcome.version),
        before: outcome.operation === 'create' ? null : before,
        after: normalizeLf(content),
      }
    } catch (e) {
      this.mapError(e)
    }
  }

  override async writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsWriteBytesOutcome> {
    if (signal?.aborted) throw new FsError('write aborted', 'FS_ABORTED')
    try {
      const daemonPath = this.daemonPathOf(target)
      const endpoint = await this.endpointFor(target)
      const outcome = await this.client.write(daemonPath, data, toDaemonIntent(expected), endpoint)
      return {
        operation: outcome.operation === 'create' ? 'create' : 'update',
        version: FsVersion(outcome.version),
      }
    } catch (e) {
      this.mapError(e)
    }
  }

  override async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsEditOutcome> {
    if (signal?.aborted) throw new FsError('edit aborted', 'FS_ABORTED')
    try {
      const daemonPath = this.daemonPathOf(target)
      const endpoint = await this.endpointFor(target)
      const info = await this.client.info(daemonPath, endpoint, { follow: true })
      if (info === undefined) {
        if (expected !== undefined) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
        throw new FsError('no such file', 'FS_EDIT_NOT_FOUND')
      }
      if (info.type !== 'file') {
        throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const currentVersion = FsVersion(info.version ?? `v-${info.modifiedTime ?? 0}-${info.size ?? 0}`)
      if (expected !== undefined && currentVersion !== expected.version) {
        throw new FsError('stale version', 'FS_STALE_VERSION')
      }
      const bytes = await this.client.read(daemonPath, undefined, endpoint)
      const raw = decodeStrictText(bytes, 'edit', target.displayPath)
      const crlf = crlfOf(raw)
      const current = normalizeLf(raw)
      const oldString = normalizeLf(edit.oldString)
      const newString = normalizeLf(edit.newString)
      let next: string
      if (edit.replaceAll) {
        if (!current.includes(oldString)) throw new FsError('pattern not found', 'FS_EDIT_NOT_FOUND')
        next = current.split(oldString).join(newString)
      } else {
        const idx = current.indexOf(oldString)
        if (idx === -1) throw new FsError('pattern not found', 'FS_EDIT_NOT_FOUND')
        const second = current.indexOf(oldString, idx + oldString.length)
        if (second !== -1) throw new FsError('ambiguous edit', 'FS_AMBIGUOUS_EDIT')
        next = current.slice(0, idx) + newString + current.slice(idx + oldString.length)
      }
      const outcome = await this.client.write(
        daemonPath,
        new TextEncoder().encode(restoreLineEndings(next, crlf)),
        { kind: 'replaceIfVersion', version: currentVersion },
        endpoint,
      )
      return { version: FsVersion(outcome.version), before: current, after: next }
    } catch (e) {
      this.mapError(e)
    }
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome> {
    if (signal?.aborted) throw new FsError('patch aborted', 'FS_ABORTED')
    try {
      const daemonPath = this.daemonPathOf(target)
      const endpoint = await this.endpointFor(target)
      const info = await this.client.info(daemonPath, endpoint, { follow: true })
      if (info === undefined) {
        throw new FsError(`cannot patch "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (info.type !== 'file') {
        throw new FsError(`cannot patch "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const currentVersion = FsVersion(info.version ?? `v-${info.modifiedTime ?? 0}-${info.size ?? 0}`)
      if (expected !== undefined && currentVersion !== expected.version) {
        throw new FsError(`cannot patch "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const bytes = await this.client.read(daemonPath, undefined, endpoint)
      const raw = decodeStrictText(bytes, 'patch', target.displayPath)
      const crlf = crlfOf(raw)
      const before = normalizeLf(raw)
      const patched = applyHunks(before, hunks)
      if (!patched.ok) {
        throw new FsError(
          `cannot patch "${target.displayPath}": hunk at patch line ${patched.failure.hunkLineNumber} (${patched.failure.stage}) does not match`,
          'FS_PATCH_MISMATCH',
        )
      }
      if (signal?.aborted) throw new FsError('patch aborted', 'FS_ABORTED')
      const outcome = await this.client.write(
        daemonPath,
        new TextEncoder().encode(restoreLineEndings(patched.after, crlf)),
        { kind: 'replaceIfVersion', version: currentVersion },
        endpoint,
      )
      return {
        version: FsVersion(outcome.version),
        before,
        after: patched.after,
      }
    } catch (e) {
      this.mapError(e)
    }
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsDeleteOutcome> {
    if (signal?.aborted) throw new FsError('delete aborted', 'FS_ABORTED')
    try {
      const daemonPath = this.daemonPathOf(target)
      const endpoint = await this.endpointFor(target)
      return await this.client.deleteFile(daemonPath, {
        expectedVersion: expected?.version,
        maxBasisBytes: DEFAULT_MAX_BASIS_BYTES,
      }, endpoint)
    } catch (e) {
      this.mapError(e)
    }
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: FsVersion }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsMoveOutcome> {
    if (signal?.aborted) throw new FsError('move aborted', 'FS_ABORTED')
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    try {
      const srcEndpoint = await this.endpointFor(source)
      const dstEndpoint = await this.endpointFor(destination)
      const srcDaemonPath = this.daemonPathOf(source)
      const dstDaemonPath = this.daemonPathOf(destination)

      const srcInfo = await this.client.info(srcDaemonPath, srcEndpoint, { follow: true })
      if (srcInfo === undefined) {
        throw new FsError(`cannot move "${source.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (srcInfo.type !== 'file') {
        throw new FsError(`cannot move "${source.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const loadedVersion = FsVersion(srcInfo.version ?? `v-${srcInfo.modifiedTime ?? 0}-${srcInfo.size ?? 0}`)
      if (options.expectedSource !== undefined && loadedVersion !== options.expectedSource.version) {
        throw new FsError(`cannot move "${source.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }

      const rawBytes = await this.client.read(srcDaemonPath, undefined, srcEndpoint)
      const rawText = decodeStrictText(rawBytes, 'move', source.displayPath)
      const crlf = crlfOf(rawText)
      const before = normalizeLf(rawText)

      let after = before
      if (options.hunks !== undefined) {
        const patched = applyHunks(before, options.hunks)
        if (!patched.ok) {
          throw new FsError(
            `cannot patch "${source.displayPath}": hunk at patch line ${patched.failure.hunkLineNumber} (${patched.failure.stage}) does not match`,
            'FS_PATCH_MISMATCH',
          )
        }
        after = patched.after
      }

      if (signal?.aborted) throw new FsError('move aborted', 'FS_ABORTED')
      const storedBytes = new TextEncoder().encode(restoreLineEndings(after, crlf))

      if (srcEndpoint === dstEndpoint) {
        const moved = await this.client.moveFile(
          srcDaemonPath,
          dstDaemonPath,
          {
            expectedSourceVersion: loadedVersion,
            expectedDestination: toDaemonIntent(options.expectedDestination),
            content: storedBytes,
            maxBasisBytes: DEFAULT_MAX_BASIS_BYTES,
          },
          srcEndpoint,
        )
        const destOutcome: FsWriteOutcome = {
          operation: moved.destination.operation === 'create' ? 'create' : 'update',
          version: FsVersion(moved.destination.version),
          before: moved.destination.before,
          after,
        }
        if (moved.sourceDeleted) {
          return {
            sourceBefore: moved.sourceBefore,
            destination: destOutcome,
            sourceDeleted: true,
          }
        }
        return {
          sourceBefore: moved.sourceBefore,
          destination: destOutcome,
          sourceDeleted: false,
          sourceFailure: {
            code: daemonCodeToFsCode(moved.sourceFailure.code),
            message: moved.sourceFailure.message,
          },
        }
      }

      // Cross-workspace move across two distinct pod daemons: publish destination first, then remove source.
      let dstBefore: string | null = null
      try {
        const dstInfo = await this.client.info(dstDaemonPath, dstEndpoint, { follow: true })
        if (dstInfo !== undefined && dstInfo.type === 'file' && (dstInfo.size ?? 0) < DEFAULT_MAX_BASIS_BYTES && storedBytes.byteLength < DEFAULT_MAX_BASIS_BYTES) {
          const bytes = await this.client.read(dstDaemonPath, undefined, dstEndpoint)
          if (isText(bytes)) dstBefore = normalizeLf(new TextDecoder('utf-8').decode(bytes))
        }
      } catch {
        // absent
      }
      const written = await this.client.write(
        dstDaemonPath,
        storedBytes,
        toDaemonIntent(options.expectedDestination),
        dstEndpoint,
      )
      const destOutcome: FsWriteOutcome = {
        operation: written.operation === 'create' ? 'create' : 'update',
        version: FsVersion(written.version),
        before: written.operation === 'create' ? null : dstBefore,
        after,
      }
      const sourceBefore = Buffer.byteLength(before, 'utf8') < DEFAULT_MAX_BASIS_BYTES ? before : null
      try {
        await this.client.deleteFile(srcDaemonPath, { expectedVersion: loadedVersion, maxBasisBytes: 0 }, srcEndpoint)
        return {
          sourceBefore,
          destination: destOutcome,
          sourceDeleted: true,
        }
      } catch (deleteErr) {
        const fsErr = this.asFsError(deleteErr)
        return {
          sourceBefore,
          destination: destOutcome,
          sourceDeleted: false,
          sourceFailure: {
            code: fsErr.code,
            message: fsErr.message,
          },
        }
      }
    } catch (e) {
      this.mapError(e)
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  // FileSystem base constructor already registers under 'fs' (super(ctx, "fs"));
  // providing again would collide.
  new FsK8s(ctx, config)
}
