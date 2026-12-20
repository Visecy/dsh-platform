/**
 * @visecy/dsh-storage-db
 *
 * Concrete `ctx.storage` backend exposing the `kv` facet over SQLite or
 * PostgreSQL. Intended for platform domain data (workspace registry, lifecycle
 * state, user settings, credential records, authorization flows) so the
 * control plane can move off local JSON/shared files.
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRequire } from 'node:module'
import {
  Storage,
  StorageError,
  storageBackendServiceKey,
  type StorageBackend,
  type KvFacet,
  type KvUnitDescriptor,
  type KvUnit,
} from '@deepseek-ai/dsh-storage'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')

export const name = '@visecy/dsh-storage-db'

export type Config =
  | { type: 'sqlite'; path: string }
  | { type: 'postgres'; connectionString: string }

interface DbDriver {
  readonly dialect: 'sqlite' | 'postgres'
  ensureSchema?(): Promise<void>
  run(sql: string, ...params: unknown[]): Promise<void>
  deleteBatch(unit: string, table: string, keys: readonly string[]): Promise<void>
  get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined>
  all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>
  close(): Promise<void>
}

const SQLITE_BATCH_CHUNK = 500

class SqliteDriver implements DbDriver {
  readonly dialect = 'sqlite' as const
  constructor(private db: InstanceType<typeof DatabaseSync>) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dsh_storage_units (
        name TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        has_global INTEGER NOT NULL,
        tables_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dsh_storage_records (
        unit TEXT NOT NULL,
        table_name TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (unit, table_name, key)
      );
      CREATE TABLE IF NOT EXISTS dsh_storage_global (
        unit TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `)
  }

  async ensureSchema(): Promise<void> {
    // Tables are created eagerly in the constructor.
  }
  async run(sql: string, ...params: unknown[]): Promise<void> {
    this.db.prepare(sql).run(...(params as Array<null | number | bigint | string | Uint8Array>))
  }
  async deleteBatch(unit: string, table: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return
    this.db.exec('BEGIN')
    try {
      for (let i = 0; i < keys.length; i += SQLITE_BATCH_CHUNK) {
        const chunk = keys.slice(i, i + SQLITE_BATCH_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        this.db
          .prepare(`DELETE FROM dsh_storage_records WHERE unit = ? AND table_name = ? AND key IN (${placeholders})`)
          .run(unit, table, ...chunk)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }
  async get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(params as Array<null | number | bigint | string | Uint8Array>)) as T | undefined
  }
  async all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as Array<null | number | bigint | string | Uint8Array>)) as T[]
  }
  async close(): Promise<void> {
    this.db.close()
  }
}

interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
  end(): Promise<void>
}

class PostgresDriver implements DbDriver {
  readonly dialect = 'postgres' as const
  private pool: PgPoolLike
  constructor(connectionString: string) {
    // Loaded lazily so SQLite-only deployments don't require pg.
    const { Pool } = require('pg') as { Pool: new (opts: { connectionString: string }) => PgPoolLike }
    this.pool = new Pool({ connectionString })
  }
  async ensureSchema(): Promise<void> {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS dsh_storage_units (
      name TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      has_global INTEGER NOT NULL,
      tables_json TEXT NOT NULL
    )`)
    await this.pool.query(`CREATE TABLE IF NOT EXISTS dsh_storage_records (
      unit TEXT NOT NULL,
      table_name TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      PRIMARY KEY (unit, table_name, key)
    )`)
    await this.pool.query(`CREATE TABLE IF NOT EXISTS dsh_storage_global (
      unit TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    )`)
  }
  private pgify(sql: string): string {
    let i = 0
    return sql.replace(/\?/g, () => `$${++i}`)
  }

  async run(sql: string, ...params: unknown[]): Promise<void> {
    await this.pool.query(this.pgify(sql), params)
  }
  async deleteBatch(unit: string, table: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return
    await this.pool.query(
      'DELETE FROM dsh_storage_records WHERE unit = $1 AND table_name = $2 AND key = ANY($3::text[])',
      [unit, table, [...keys]],
    )
  }
  async get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const res = await this.pool.query(this.pgify(sql), params)
    return res.rows[0] as T | undefined
  }
  async all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]> {
    const res = await this.pool.query(this.pgify(sql), params)
    return res.rows as T[]
  }
  async close(): Promise<void> {
    await this.pool.end()
  }
}

export class DbStorageBackend implements StorageBackend {
  readonly kv: KvFacet
  private closed = false
  private schemaReady: Promise<void> | undefined

  constructor(private driver: DbDriver) {
    this.kv = {
      open: (descriptor) => this.openUnit(descriptor),
    }
  }

  private ensureSchemaOnce(): Promise<void> {
    this.schemaReady ??= Promise.resolve(this.driver.ensureSchema?.()).then(() => undefined)
    return this.schemaReady
  }

  private async ensureUnit(descriptor: KvUnitDescriptor): Promise<{ storedVersion: number }> {
    await this.ensureSchemaOnce()
    const existing = await this.driver.get<{ version: number }>(
      'SELECT version FROM dsh_storage_units WHERE name = ?',
      descriptor.name,
    )
    if (existing !== undefined) {
      const compatible = existing.version === descriptor.version
        || (descriptor.compatibleVersions?.includes(existing.version) ?? false)
      if (!compatible) {
        throw new StorageError(
          'version-mismatch',
          `unit ${descriptor.name} expected ${descriptor.version}, found ${existing.version}`,
        )
      }
      return { storedVersion: existing.version }
    }
    await this.driver.run(
      'INSERT INTO dsh_storage_units (name, version, has_global, tables_json) VALUES (?, ?, ?, ?)',
      descriptor.name,
      descriptor.version,
      descriptor.hasGlobal ? 1 : 0,
      JSON.stringify(descriptor.tables),
    )
    return { storedVersion: descriptor.version }
  }

  private async openUnit(descriptor: KvUnitDescriptor): Promise<KvUnit> {
    if (this.closed) throw new StorageError('closed', `storage backend is closed`)
    const { storedVersion } = await this.ensureUnit(descriptor)
    let currentVersion = storedVersion
    let unitClosed = false

    const assertOpen = (): void => {
      if (this.closed || unitClosed) {
        throw new StorageError('closed', `unit ${descriptor.name} is closed`)
      }
    }

    const assertTable = (table: string): void => {
      if (!descriptor.tables.includes(table)) {
        throw new Error(`unknown table: ${table}`)
      }
    }

    const stampCurrentVersion = async (): Promise<void> => {
      if (currentVersion === descriptor.version) return
      await this.driver.run(
        'UPDATE dsh_storage_units SET version = ?, has_global = ?, tables_json = ? WHERE name = ?',
        descriptor.version,
        descriptor.hasGlobal ? 1 : 0,
        JSON.stringify(descriptor.tables),
        descriptor.name,
      )
      currentVersion = descriptor.version
    }

    return {
      loadAll: async () => {
        assertOpen()
        const records = await this.driver.all<{ table_name: string; key: string; value_json: string }>(
          'SELECT table_name, key, value_json FROM dsh_storage_records WHERE unit = ?',
          descriptor.name,
        )
        const tables: Record<string, Record<string, unknown>> = {}
        for (const table of descriptor.tables) tables[table] = {}
        for (const row of records) {
          tables[row.table_name] ??= {}
          tables[row.table_name][row.key] = JSON.parse(row.value_json)
        }
        let global: unknown = null
        if (descriptor.hasGlobal) {
          const g = await this.driver.get<{ value_json: string }>(
            'SELECT value_json FROM dsh_storage_global WHERE unit = ?',
            descriptor.name,
          )
          if (g !== undefined) global = JSON.parse(g.value_json)
        }
        return { tables, global }
      },
      putRecord: async (table, key, value) => {
        assertOpen()
        assertTable(table)
        await this.driver.run(
          `INSERT INTO dsh_storage_records (unit, table_name, key, value_json) VALUES (?, ?, ?, ?)
           ON CONFLICT(unit, table_name, key) DO UPDATE SET value_json = excluded.value_json`,
          descriptor.name,
          table,
          key,
          JSON.stringify(value),
        )
        await stampCurrentVersion()
      },
      deleteRecord: async (table, key) => {
        assertOpen()
        assertTable(table)
        await this.driver.run(
          'DELETE FROM dsh_storage_records WHERE unit = ? AND table_name = ? AND key = ?',
          descriptor.name,
          table,
          key,
        )
      },
      deleteRecords: async (table, keys) => {
        assertOpen()
        assertTable(table)
        if (keys.length === 0) return
        const uniqueKeys = [...new Set(keys)]
        await this.driver.deleteBatch(descriptor.name, table, uniqueKeys)
      },
      setGlobal: async (value) => {
        assertOpen()
        if (!descriptor.hasGlobal) throw new Error('unit has no global slot')
        await this.driver.run(
          `INSERT INTO dsh_storage_global (unit, value_json) VALUES (?, ?)
           ON CONFLICT(unit) DO UPDATE SET value_json = excluded.value_json`,
          descriptor.name,
          JSON.stringify(value),
        )
        await stampCurrentVersion()
      },
      close: async () => {
        unitClosed = true
      },
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.driver.close()
  }
}

export function createDriver(config: Config): DbDriver {
  if (config.type === 'sqlite') {
    if (config.path !== ':memory:') mkdirSync(dirname(config.path), { recursive: true })
    return new SqliteDriver(new DatabaseSync(config.path))
  }
  return new PostgresDriver(config.connectionString)
}

export function apply(ctx: Context, config: Config): void {
  // Use the base storage hub when present (web profile). Some profiles
  // (headless) do not mount @deepseek-ai/dsh-storage; create the hub here so
  // storage-db and platform-domain can still activate.
  let storage = ctx.get('storage', false)
  if (storage === undefined) {
    new Storage(ctx)
    storage = ctx.get('storage', false)
    if (storage === undefined) throw new Error('storage hub did not register')
  }
  // The plugin can be applied more than once in composed profiles; reuse an
  // existing backend instead of failing with duplicate-backend. Keep it open
  // for the process lifetime—closing on a plugin-fiber dispose could close a
  // backend that another composition/fiber still uses.
  let backend: DbStorageBackend
  if (storage.backend.names().includes(config.type)) {
    backend = storage.backend.get(config.type) as DbStorageBackend
  } else {
    backend = new DbStorageBackend(createDriver(config))
    storage.backend.register(config.type, backend)
  }
  ctx.provide(storageBackendServiceKey(config.type), backend)
}
