import { describe, expect, it, afterEach } from 'vitest'
import { DbStorageBackend, createDriver, type DbStorageBackend as BackendType } from '../src/index.ts'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { StorageError } from '@deepseek-ai/dsh-storage'

let backend: BackendType | undefined

afterEach(async () => {
  await backend?.close()
  backend = undefined
})

const descriptor: KvUnitDescriptor = {
  name: 'workspaces',
  version: 1,
  tables: ['workspaces', 'users'],
  hasGlobal: true,
}

describe('DbStorageBackend', () => {
  it('persists records and global through a sqlite unit', async () => {
    backend = new DbStorageBackend(createDriver({ type: 'sqlite', path: ':memory:' }))
    const unit = await backend.kv!.open(descriptor)

    await unit.putRecord('workspaces', 'ws-1', { name: 'alpha' })
    await unit.putRecord('users', 'user-1', { email: 'a@x' })
    await unit.setGlobal({ active: true })

    const all = await unit.loadAll()
    expect(all.tables.workspaces['ws-1']).toEqual({ name: 'alpha' })
    expect(all.tables.users['user-1']).toEqual({ email: 'a@x' })
    expect(all.global).toEqual({ active: true })

    await unit.deleteRecord('workspaces', 'ws-1')
    const afterDelete = await unit.loadAll()
    expect(afterDelete.tables.workspaces['ws-1']).toBeUndefined()
    expect(afterDelete.tables.users['user-1']).toEqual({ email: 'a@x' })
  })

  it('supports batch deleteRecords (idempotent, deduplicated, empty no-op)', async () => {
    backend = new DbStorageBackend(createDriver({ type: 'sqlite', path: ':memory:' }))
    const unit = await backend.kv!.open(descriptor)

    await unit.putRecord('workspaces', 'ws-1', { name: 'a' })
    await unit.putRecord('workspaces', 'ws-2', { name: 'b' })
    await unit.putRecord('workspaces', 'ws-3', { name: 'c' })

    await unit.deleteRecords('workspaces', [])
    expect(Object.keys((await unit.loadAll()).tables.workspaces)).toEqual(['ws-1', 'ws-2', 'ws-3'])

    await unit.deleteRecords('workspaces', ['ws-1', 'ws-3', 'ws-1', 'missing'])
    const remaining = await unit.loadAll()
    expect(Object.keys(remaining.tables.workspaces)).toEqual(['ws-2'])
  })

  it('accepts compatibleVersions on open and stamps the new version on write', async () => {
    const driver = createDriver({ type: 'sqlite', path: ':memory:' })
    backend = new DbStorageBackend(driver)

    const v1Unit = await backend.kv!.open(descriptor)
    await v1Unit.putRecord('workspaces', 'ws-1', { name: 'legacy' })
    await v1Unit.close()

    // Without compatibleVersions, opening v2 rejects with version-mismatch.
    await expect(
      backend.kv!.open({ ...descriptor, version: 2 }),
    ).rejects.toThrow(StorageError)

    // With compatibleVersions: [1], opening v2 succeeds and reads v1 records.
    const v2Unit = await backend.kv!.open({ ...descriptor, version: 2, compatibleVersions: [1] })
    const loaded = await v2Unit.loadAll()
    expect(loaded.tables.workspaces['ws-1']).toEqual({ name: 'legacy' })

    // Writing stamps version 2 so a subsequent v2-only open succeeds.
    await v2Unit.putRecord('workspaces', 'ws-2', { name: 'new' })
    await v2Unit.close()

    const strictV2 = await backend.kv!.open({ ...descriptor, version: 2 })
    expect((await strictV2.loadAll()).tables.workspaces['ws-2']).toEqual({ name: 'new' })
  })

  it('rejects operations after unit close with closed error', async () => {
    backend = new DbStorageBackend(createDriver({ type: 'sqlite', path: ':memory:' }))
    const unit = await backend.kv!.open(descriptor)
    await unit.close()

    await expect(unit.loadAll()).rejects.toThrow(StorageError)
    await expect(unit.deleteRecords('workspaces', ['ws-1'])).rejects.toThrow(StorageError)
  })
})
