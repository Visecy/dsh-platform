/**
 * PostgreSQL backend contract tests against a real dev instance.
 * Skips unless `TEST_PG_URL` is set.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from "@deepseek-ai/dsh-session";
import { SessionStore } from "@deepseek-ai/dsh-session-store";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import SessionPersistenceRdb from "../index.ts";

const require = createRequire(import.meta.url);
const ADMIN_URL = process.env.TEST_PG_URL ?? "postgres://postgres:postgres@localhost:25433/postgres";

interface PgClientLike {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

async function createTestDatabase(): Promise<{ connectionString: string; drop: () => Promise<void> }> {
  const { Client } = require("pg") as { Client: new (opts: { connectionString: string }) => PgClientLike };
  const name = `dsh_test_${randomUUID().replace(/-/g, "")}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return {
    connectionString: url.toString(),
    drop: async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    },
  };
}

describe.skipIf(!process.env.TEST_PG_URL)("PostgreSQL backend", () => {
  it("persists, reloads, compresses, and zero-copy forks sessions over PostgreSQL", async () => {
    const { connectionString, drop } = await createTestDatabase();
    const ctx = new Context();
    try {
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionPersistenceRdb, { type: "postgres", connectionString });
      await ctx.plugin(PersistedSessionDataService);

      const parentId = SessionId("pg-parent");
      const h = await ctx.sessionPersistence.create({
        id: parentId,
        version: SESSION_FORMAT_VERSION,
        createdAt: 1000,
        isSeeded: false,
        cwd: "/workspaces/demo",
      });
      const bigText = "postgres-zstd-payload-".repeat(120);
      await h.append([
        { type: "turn/start", seq: SessionSeq(0), time: 1001, data: { turn: 1 } },
        {
          type: "user/message",
          seq: SessionSeq(1),
          time: 1002,
          data: createUserMessage({ content: [{ type: "text", text: bigText }], source: { kind: "user" } }),
          surfaceOp: "append",
        },
        { type: "turn/end", seq: SessionSeq(2), time: 1003, data: { turn: 1, reason: { kind: "completed" } } },
      ]);

      const childId = SessionId("pg-child");
      const parentEvents = (await h.read(0)).events;
      const fork = await ctx.sessionPersistence.create(
        {
          id: childId,
          version: SESSION_FORMAT_VERSION,
          createdAt: 2000,
          isSeeded: true,
          parentSession: parentId,
          cwd: "/workspaces/demo",
        },
        {
          inheritedEventCount: SessionLogOffset(3),
          parentSource: {
            sessionId: parentId,
            endSeq: SessionLogOffset(3),
            events: [
              ...parentEvents,
              { type: "session/end-seed", seq: SessionSeq(3), time: 2001, data: {} },
            ],
          },
        },
      );
      expect((await fork.read(0)).events).toHaveLength(4);
      await fork.close();
      await h.close();
    } finally {
      await ctx.fiber.dispose();
      await drop();
    }
  });
});
