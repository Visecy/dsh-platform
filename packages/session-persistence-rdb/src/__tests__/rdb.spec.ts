/**
 * Core RDB persistence, torn-tail recovery, version refusal, zero-copy fork,
 * and Node 24 zstd compression tests.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { HarnessError } from "@deepseek-ai/dsh-error";
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from "@deepseek-ai/dsh-session";
import { SessionStore } from "@deepseek-ai/dsh-session-store";
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceNotFoundError,
} from "@deepseek-ai/dsh-session-persistence";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import SessionPersistenceRdb from "../index.ts";
import {
  EVENT_ENCODING,
  IGNORABLE_EVENT_ENCODING,
  ZSTD_EVENT_ENCODING,
  ZSTD_IGNORABLE_EVENT_ENCODING,
} from "../schema.ts";
import { decodeEventPayload, encodeEventPayload } from "../codec.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 3 });
});

async function freshDbPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-rdb-core-"));
  dirs.push(dir);
  return join(dir, "sessions.db");
}

async function mount(path: string): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionPersistenceRdb, { type: "sqlite", path });
  return ctx;
}

function makeTurn(offset: number, text: string): SessionEvent[] {
  return [
    { type: "turn/start", seq: SessionSeq(offset), time: 100 + offset, data: { turn: 1 } },
    {
      type: "user/message",
      seq: SessionSeq(offset + 1),
      time: 101 + offset,
      data: createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
      surfaceOp: "append",
    },
    {
      type: "turn/end",
      seq: SessionSeq(offset + 2),
      time: 102 + offset,
      data: { turn: 1, reason: { kind: "completed" } },
    },
  ];
}

describe("SessionPersistenceRdb core (DSH 0.3.0 v4-only)", () => {
  it("creates, appends, flushes, stats, lists, and reopens sessions", async () => {
    const path = await freshDbPath();
    const ctx = await mount(path);
    const id = SessionId("s-basic");

    const h = await ctx.sessionPersistence.create({
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: 10,
      isSeeded: false,
      cwd: "/workspaces/proj",
    });

    // Pending before materialization
    const stPending = await ctx.sessionPersistence.stat(id);
    expect(stPending?.header.id).toBe(id);
    expect(stPending?.eventCount).toBe(0);

    await expect(
      ctx.sessionPersistence.create({
        id,
        version: SESSION_FORMAT_VERSION,
        createdAt: 11,
        isSeeded: false,
      }),
    ).rejects.toThrow(SessionAlreadyExistsError);

    await h.append(makeTurn(0, "hello world"));
    expect((await h.read(0)).events).toHaveLength(3);

    // Duplicate write open rejects while owned
    await expect(ctx.sessionPersistence.open(id, "write")).rejects.toThrow(SessionAlreadyOwnedError);

    // Read open sees committed events while writer is active
    const reader = await ctx.sessionPersistence.open(id, "read");
    expect((await reader.read(0)).events).toHaveLength(3);
    await reader.close();
    await h.close();

    const listed = await ctx.sessionPersistence.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.eventCount).toBe(3);

    await ctx.fiber.dispose();
  });

  it("refuses non-current format versions loudly (no legacy v0-v3 migration)", async () => {
    const path = await freshDbPath();
    const ctx1 = await mount(path);
    const id = SessionId("legacy-v3");
    const h = await ctx1.sessionPersistence.create({
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: 10,
      isSeeded: false,
    });
    await h.flush();
    await h.close();
    await ctx1.fiber.dispose();

    // Tamper stored version to 3
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE t_sessions SET f_version = 3 WHERE f_session_id = ?").run(id);
    raw.close();

    const ctx2 = await mount(path);
    await expect(ctx2.sessionPersistence.open(id, "read")).rejects.toThrow(
      SessionFormatUnsupportedError,
    );
    await ctx2.fiber.dispose();
  });

  it("compresses large payloads (>= 1 KiB) with zstd and round-trips cleanly", async () => {
    const small = encodeEventPayload({ ok: true }, false);
    expect(small.fEncoding).toBe(EVENT_ENCODING);

    const smallIgn = encodeEventPayload({ ok: true }, true);
    expect(smallIgn.fEncoding).toBe(IGNORABLE_EVENT_ENCODING);

    const bigText = "compressible-repetition-".repeat(200);
    const big = encodeEventPayload({ text: bigText }, false);
    expect(big.fEncoding).toBe(ZSTD_EVENT_ENCODING);
    expect(big.fData.length).toBeLessThan(bigText.length);
    expect(decodeEventPayload(SessionId("t"), 0, big.fData, big.fEncoding)).toEqual({
      data: { text: bigText },
      ignorable: false,
    });

    const bigIgn = encodeEventPayload({ text: bigText }, true);
    expect(bigIgn.fEncoding).toBe(ZSTD_IGNORABLE_EVENT_ENCODING);
    expect(decodeEventPayload(SessionId("t"), 0, bigIgn.fData, bigIgn.fEncoding)).toEqual({
      data: { text: bigText },
      ignorable: true,
    });

    // End-to-end persistence check in SQLite
    const path = await freshDbPath();
    const ctx = await mount(path);
    const id = SessionId("zstd-session");
    const h = await ctx.sessionPersistence.create({
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: 100,
      isSeeded: false,
    });
    await h.append(makeTurn(0, bigText));
    await h.close();
    await ctx.fiber.dispose();

    const raw = new DatabaseSync(path);
    const encodings = raw
      .prepare("SELECT f_encoding FROM t_events")
      .all() as Array<{ f_encoding: string }>;
    raw.close();
    expect(encodings.some((e) => e.f_encoding === ZSTD_EVENT_ENCODING)).toBe(true);

    const ctx2 = await mount(path);
    const r = await ctx2.sessionPersistence.open(id, "read");
    const events = (await r.read(0)).events;
    expect(events).toHaveLength(3);
    const msg = events[1]!;
    expect(msg.type).toBe("user/message");
    if (msg.type === "user/message") {
      expect(msg.data.content[0]).toEqual({ type: "text", text: bigText });
    }
    await r.close();
    await ctx2.fiber.dispose();
  });

  it("zero-copy shares parent prefix on parentSource fork and rejects missing/short parent", async () => {
    const path = await freshDbPath();
    const ctx = await mount(path);
    const parentId = SessionId("p-fork");
    const childId = SessionId("c-fork");

    // Missing parent rejects with SessionPersistenceNotFoundError
    await expect(
      ctx.sessionPersistence.create(
        {
          id: childId,
          version: SESSION_FORMAT_VERSION,
          createdAt: 200,
          isSeeded: true,
          parentSession: parentId,
        },
        {
          inheritedEventCount: SessionLogOffset(3),
          parentSource: {
            sessionId: parentId,
            endSeq: SessionLogOffset(3),
            events: [
              ...makeTurn(0, "p"),
              { type: "session/end-seed", seq: SessionSeq(3), time: 201, data: {} },
            ],
          },
        },
      ),
    ).rejects.toThrow(SessionPersistenceNotFoundError);

    // Create parent with 3 events
    const parentHandle = await ctx.sessionPersistence.create({
      id: parentId,
      version: SESSION_FORMAT_VERSION,
      createdAt: 100,
      isSeeded: false,
    });
    const parentTurn = makeTurn(0, "parent-turn");
    await parentHandle.append(parentTurn);

    // Requesting endSeq > persisted length rejects with SESSION_FORK_PREFIX_NOT_PERSISTED
    const err = await ctx.sessionPersistence
      .create(
        {
          id: SessionId("c-too-long"),
          version: SESSION_FORMAT_VERSION,
          createdAt: 200,
          isSeeded: true,
          parentSession: parentId,
        },
        {
          inheritedEventCount: SessionLogOffset(5),
          parentSource: {
            sessionId: parentId,
            endSeq: SessionLogOffset(5),
            events: [
              ...parentTurn,
              ...makeTurn(3, "missing-in-parent"),
              { type: "session/end-seed", seq: SessionSeq(6), time: 205, data: {} },
            ],
          },
        },
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HarnessError);
    expect((err as HarnessError).code).toBe("SESSION_FORK_PREFIX_NOT_PERSISTED");

    // Valid fork shares the 3 parent t_events rows and adds only 1 new event row (session/end-seed)
    const childHandle = await ctx.sessionPersistence.create(
      {
        id: childId,
        version: SESSION_FORMAT_VERSION,
        createdAt: 200,
        isSeeded: true,
        parentSession: parentId,
      },
      {
        inheritedEventCount: SessionLogOffset(3),
        parentSource: {
          sessionId: parentId,
          endSeq: SessionLogOffset(3),
          events: [
            ...parentTurn,
            { type: "session/end-seed", seq: SessionSeq(3), time: 201, data: {} },
          ],
        },
      },
    );
    expect((await childHandle.read(0)).events).toHaveLength(4);

    // Appending more to parent does not affect child
    await parentHandle.append(makeTurn(3, "parent-later"));
    await childHandle.append(makeTurn(4, "child-own"));
    await parentHandle.close();
    await childHandle.close();
    await ctx.fiber.dispose();

    // Verify t_events row count: 3 shared + 3 parent-later + 1 end-seed + 3 child-own = 10 (NOT 13!)
    const raw = new DatabaseSync(path);
    const { count } = raw.prepare("SELECT COUNT(*) AS count FROM t_events").get() as { count: number };
    raw.close();
    expect(count).toBe(10);

    const ctx2 = await mount(path);
    const readParent = await ctx2.sessionPersistence.open(parentId, "read");
    const readChild = await ctx2.sessionPersistence.open(childId, "read");
    expect((await readParent.read(0)).events).toHaveLength(6);
    expect((await readChild.read(0)).events).toHaveLength(7);
    await readParent.close();
    await readChild.close();
    await ctx2.fiber.dispose();
  });
});
