/**
 * FilesService: the sandbox filesystem under a fixed root.
 * Atomic writes (staging + rename), content-version tokens (sha256),
 * createIfAbsent (hard-link semantics) and replaceIfVersion (CAS) intents,
 * per-target and ordered multi-target serialization, and root confinement
 * (no traversal).
 */
import {
  createHash,
  randomBytes,
} from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename as fsRename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type {
  DeleteFileOptions,
  DeleteFileOutcome,
  DirEntry,
  EntryInfo,
  FileType,
  FilesApi,
  MoveFileOptions,
  MoveFileOutcome,
  WriteIntent,
  WriteOutcome,
} from './protocol.ts'

export type FilesErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'VERSION_CONFLICT'
  | 'OUT_OF_ROOT'
  | 'NOT_DIRECTORY'
  | 'NOT_REGULAR_FILE'
  | 'SAME_TARGET'
  | 'PERMISSION_DENIED'
  | 'IO_ERROR'

export class FilesError extends Error {
  code: FilesErrorCode
  constructor(code: FilesErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const DEFAULT_MAX_BASIS_BYTES = 10 * 1024 * 1024

/** Serialize mutations per canonical path, acquiring multi-key locks in lexical order to avoid deadlocks. */
class MutationLocks {
  private chains = new Map<string, Promise<void>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.runOrdered([key], fn)
  }

  runOrdered<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return fn()
      const prev = this.chains.get(key) ?? Promise.resolve()
      const run = prev.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.chains.set(key, tail)
      try {
        return await run
      } finally {
        if (this.chains.get(key) === tail) this.chains.delete(key)
      }
    }
    return acquire(0)
  }
}

function decodeBasis(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n')
  } catch {
    return null
  }
}

export class FilesService implements FilesApi {
  readonly root: string
  private locks = new MutationLocks()

  constructor(root: string) {
    this.root = resolve(root)
  }

  // ── path confinement ───────────────────────────────────────────────────

  /** Canonical in-root absolute path, or throws OUT_OF_ROOT. */
  private confine(path: string): string {
    const abs = resolve(join(this.root, path))
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new FilesError('OUT_OF_ROOT', `path escapes sandbox root: ${path}`)
    }
    return abs
  }

  // ── public API ─────────────────────────────────────────────────────────

  /**
   * Positional read: returns the bytes at `[offset, offset + maxBytes)`,
   * shorter at EOF, empty when `offset` is at or past the end. Bounded by the
   * WINDOW, never by the file — the daemon opens the file and reads directly
   * into a window-sized buffer, so a whole-file read is the only case that
   * allocates file-sized memory and an oversized window can never appear.
   * `maxBytes` omitted means "the whole file" (the provider's unbounded read
   * path); every seam-bounded caller passes an explicit window.
   */
  async read(path: string, opts?: { offset?: number; maxBytes?: number }): Promise<Uint8Array> {
    const abs = this.confine(path)
    const offset = Math.max(0, Math.trunc(opts?.offset ?? 0))
    const requested = opts?.maxBytes === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.trunc(opts.maxBytes))
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(abs, 'r')
      const info = await handle.stat()
      if (info.isDirectory()) throw new FilesError('NOT_REGULAR_FILE', `not a regular file: ${path}`)
      const want = Math.max(0, Math.min(info.size - offset, requested))
      if (want === 0) return new Uint8Array(0)
      const out = Buffer.allocUnsafe(want)
      let filled = 0
      while (filled < want) {
        const { bytesRead } = await handle.read(out, filled, want - filled, offset + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return new Uint8Array(out.subarray(0, filled))
    } catch (e) {
      if (e instanceof FilesError) throw e
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FilesError('NOT_FOUND', `no such file: ${path}`)
      }
      if ((e as NodeJS.ErrnoException).code === 'EISDIR') {
        throw new FilesError('NOT_REGULAR_FILE', `not a regular file: ${path}`)
      }
      throw new FilesError('IO_ERROR', String(e))
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  async write(path: string, content: Uint8Array, intent?: WriteIntent): Promise<WriteOutcome> {
    const key = this.confine(path)
    return this.locks.run(key, async () => {
      return this.publishLocked(key, path, content, intent)
    })
  }

  async list(path: string, opts?: { depth?: number }): Promise<DirEntry[]> {
    const abs = this.confine(path)
    let st: Awaited<ReturnType<typeof stat>>
    try {
      st = await stat(abs)
    } catch {
      throw new FilesError('NOT_FOUND', `no such directory: ${path}`)
    }
    if (!st.isDirectory()) throw new FilesError('NOT_DIRECTORY', `not a directory: ${path}`)
    const entries: DirEntry[] = []
    for (const name of await readdir(abs)) {
      const full = join(abs, name)
      const lst = await lstat(full)
      const type: FileType = lst.isDirectory() ? 'directory' : lst.isSymbolicLink() ? 'symlink' : lst.isFile() ? 'file' : 'other'
      entries.push({ name, type, path: join(path, name).replace(/\\/g, '/'), size: lst.isFile() ? lst.size : undefined })
    }
    // The seam promises a stable name order; readdir's order is filesystem-defined.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return entries
  }

  async mkdir(path: string, opts?: { recursive?: boolean }): Promise<boolean> {
    const abs = this.confine(path)
    try {
      await mkdir(abs, { recursive: opts?.recursive ?? false })
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw new FilesError('IO_ERROR', String(e))
    }
  }

  /**
   * Path metadata. `follow: true` resolves symbolic links (the dsh fs seam's
   * `stat`, target-shaped); the default inspects the path itself (the seam's
   * `lstat`, which lets a consumer reject the link before any follow).
   */
  async info(path: string, opts?: { follow?: boolean }): Promise<EntryInfo | undefined> {
    const abs = this.confine(path)
    const follow = opts?.follow === true
    let lst: Awaited<ReturnType<typeof lstat>>
    try {
      lst = follow ? await stat(abs) : await lstat(abs)
    } catch {
      return undefined
    }
    const type: FileType = lst.isDirectory() ? 'directory' : lst.isSymbolicLink() ? 'symlink' : lst.isFile() ? 'file' : 'other'
    let version: string | undefined
    if (lst.isFile()) {
      try {
        version = await this.versionOf(abs)
      } catch {
        // version token unavailable; leave undefined
      }
    }
    return {
      path,
      name: path.split('/').filter(Boolean).pop() ?? '/',
      type,
      size: lst.isFile() ? lst.size : undefined,
      mode: lst.mode & 0o777,
      modifiedTime: lst.mtimeMs,
      symlinkTarget: !follow && lst.isSymbolicLink() ? (await readlinkSafe(abs)) : undefined,
      version,
    }
  }

  async remove(path: string): Promise<void> {
    const abs = this.confine(path)
    try {
      await rm(abs, { recursive: true, force: false })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FilesError('NOT_FOUND', `no such path: ${path}`)
      }
      throw new FilesError('IO_ERROR', String(e))
    }
  }

  async rename(src: string, dst: string): Promise<void> {
    const absSrc = this.confine(src)
    const absDst = this.confine(dst)
    try {
      await fsRename(absSrc, absDst)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FilesError('NOT_FOUND', `no such path: ${src}`)
      }
      throw new FilesError('IO_ERROR', String(e))
    }
  }

  /**
   * Guarded single-file delete (DSH 0.3 `FileSystem.deleteFile` contract).
   * Missing or stale target rejects with `VERSION_CONFLICT` (`FS_STALE_VERSION`);
   * non-regular targets (directories, etc.) reject with `NOT_REGULAR_FILE`.
   */
  async deleteFile(path: string, opts?: DeleteFileOptions): Promise<DeleteFileOutcome> {
    const abs = this.confine(path)
    const maxBasisBytes = opts?.maxBasisBytes ?? DEFAULT_MAX_BASIS_BYTES
    return this.locks.run(abs, async () => {
      const st = await this.statOrNull(abs)
      if (st === null) {
        throw new FilesError('VERSION_CONFLICT', `cannot delete "${path}": file changed since it was read`)
      }
      if (!st.isFile()) {
        throw new FilesError('NOT_REGULAR_FILE', `cannot delete "${path}": not a regular file`)
      }
      if (opts?.expectedVersion !== undefined) {
        const current = await this.versionOf(abs)
        if (current !== opts.expectedVersion) {
          throw new FilesError('VERSION_CONFLICT', `cannot delete "${path}": file changed since it was read`)
        }
      }
      const before = await this.readBasis(abs, maxBasisBytes)
      try {
        await rm(abs)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'EACCES' || code === 'EPERM') {
          throw new FilesError('PERMISSION_DENIED', `cannot delete "${path}": ${(e as Error).message}`)
        }
        throw new FilesError('IO_ERROR', `cannot delete "${path}": ${(e as Error).message}`)
      }
      return { before }
    })
  }

  /**
   * Dual-locked guarded file move (DSH 0.3 `FileSystem.moveFile` contract).
   * Locks both source and destination in canonical lexical order, validates
   * both guards before modifying either path, publishes destination (preserving
   * source mode), then unlinks source. If source removal fails after destination
   * publication, the destination stays published and `sourceDeleted: false` is
   * returned with `sourceFailure`.
   */
  async moveFile(src: string, dst: string, opts?: MoveFileOptions): Promise<MoveFileOutcome> {
    const absSrc = this.confine(src)
    const absDst = this.confine(dst)
    if (absSrc === absDst) {
      throw new FilesError('SAME_TARGET', `cannot move "${src}" to itself`)
    }
    const maxBasisBytes = opts?.maxBasisBytes ?? DEFAULT_MAX_BASIS_BYTES
    return this.locks.runOrdered([absSrc, absDst], async () => {
      const srcStat = await this.statOrNull(absSrc)
      if (srcStat === null) {
        throw new FilesError('VERSION_CONFLICT', `cannot move "${src}": file changed since it was read`)
      }
      if (!srcStat.isFile()) {
        throw new FilesError('NOT_REGULAR_FILE', `cannot move "${src}": not a regular file`)
      }
      if (opts?.expectedSourceVersion !== undefined) {
        const currentSrc = await this.versionOf(absSrc)
        if (currentSrc !== opts.expectedSourceVersion) {
          throw new FilesError('VERSION_CONFLICT', `cannot move "${src}": file changed since it was read`)
        }
      }

      const dstStat = await this.statOrNull(absDst)
      if (dstStat !== null && !dstStat.isFile()) {
        throw new FilesError('NOT_REGULAR_FILE', `cannot write "${dst}": not a regular file`)
      }
      if (opts?.expectedDestination?.kind === 'createIfAbsent' && dstStat !== null) {
        throw new FilesError('ALREADY_EXISTS', `already exists: ${dst}`)
      }
      if (opts?.expectedDestination?.kind === 'replaceIfVersion') {
        if (dstStat === null) {
          throw new FilesError('VERSION_CONFLICT', `cannot write "${dst}": file no longer exists`)
        }
        const currentDst = await this.versionOf(absDst)
        if (currentDst !== opts.expectedDestination.version) {
          throw new FilesError('VERSION_CONFLICT', `stale version for ${dst}`)
        }
      }

      const sourceBefore = await this.readBasis(absSrc, maxBasisBytes)
      const payload = opts?.content !== undefined ? opts.content : new Uint8Array(await readFile(absSrc))
      const destBefore = dstStat !== null && payload.byteLength < maxBasisBytes
        ? await this.readBasis(absDst, maxBasisBytes)
        : null

      const outcome = await this.publishLocked(
        absDst,
        dst,
        payload,
        opts?.expectedDestination,
        srcStat.mode & 0o777,
      )
      const destination = {
        operation: outcome.operation === 'create' ? ('create' as const) : ('replace' as const),
        version: outcome.version,
        before: outcome.operation === 'create' ? null : destBefore,
      }

      try {
        await rm(absSrc)
        return {
          sourceBefore,
          destination,
          sourceDeleted: true,
        }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        const mapped: FilesErrorCode = code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'IO_ERROR'
        return {
          sourceBefore,
          destination,
          sourceDeleted: false,
          sourceFailure: {
            code: mapped,
            message: `cannot delete "${src}": ${(e as Error).message}`,
          },
        }
      }
    })
  }

  // ── internal helpers ───────────────────────────────────────────────────

  private async publishLocked(
    key: string,
    path: string,
    content: Uint8Array,
    intent?: WriteIntent,
    modeOverride?: number,
  ): Promise<WriteOutcome> {
    const existing = await this.statOrNull(key)
    if (existing !== null && !existing.isFile()) {
      throw new FilesError('NOT_REGULAR_FILE', `cannot write "${path}": not a regular file`)
    }
    if (intent?.kind === 'replaceIfVersion') {
      if (existing === null) {
        throw new FilesError('VERSION_CONFLICT', `cannot write "${path}": file no longer exists`)
      }
      const current = await this.versionOf(key)
      if (current !== intent.version) {
        throw new FilesError('VERSION_CONFLICT', `stale version for ${path}`)
      }
    } else if (intent?.kind === 'createIfAbsent' && existing !== null) {
      throw new FilesError('ALREADY_EXISTS', `already exists: ${path}`)
    }

    const mode = modeOverride ?? (existing !== null ? (existing.mode & 0o777) : 0o600)
    const staging = join(dirname(key), `.dsh-staging-${randomBytes(6).toString('hex')}`)
    try {
      await mkdir(dirname(key), { recursive: true })
      await writeFile(staging, content, { mode })

      if (intent?.kind === 'createIfAbsent') {
        try {
          await link(staging, key) // atomic, fails if target exists
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new FilesError('ALREADY_EXISTS', `already exists: ${path}`)
          }
          throw e
        } finally {
          await rm(staging, { force: true }).catch(() => undefined)
        }
        return { operation: 'create', version: await this.versionOf(key) }
      }

      await fsRename(staging, key)
      return {
        operation: existing !== null ? 'replace' : 'create',
        version: await this.versionOf(key),
      }
    } catch (e) {
      await rm(staging, { force: true }).catch(() => undefined)
      if (e instanceof FilesError) throw e
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT') throw new FilesError('NOT_FOUND', `no such file: ${path}`)
      if (code === 'EACCES' || code === 'EPERM') throw new FilesError('PERMISSION_DENIED', `permission denied: ${path}`)
      throw new FilesError('IO_ERROR', String(e))
    }
  }

  private async statOrNull(abs: string): Promise<Stats | null> {
    try {
      return await stat(abs)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw e
    }
  }

  private async readBasis(abs: string, maxBasisBytes: number): Promise<string | null> {
    if (maxBasisBytes <= 0) return null
    try {
      const st = await stat(abs)
      if (!st.isFile() || st.size >= maxBasisBytes) return null
      const buf = await readFile(abs)
      if (buf.byteLength >= maxBasisBytes) return null
      return decodeBasis(buf)
    } catch {
      return null
    }
  }

  // ── version tokens ─────────────────────────────────────────────────────

  private async versionOf(abs: string): Promise<string> {
    const st = await stat(abs, { bigint: true })
    const rel = relative(this.root, abs)
    const hash = createHash('sha256')
    hash.update(rel)
    hash.update(String(st.ino))
    hash.update(String(st.size))
    hash.update(String(st.mode))
    hash.update(String(st.mtimeNs))
    hash.update(String(st.ctimeNs))
    return hash.digest('hex').slice(0, 16)
  }
}

async function readlinkSafe(abs: string): Promise<string | undefined> {
  const { readlink } = await import('node:fs/promises')
  try {
    return await readlink(abs)
  } catch {
    return undefined
  }
}
