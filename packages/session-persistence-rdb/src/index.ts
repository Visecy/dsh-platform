/**
 * SQLite / PostgreSQL durable session-persistence backend for DSH 0.3.0.
 *
 * Three-table layout:
 * - `t_sessions`: immutable header metadata + head cursor + incarnation/revision
 * - `t_events`: globally addressable event entities (with transparent zstd
 *   compression for payloads >= 1 KiB)
 * - `t_session_events`: per-session ordered bridge onto `t_events` — enabling
 *   zero-copy `parentSource` fork prefix sharing across sessions
 *
 * Only current format (`SESSION_FORMAT_VERSION`, v4) is accepted; non-current
 * rows fail closed with `SessionFormatUnsupportedError`.
 *
 * @module @visecy/dsh-session-persistence-rdb
 */

import { Context } from "@deepseek-ai/cordis";
import { HarnessError } from "@deepseek-ai/dsh-error";
import z from "@deepseek-ai/schemastery";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import {
  SessionAlreadyExistsError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  type SessionAccess,
  type SessionHandle,
  type SessionLocation,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
} from "@deepseek-ai/dsh-session-persistence";
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from "@deepseek-ai/dsh-session";
import type { Backend, BackendTx, EventInsert, SessionRow } from "./backend.ts";
import { WriteGuard } from "./write-guard.ts";
import { decodeStoredLog, encodeEventPayload, storedHeader, type StoredLog } from "./codec.ts";
import { RdbSessionHandle, type RdbHandleStorage } from "./handle.ts";
import { RdbTracker } from "./tracker.ts";
import { DEFAULT_BUSY_TIMEOUT_MS, eventDimensions, type JournalMode } from "./schema.ts";
import { SqliteBackend } from "./sqlite.ts";
import { PostgresBackend } from "./postgres.ts";

const require = createRequire(import.meta.url);

export { SCHEMA_VERSION } from "./schema.ts";

export type Config =
  | {
      type: "sqlite";
      path: string;
      journalMode?: JournalMode;
      busyTimeout?: number;
    }
  | {
      type: "postgres";
      connectionString: string;
    };

export class SessionPersistenceRdb extends SessionPersistence implements RdbHandleStorage {
  static inject = ["sessions"];

  static Config: z<Config> = z.union([
    z.object({
      type: z.const("sqlite"),
      path: z.string().required(),
      journalMode: z.union(["wal", "delete", "truncate", "persist"] as const).default("wal"),
      busyTimeout: z.number().step(1).min(0).default(DEFAULT_BUSY_TIMEOUT_MS),
    }),
    z.object({
      type: z.const("postgres"),
      connectionString: z.string().required(),
    }),
  ]);

  override readonly name = "session-persistence-rdb";

  private readonly backend: Backend;
  private storeIdentity!: string;
  private readonly ready: Promise<void>;
  private readonly writeGuard = new WriteGuard();
  private readonly tracker = new RdbTracker("session-persistence-rdb");

  constructor(
    ctx: Context,
    public config: Config,
    injectedBackend?: Backend,
  ) {
    super(ctx);
    this.backend = injectedBackend ?? createBackend(config);
    this.ready = this.init();
    this.tracker.install(ctx, async () => {
      await this.ready;
      await this.backend.close();
    });
  }

  private async init(): Promise<void> {
    await this.backend.open();
    this.storeIdentity = this.backend.storeIdentity;
  }

  private locate(): SessionLocation {
    return this.backend.location;
  }

  // --- SessionPersistence service surface ---

  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    const snapshot = materializeCreateHeader(header);
    assertVersion(snapshot, this.locate());
    if (snapshot.isSeeded && options?.inheritedEventCount === undefined) {
      throw new Error("seeded session header requires an inherited event count");
    }
    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0);
    if (!snapshot.isSeeded && inheritedEventCount !== 0) {
      throw new Error("unseeded session header inherited event count must be 0");
    }
    await this.ready;
    options?.signal?.throwIfAborted();
    if (this.tracker.hasPending(snapshot.id)) throw new SessionAlreadyExistsError(snapshot.id);
    if ((await this.backend.getSession(snapshot.id)) !== undefined) {
      throw new SessionAlreadyExistsError(snapshot.id);
    }
    options?.signal?.throwIfAborted();

    const parentSource = options?.parentSource;
    if (parentSource !== undefined) {
      return this.createFromParentSource(snapshot, inheritedEventCount, parentSource, options?.signal);
    }

    this.tracker.registerCreated(snapshot, inheritedEventCount);
    return this.tracker.adopt(
      new RdbSessionHandle(this, snapshot.id, snapshot, "write", {
        cursor: 0,
        materialized: false,
        inheritedEventCount,
        primed: {
          meta: snapshot,
          inheritedEventCount,
          events: [],
          eventState: "detached",
        },
      }),
    );
  }

  /**
   * Create a forked session with zero-copy sharing of the parent's persisted
   * prefix `[0, endSeq)` in `t_session_events` and durable insertion of the
   * child's own suffix `[endSeq, events.length)` in one transaction.
   */
  private async createFromParentSource(
    snapshot: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    parentSource: NonNullable<SessionPersistenceCreateOptions["parentSource"]>,
    signal?: AbortSignal,
  ): Promise<SessionHandle> {
    const endSeq = Number(parentSource.endSeq);
    const allEvents = materializeAppendBatch(parentSource.events);
    if (!Number.isSafeInteger(endSeq) || endSeq < 0 || endSeq > allEvents.length) {
      throw new RangeError(
        `fork endSeq (${endSeq}) must be within [0, ${allEvents.length}]`,
      );
    }

    // Drain any active in-process parent writer so its events are durable
    // before we reference its bridge rows.
    const parentWriter = this.tracker.writerOf(parentSource.sessionId);
    if (parentWriter !== undefined) {
      await parentWriter.drainLive();
      await parentWriter.flush({ signal });
    }
    signal?.throwIfAborted();

    this.tracker.registerCreated(snapshot, inheritedEventCount);
    try {
      let confirmedHead = -1;
      await this.backend.transaction(async (tx) => {
        if (await tx.hasSession(snapshot.id)) {
          throw new SessionAlreadyExistsError(snapshot.id);
        }
        if (!(await tx.hasSession(parentSource.sessionId))) {
          throw new SessionPersistenceNotFoundError(parentSource.sessionId);
        }
        const prefix = await tx.getBridgePrefix(parentSource.sessionId, endSeq);
        if (
          prefix.length < endSeq ||
          (endSeq > 0 && prefix[endSeq - 1]!.fSequence !== endSeq - 1)
        ) {
          throw new HarnessError(
            `parent session "${parentSource.sessionId}" has fewer than ${endSeq} persisted events (found ${prefix.length})`,
            "SESSION_FORK_PREFIX_NOT_PERSISTED",
          );
        }

        await tx.upsertSession(snapshot, inheritedEventCount, randomUUID());

        // Zero-copy share: point child bridge rows [0, endSeq) at parent's event ids.
        if (prefix.length > 0) {
          await tx.insertBridges(
            prefix.map((row) => ({
              fSessionId: snapshot.id,
              fEventId: row.fEventId,
              fSequence: row.fSequence,
            })),
          );
        }

        const suffix = allEvents.slice(endSeq);
        let headEventId = prefix.length > 0 ? prefix[prefix.length - 1]!.fEventId : "";
        let headSequence = prefix.length - 1;

        if (suffix.length > 0) {
          const tail = await appendEventTail(tx, snapshot, suffix, {
            parentId: headEventId,
            nextSeq: endSeq,
          });
          headEventId = tail.headEventId;
          headSequence = tail.headSequence;
        }

        if (headSequence >= 0) {
          await tx.updateHead(snapshot.id, headEventId, headSequence);
          await tx.bumpRevision(snapshot.id);
        }
        confirmedHead = headSequence;
      });

      this.writeGuard.confirmHead(snapshot.id, confirmedHead);
      this.tracker.materialized(snapshot.id);
      return this.tracker.adopt(
        new RdbSessionHandle(this, snapshot.id, snapshot, "write", {
          cursor: allEvents.length,
          materialized: true,
          inheritedEventCount,
          primed: {
            meta: snapshot,
            inheritedEventCount,
            events: allEvents,
            eventState: "detached",
          },
        }),
      );
    } catch (error) {
      this.tracker.rollbackCreated(snapshot.id);
      throw error;
    }
  }

  async open(
    id: SessionId,
    access: SessionAccess,
    options?: SessionPersistenceOpenOptions,
  ): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    await this.ready;
    options?.signal?.throwIfAborted();
    if (access === "read") {
      const pending = this.tracker.pendingOf(id);
      if (pending !== undefined) {
        return this.tracker.adopt(
          new RdbSessionHandle(this, id, pending.header, "read", {
            cursor: 0,
            materialized: false,
            inheritedEventCount: pending.inheritedEventCount,
          }),
        );
      }
      const stored = await this.loadStored(id, options?.signal);
      if (stored === undefined) throw new SessionPersistenceNotFoundError(id);
      return this.tracker.adopt(
        new RdbSessionHandle(this, id, stored.meta, "read", {
          cursor: 0,
          materialized: true,
          inheritedEventCount: stored.inheritedEventCount,
          ...(stored.tornFrom !== undefined ? { tornFrom: stored.tornFrom } : {}),
        }),
      );
    }

    this.tracker.claimWrite(id);
    try {
      const loaded = await this.loadStored(id, options?.signal);
      if (loaded === undefined) throw new SessionPersistenceNotFoundError(id);
      return this.tracker.adopt(
        new RdbSessionHandle(this, id, loaded.meta, "write", {
          cursor: loaded.events.length,
          materialized: true,
          inheritedEventCount: loaded.inheritedEventCount,
          ...(loaded.tornFrom !== undefined ? { tornFrom: loaded.tornFrom } : {}),
          primed: loaded,
        }),
      );
    } catch (error) {
      this.tracker.releaseClaim(id);
      throw error;
    }
  }

  async flush(): Promise<void> {
    await this.ready;
    await this.tracker.flushAll();
  }

  async stat(
    id: SessionId,
    options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted();
    await this.ready;
    options?.signal?.throwIfAborted();
    const pending = this.tracker.pendingOf(id);
    if (pending !== undefined) {
      return {
        header: pending.header,
        formatStatus: "current",
        revision: pending.revision,
        eventCount: 0,
      };
    }
    const row = await this.backend.getSession(id);
    if (row === undefined) return undefined;
    return this.snapshotOf(row);
  }

  async list(
    options?: SessionPersistenceListOptions,
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted();
    await this.ready;
    options?.signal?.throwIfAborted();
    const out: SessionPersistenceSnapshot[] = [];
    const seen = new Set<string>();
    for (const row of await this.backend.listSessions()) {
      seen.add(row.fSessionId);
      out.push(this.snapshotOf(row));
    }
    for (const [id, pending] of this.tracker.pendingEntries()) {
      if (seen.has(id)) continue;
      out.push({
        header: pending.header,
        formatStatus: "current",
        revision: pending.revision,
        eventCount: 0,
      });
    }
    return out;
  }

  private snapshotOf(row: SessionRow): SessionPersistenceSnapshot {
    const { meta } = storedHeader(row, this.locate());
    return {
      header: meta,
      formatStatus: row.fVersion === SESSION_FORMAT_VERSION ? "current" : "migration-required",
      revision: this.revisionOf(row),
      eventCount: Math.max(0, row.fHeadSequence + 1),
      location: this.locate(),
    };
  }

  // --- RdbHandleStorage implementation ---

  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredLog | undefined> {
    signal?.throwIfAborted();
    await this.ready;
    signal?.throwIfAborted();
    const row = await this.backend.getSession(id);
    if (row === undefined) {
      this.writeGuard.confirmHead(id, -1);
      return undefined;
    }
    const rows = await this.backend.getEventRows(id);
    signal?.throwIfAborted();
    const log = decodeStoredLog(row, rows, this.locate());
    this.writeGuard.confirmHead(id, row.fHeadSequence);
    return log;
  }

  async appendBatch(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[],
  ): Promise<void> {
    await this.ready;
    if (events.length === 0) return;
    let confirmedHead = -1;
    await this.backend.transaction(async (tx) => {
      await tx.upsertSession(meta, inheritedEventCount, randomUUID());
      const head = await tx.getHead(meta.id);
      this.writeGuard.assertNoConcurrentWriter(meta.id, head.fHeadSequence);
      const { headEventId, headSequence } = await appendEventTail(tx, meta, events, {
        parentId: head.fHeadEventId,
        nextSeq: head.fHeadSequence + 1,
      });
      await tx.updateHead(meta.id, headEventId, headSequence);
      await tx.bumpRevision(meta.id);
      confirmedHead = headSequence;
    });
    this.writeGuard.confirmHead(meta.id, confirmedHead);
  }

  async materializeHeader(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
  ): Promise<void> {
    await this.ready;
    await this.backend.transaction(async (tx) => {
      await tx.upsertSession(meta, inheritedEventCount, randomUUID());
    });
  }

  async truncateTornTail(meta: SessionHeader, from: number): Promise<void> {
    await this.ready;
    await this.backend.transaction(async (tx) => {
      await tx.deleteBridgeTail(meta.id, from);
      const prev = await tx.getPrevBridge(meta.id, from - 1);
      await tx.updateHead(meta.id, prev?.fEventId ?? "", prev?.fSequence ?? -1);
      await tx.bumpRevision(meta.id);
    });
    const row = await this.backend.getSession(meta.id);
    this.writeGuard.confirmHead(meta.id, row?.fHeadSequence ?? -1);
  }

  hasPending(id: SessionId): boolean {
    return this.tracker.hasPending(id);
  }

  markMaterialized(id: SessionId): void {
    this.tracker.materialized(id);
  }

  releaseHandle(handle: RdbSessionHandle, materialized: boolean): void {
    this.tracker.release(handle, materialized);
  }

  private revisionOf(row: { fIncarnation: string; fRevision: number }): SessionPersistenceRevision {
    return SessionPersistenceRevision(
      `${this.storeIdentity}:incarnation:${row.fIncarnation}:revision:${row.fRevision}`,
    );
  }
}

interface PgPoolInstance {
  options: { host?: string; port?: number; database?: string };
  on(event: "error", listener: (err: Error) => void): void;
  end(): Promise<void>;
}

function createBackend(config: Config): Backend {
  if (config.type === "sqlite") {
    return new SqliteBackend({
      path: config.path,
      journalMode: config.journalMode ?? "wal",
      busyTimeout: config.busyTimeout ?? DEFAULT_BUSY_TIMEOUT_MS,
    });
  }
  const { Pool } = require("pg") as {
    Pool: new (opts: { connectionString: string }) => PgPoolInstance;
  };
  const pool = new Pool({ connectionString: config.connectionString });
  pool.on("error", () => {});
  const db = drizzlePg({ client: pool as never });
  const identityBase = [
    "postgres",
    pool.options.host ?? "localhost",
    String(pool.options.port ?? 5432),
    pool.options.database ?? "",
  ].join(":");
  return new PostgresBackend(db, { identityBase, close: () => pool.end() });
}

function surfaceBindings(event: SessionEvent): [string | null, string | null] {
  const sourceSeqs = event.sourceEventSeqs;
  return [
    sourceSeqs !== undefined && sourceSeqs.length > 0 ? JSON.stringify(sourceSeqs) : null,
    event.surfaceOp !== undefined ? JSON.stringify(event.surfaceOp) : null,
  ];
}

async function appendEventTail(
  tx: BackendTx,
  meta: SessionHeader,
  events: readonly SessionEvent[],
  anchor: { parentId: string; nextSeq: number },
): Promise<{ headEventId: string; headSequence: number }> {
  let parentId = anchor.parentId;
  let nextSeq = anchor.nextSeq;
  const eventRows: EventInsert[] = [];
  const bridgeRows: Array<{ fSessionId: SessionId; fEventId: string; fSequence: number }> = [];
  for (const event of events) {
    if (event.seq !== nextSeq) {
      throw new Error(
        `append seq mismatch for "${meta.id}": physical tail is at ${nextSeq - 1}, batch event carries seq ${event.seq} — refusing to renumber`,
      );
    }
    const eventId = randomUUID();
    const { role, name, actionId } = eventDimensions(event);
    const [surfaceSeqs, surfaceOp] = surfaceBindings(event);
    const { fEncoding, fData } = encodeEventPayload(event.data, event.ignorable === true);
    eventRows.push({
      fEventId: eventId,
      fParentId: parentId,
      fKind: event.type,
      fRole: role,
      fName: name,
      fActionId: actionId,
      fEncoding,
      fData,
      fCreatedAt: event.time,
      fOriginalSeq: event.seq,
      fSourceEventSeqs: surfaceSeqs,
      fSurfaceOp: surfaceOp,
    });
    bridgeRows.push({ fSessionId: meta.id, fEventId: eventId, fSequence: nextSeq });
    parentId = eventId;
    nextSeq++;
  }
  await tx.insertEvents(eventRows);
  await tx.insertBridges(bridgeRows);
  return { headEventId: parentId, headSequence: nextSeq - 1 };
}

export default SessionPersistenceRdb;
