/**
 * Current-format (v4) encoding, zstd compression, row decoding, and torn-tail
 * scanning for `@visecy/dsh-session-persistence-rdb`.
 *
 * No legacy v0–v3 migration or rc.2 renumbering exists here: non-current
 * format versions are refused loudly via `sessionFormatVersionRefusal`.
 *
 * @module @visecy/dsh-session-persistence-rdb/codec
 */

import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SessionOrigin,
  type SurfaceOp,
} from "@deepseek-ai/dsh-session";
import {
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  sessionFormatVersionRefusal,
  validateStoredEvents,
  type SessionLocation,
} from "@deepseek-ai/dsh-session-persistence";
import type { EventRow, SessionRow } from "./backend.ts";
import {
  EVENT_ENCODING,
  IGNORABLE_EVENT_ENCODING,
  ZSTD_EVENT_ENCODING,
  ZSTD_IGNORABLE_EVENT_ENCODING,
} from "./schema.ts";

/** Minimum JSON payload length (UTF-16 code units) before attempting zstd compression. */
export const ZSTD_THRESHOLD_BYTES = 1024;

/** Decoded, validated current-format log read from the database. */
export interface StoredLog {
  readonly meta: SessionHeader;
  readonly inheritedEventCount: SessionLogOffset;
  readonly events: readonly SessionEvent[];
  readonly eventState: "detached";
  /** First sequence of a torn tail after the last `turn/end`, if any. */
  readonly tornFrom?: number;
}

export function sessionInsertRow(
  meta: SessionHeader,
  inheritedEventCount: number,
  incarnation: string,
): {
  fSessionId: string;
  fHeadEventId: string;
  fHeadSequence: number;
  fVersion: number;
  fCreatedAt: number;
  fCwd: string | null;
  fParentSession: string | null;
  fSeedLength: number | null;
  fOrigin: string | null;
  fDelegationDepth: number | null;
  fIncarnation: string;
  fRevision: number;
} {
  return {
    fSessionId: meta.id,
    fHeadEventId: "",
    fHeadSequence: -1,
    fVersion: meta.version,
    fCreatedAt: meta.createdAt,
    fCwd: meta.cwd ?? null,
    fParentSession: meta.parentSession ?? null,
    fSeedLength: meta.isSeeded ? inheritedEventCount : null,
    fOrigin: meta.origin ?? null,
    fDelegationDepth: meta.delegationDepth ?? null,
    fIncarnation: incarnation,
    fRevision: 0,
  };
}

export function sessionConflictRow(meta: SessionHeader): {
  fVersion: number;
  fCreatedAt: number;
  fCwd: string | null;
  fParentSession: string | null;
  fOrigin: string | null;
  fDelegationDepth: number | null;
} {
  return {
    fVersion: meta.version,
    fCreatedAt: meta.createdAt,
    fCwd: meta.cwd ?? null,
    fParentSession: meta.parentSession ?? null,
    fOrigin: meta.origin ?? null,
    fDelegationDepth: meta.delegationDepth ?? null,
  };
}

/**
 * Project a stored `t_sessions` row into a validated `SessionHeader`.
 * Refuses any format version other than `SESSION_FORMAT_VERSION`.
 */
export function storedHeader(
  row: SessionRow,
  location: SessionLocation,
): { meta: SessionHeader; inheritedEventCount: SessionLogOffset } {
  if (row.fVersion !== SESSION_FORMAT_VERSION) {
    throw new SessionFormatUnsupportedError(
      sessionFormatVersionRefusal(row.fSessionId, row.fVersion),
      location,
    );
  }
  const id = SessionId(row.fSessionId);
  const isSeeded = row.fSeedLength !== null;
  const inheritedEventCount = SessionLogOffset(row.fSeedLength ?? 0);
  const meta: SessionHeader = {
    id,
    version: row.fVersion,
    createdAt: row.fCreatedAt,
    isSeeded,
    ...(row.fCwd !== null ? { cwd: row.fCwd } : {}),
    ...(row.fParentSession !== null ? { parentSession: SessionId(row.fParentSession) } : {}),
    ...(row.fOrigin !== null ? { origin: row.fOrigin as SessionOrigin } : {}),
    ...(row.fDelegationDepth !== null ? { delegationDepth: row.fDelegationDepth } : {}),
  };
  return { meta, inheritedEventCount };
}

/**
 * Encode one event's `data` payload, using Node 24's built-in zstd when the
 * serialized JSON is at least {@link ZSTD_THRESHOLD_BYTES} and compresses smaller
 * (after base64 encoding for the TEXT column).
 */
export function encodeEventPayload(
  data: unknown,
  ignorable: boolean,
): { fEncoding: string; fData: string } {
  const json = JSON.stringify(data);
  if (json.length >= ZSTD_THRESHOLD_BYTES) {
    const compressed = zstdCompressSync(Buffer.from(json, "utf8")).toString("base64");
    if (compressed.length < json.length) {
      return {
        fEncoding: ignorable ? ZSTD_IGNORABLE_EVENT_ENCODING : ZSTD_EVENT_ENCODING,
        fData: compressed,
      };
    }
  }
  return {
    fEncoding: ignorable ? IGNORABLE_EVENT_ENCODING : EVENT_ENCODING,
    fData: json,
  };
}

/** Decode one event row's `fData` + `fEncoding` back to its parsed JS value + ignorable flag. */
export function decodeEventPayload(
  id: SessionId,
  seq: number,
  fData: string,
  fEncoding: string,
): { data: unknown; ignorable: boolean } {
  let rawJson: string;
  let ignorable = false;
  switch (fEncoding) {
    case EVENT_ENCODING:
      rawJson = fData;
      break;
    case IGNORABLE_EVENT_ENCODING:
      rawJson = fData;
      ignorable = true;
      break;
    case ZSTD_EVENT_ENCODING:
      rawJson = zstdDecompressSync(Buffer.from(fData, "base64")).toString("utf8");
      break;
    case ZSTD_IGNORABLE_EVENT_ENCODING:
      rawJson = zstdDecompressSync(Buffer.from(fData, "base64")).toString("utf8");
      ignorable = true;
      break;
    default:
      throw new SessionPersistenceCorruptionError(
        `session "${id}": unknown event encoding "${fEncoding}" at seq ${seq}`,
        {},
      );
  }
  return { data: JSON.parse(rawJson), ignorable };
}

/**
 * Decode joined event rows for one current-format session, honoring torn-tail
 * truncation semantics (corruption or a sequence gap strictly after the last
 * `turn/end` is reported as `tornFrom`; corruption in the committed prefix
 * throws `SessionPersistenceCorruptionError`).
 */
export function decodeStoredLog(
  row: SessionRow,
  rows: readonly EventRow[],
  location: SessionLocation,
): StoredLog {
  const { meta, inheritedEventCount } = storedHeader(row, location);
  const events: SessionEvent[] = [];
  let lastCommittedEnd = -1;
  let tornFrom: number | undefined;

  // Locate the last `turn/end` seq boundary so we know what is committed vs tail.
  let maxCommittedSeq = -1;
  for (const r of rows) {
    if (r.fKind === "turn/end") maxCommittedSeq = r.fSequence;
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.fSequence !== i) {
      if (i > maxCommittedSeq) {
        tornFrom = i;
        break;
      }
      throw new SessionPersistenceCorruptionError(
        `session "${meta.id}": sequence gap in committed log: expected seq ${i}, got ${r.fSequence}`,
        {},
      );
    }
    try {
      const { data, ignorable } = decodeEventPayload(meta.id, r.fSequence, r.fData, r.fEncoding);
      const event: Record<string, unknown> = {
        type: r.fKind,
        seq: SessionSeq(r.fSequence),
        time: r.fCreatedAt,
        data,
      };
      if (ignorable) event.ignorable = true;
      if (r.fSourceEventSeqs !== null) {
        event.sourceEventSeqs = (JSON.parse(r.fSourceEventSeqs) as number[]).map(SessionSeq);
      }
      if (r.fSurfaceOp !== null) {
        event.surfaceOp = JSON.parse(r.fSurfaceOp) as SurfaceOp;
      }
      events.push(event as unknown as SessionEvent);
      if (r.fKind === "turn/end") lastCommittedEnd = r.fSequence;
    } catch (error) {
      if (r.fSequence > lastCommittedEnd && r.fSequence > maxCommittedSeq) {
        tornFrom = r.fSequence;
        break;
      }
      if (error instanceof SessionPersistenceCorruptionError) throw error;
      throw new SessionPersistenceCorruptionError(
        `session "${meta.id}": corrupt event at seq ${r.fSequence}`,
        { cause: error },
      );
    }
  }

  validateStoredEvents(meta, events, location);

  return {
    meta,
    inheritedEventCount,
    events,
    eventState: "detached",
    ...(tornFrom !== undefined ? { tornFrom } : {}),
  };
}
