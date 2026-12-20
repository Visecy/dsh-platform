import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FilesService, FilesError } from '../src/files.ts'
import type { WriteOutcome } from '../src/protocol.ts'

let root: string
let svc: FilesService

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.tmp-files-'))
  svc = new FilesService(root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

describe('FilesService', () => {
  it('write + read round-trips text and binary', async () => {
    const p = '/hello.txt'
    const out = await svc.write(p, enc('hello world'))
    expect(out.operation).toBe('create')
    expect(dec(await svc.read(p))).toBe('hello world')

    const bin = new Uint8Array([0, 1, 2, 255, 254])
    await svc.write('/bin.dat', bin)
    expect(Array.from(await svc.read('/bin.dat'))).toEqual(Array.from(bin))
  })

  // The window is the bound, not the file: DSH 0.1.5's fs seam adds
  // `readByteRange` on exactly these semantics, and the provider maps them
  // onto /files/read {offset, maxBytes}.
  it('read windows are bounded and legal past EOF', async () => {
    await svc.write('/win.txt', enc('0123456789'))
    expect(dec(await svc.read('/win.txt', { offset: 2, maxBytes: 4 }))).toBe('2345')
    expect(dec(await svc.read('/win.txt', { offset: 8, maxBytes: 100 }))).toBe('89')
    expect((await svc.read('/win.txt', { offset: 10, maxBytes: 5 })).byteLength).toBe(0)
    expect((await svc.read('/win.txt', { offset: 999, maxBytes: 5 })).byteLength).toBe(0)
    expect((await svc.read('/win.txt', { offset: 0, maxBytes: 0 })).byteLength).toBe(0)
  })

  it('read of a directory rejects NOT_REGULAR_FILE', async () => {
    await svc.mkdir('/adir')
    await expect(svc.read('/adir')).rejects.toMatchObject({ code: 'NOT_REGULAR_FILE' })
  })

  it('list returns entries in stable name order', async () => {
    for (const name of ['zeta.txt', 'alpha.txt', 'mid.txt']) await svc.write('/sorted/' + name, enc('x'))
    const entries = await svc.list('/sorted')
    expect(entries.map((e) => e.name)).toEqual(['alpha.txt', 'mid.txt', 'zeta.txt'])
  })

  it('createIfAbsent refuses existing paths', async () => {
    await svc.write('/a.txt', enc('x'))
    await expect(svc.write('/a.txt', enc('y'), { kind: 'createIfAbsent' }))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS' })
  })

  it('replaceIfVersion accepts matching version and rejects stale', async () => {
    const first = await svc.write('/v.txt', enc('v1'))
    const stale = first.version
    const second = await svc.write('/v.txt', enc('v2'), { kind: 'replaceIfVersion', version: stale })
    expect(second.operation).toBe('replace')
    expect(second.version).not.toBe(stale)
    expect(dec(await svc.read('/v.txt'))).toBe('v2')

    await expect(svc.write('/v.txt', enc('v3'), { kind: 'replaceIfVersion', version: stale }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  })

  it('read of missing file reports NOT_FOUND', async () => {
    await expect(svc.read('/nope.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('list/mkdir/info/remove/rename work', async () => {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'f.txt'), 'x')
    await svc.mkdir('/sub2', { recursive: true })

    const entries = await svc.list('/')
    expect(entries.some((e) => e.name === 'sub')).toBe(true)
    expect(entries.some((e) => e.name === 'sub2')).toBe(true)

    const info = await svc.info('/sub/f.txt')
    expect(info?.type).toBe('file')
    expect(info?.size).toBe(1)

    await svc.rename('/sub/f.txt', '/sub/g.txt')
    expect(dec(await svc.read('/sub/g.txt'))).toBe('x')
    await expect(svc.read('/sub/f.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' })

    await svc.remove('/sub/g.txt')
    await expect(svc.read('/sub/g.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('rejects path traversal outside root', async () => {
    await expect(svc.read('/../etc/passwd')).rejects.toMatchObject({ code: 'OUT_OF_ROOT' })
    await expect(svc.write('/a/../../b', enc('x'))).rejects.toMatchObject({ code: 'OUT_OF_ROOT' })
  })

  it('serializes concurrent writes to the same path (per-target lock)', async () => {
    const results = await Promise.allSettled([
      svc.write('/c.txt', enc('a'), { kind: 'createIfAbsent' }),
      svc.write('/c.txt', enc('b'), { kind: 'createIfAbsent' }),
    ])
    const created = results.filter(
      (r): r is PromiseFulfilledResult<WriteOutcome> => r.status === 'fulfilled' && r.value.operation === 'create',
    )
    expect(created).toHaveLength(1)
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'ALREADY_EXISTS' })
    const content = dec(await svc.read('/c.txt'))
    expect(['a', 'b']).toContain(content)
  })

  it('version changes after writes and reflects content', async () => {
    const v1 = await svc.write('/s.txt', enc('one'))
    const info1 = await svc.info('/s.txt')
    expect(info1?.size).toBe(3)
    const v2 = await svc.write('/s.txt', enc('two'), { kind: 'replaceIfVersion', version: v1.version })
    expect(v2.version).not.toBe(v1.version)
  })

  it('deleteFile enforces version, rejects directories/missing, and returns LF basis', async () => {
    const w = await svc.write('/del.txt', enc('line1\r\nline2\r\n'))
    await expect(svc.deleteFile('/del.txt', { expectedVersion: 'stale' }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    const out = await svc.deleteFile('/del.txt', { expectedVersion: w.version })
    expect(out.before).toBe('line1\nline2\n')
    await expect(svc.read('/del.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(svc.deleteFile('/del.txt')).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })

    await svc.mkdir('/del-dir')
    await expect(svc.deleteFile('/del-dir')).rejects.toMatchObject({ code: 'NOT_REGULAR_FILE' })

    const bin = await svc.write('/del.bin', new Uint8Array([0, 1, 2, 3]))
    const binOut = await svc.deleteFile('/del.bin', { expectedVersion: bin.version })
    expect(binOut.before).toBeNull()
  })

  it('moveFile publishes destination, removes source, enforces guards, and rejects same target', async () => {
    const src = await svc.write('/src.txt', enc('hello\r\nworld\r\n'))
    await expect(svc.moveFile('/src.txt', '/src.txt')).rejects.toMatchObject({ code: 'SAME_TARGET' })
    await expect(svc.moveFile('/src.txt', '/dst.txt', { expectedSourceVersion: 'bad' }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' })

    const moved = await svc.moveFile('/src.txt', '/nested/dst.txt', {
      expectedSourceVersion: src.version,
      expectedDestination: { kind: 'createIfAbsent' },
      content: enc('patched\r\nworld\r\n'),
    })
    expect(moved.sourceDeleted).toBe(true)
    expect(moved.sourceBefore).toBe('hello\nworld\n')
    expect(moved.destination.operation).toBe('create')
    expect(moved.destination.before).toBeNull()
    expect(dec(await svc.read('/nested/dst.txt'))).toBe('patched\r\nworld\r\n')
    await expect(svc.read('/src.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Destination createIfAbsent refuses existing target without removing source
    const src2 = await svc.write('/src2.txt', enc('keep'))
    await expect(svc.moveFile('/src2.txt', '/nested/dst.txt', {
      expectedSourceVersion: src2.version,
      expectedDestination: { kind: 'createIfAbsent' },
    })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' })
    expect(dec(await svc.read('/src2.txt'))).toBe('keep')

    // Destination replaceIfVersion succeeds with current version and captures destination before
    const dstInfo = await svc.info('/nested/dst.txt')
    const replaced = await svc.moveFile('/src2.txt', '/nested/dst.txt', {
      expectedSourceVersion: src2.version,
      expectedDestination: { kind: 'replaceIfVersion', version: dstInfo!.version! },
    })
    expect(replaced.sourceDeleted).toBe(true)
    expect(replaced.destination.operation).toBe('replace')
    expect(replaced.destination.before).toBe('patched\nworld\n')
    expect(dec(await svc.read('/nested/dst.txt'))).toBe('keep')
  })

  it('moveFile handles opposite concurrent moves without deadlock', async () => {
    await svc.write('/a.txt', enc('A'))
    await svc.write('/b.txt', enc('B'))
    const results = await Promise.allSettled([
      svc.moveFile('/a.txt', '/b.txt'),
      svc.moveFile('/b.txt', '/a.txt'),
    ])
    // Both serialize cleanly in lexical lock order; neither deadlocks.
    expect(results.every((r) => r.status === 'fulfilled' || r.status === 'rejected')).toBe(true)
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true)
  })
})
