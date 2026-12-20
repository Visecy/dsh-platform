/**
 * Multi-session live event routing and fork persistence tests over DSH 0.3.0
 * `SessionStore` + `PersistedSessionDataService` + `SessionPersistenceRdb`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { SessionStore } from "@deepseek-ai/dsh-session-store";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import SessionPersistenceRdb from "../index.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 3 });
});

async function freshDbPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-rdb-multisess-"));
  dirs.push(dir);
  return join(dir, "sessions.db");
}

async function mount(path: string): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionPersistenceRdb, { type: "sqlite", path });
  await ctx.plugin(PersistedSessionDataService);
  return ctx;
}

describe("multi-session persistence via ctx.sessionData + ctx.sessions", () => {
  it("routes live events from multiple concurrent sessions and restores across restart", async () => {
    const path = await freshDbPath();
    const ctx1 = await mount(path);
    const idA = SessionId("sess-a");
    const idB = SessionId("sess-b");

    const dataA = await ctx1.sessionData.create(idA, { cwd: "/workspaces/a" });
    const dataB = await ctx1.sessionData.create(idB, { cwd: "/workspaces/b" });
    const sessA = ctx1.sessions.prepare(dataA, { mode: "create" });
    const sessB = ctx1.sessions.prepare(dataB, { mode: "create" });
    ctx1.sessions.enter(sessA);
    await ctx1.sessions.announce(sessA);
    ctx1.sessions.enter(sessB);
    await ctx1.sessions.announce(sessB);

    sessA.append("turn/start", { turn: 1 });
    sessA.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "hello A" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    sessA.append("turn/end", { turn: 1, reason: { kind: "completed" } });

    sessB.append("turn/start", { turn: 1 });
    sessB.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "hello B" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    sessB.append("turn/end", { turn: 1, reason: { kind: "completed" } });

    await ctx1.sessionPersistence.flush();
    await ctx1.fiber.dispose();

    const ctx2 = await mount(path);
    const listed = await ctx2.sessionPersistence.list();
    expect(listed.map((s) => s.header.id).sort()).toEqual(["sess-a", "sess-b"]);

    const reopenA = await ctx2.sessionData.open(idA, { mode: "read" });
    const reopenB = await ctx2.sessionData.open(idB, { mode: "read" });
    expect(await reopenA.readEvents()).toHaveLength(3);
    expect(await reopenB.readEvents()).toHaveLength(3);
    await ctx2.fiber.dispose();
  });

  it("supports end-to-end ctx.sessionData fork across restart", async () => {
    const path = await freshDbPath();
    const ctx1 = await mount(path);
    const parentId = SessionId("fork-parent");
    const childId = SessionId("fork-child");

    const parentData = await ctx1.sessionData.create(parentId, { cwd: "/workspaces/demo" });
    const parentSession = ctx1.sessions.prepare(parentData, { mode: "create" });
    ctx1.sessions.enter(parentSession);
    await ctx1.sessions.announce(parentSession);
    parentSession.append("turn/start", { turn: 1 });
    parentSession.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "shared turn" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    parentSession.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    await ctx1.sessionPersistence.flush();

    const childData = await parentSession.readonlyView().fork(childId, { at: 2 as never });
    const childSession = ctx1.sessions.prepare(childData, { mode: "create" });
    ctx1.sessions.enter(childSession);
    await ctx1.sessions.announce(childSession);
    childSession.append("turn/start", { turn: 2 });
    childSession.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "child turn" }], source: { kind: "user" } }),
      { surfaceOp: "append" },
    );
    childSession.append("turn/end", { turn: 2, reason: { kind: "completed" } });
    await ctx1.sessionPersistence.flush();
    await ctx1.fiber.dispose();

    const ctx2 = await mount(path);
    const loadedChild = await ctx2.sessionData.open(childId, { mode: "read" });
    const childEvents = await loadedChild.readEvents();
    expect(loadedChild.header.isSeeded).toBe(true);
    expect(loadedChild.inheritedEventCount).toBe(3);
    expect(childEvents.some((e) => e.type === "session/end-seed")).toBe(true);
    expect(childEvents).toHaveLength(7);
    await ctx2.fiber.dispose();
  });
});
