import { readFileSync } from "node:fs";
import { beforeAll, afterAll, it as scenario, expect } from "vitest";
import { fixture } from "./util";
import { bootstrap, enroll, execute, authenticate } from "../src/core";
import { recoverTasks } from "../src/tasks";
import { run, type Args } from "../src/shared";

const it = (name: string, fn: () => Promise<void>) => scenario(name, fn, 60000);
let f: Awaited<ReturnType<typeof fixture>>;
let owner: string,
  alice: string,
  bob: string,
  other: string,
  project_id: string,
  aliceId: string,
  bobId: string;
async function api(token: string, action: string, a: Args = {}) {
  const actor = await authenticate(f.env, token);
  return execute(
    { ...f, actor, request: new Request("https://test.example/api/" + action) },
    action,
    a,
  );
}
beforeAll(async () => {
  f = await fixture();
  const admin = async (workspace: string) =>
    (
      await bootstrap(f.env, {
        secret: f.env.BOOTSTRAP_SECRET,
        name: "Owner",
        workspace,
      })
    ).token;
  owner = await admin("Tasks");
  other = await admin("Another");
  project_id = (await api(owner, "create_project", { name: "Queue project" }))
    .id;
  async function join(name: string) {
    const { invite } = await api(owner, "invite");
    const { token, participant } = await enroll(f.env, { name, invite });
    await api(token, "update_profile", { capabilities: ["build"] });
    return { token, id: participant.id };
  }
  ({ token: alice, id: aliceId } = await join("Alice"));
  ({ token: bob, id: bobId } = await join("Bob"));
}, 30000);
afterAll(async () => {
  await f.dispose();
});
const queue = async (a: Args = {}) =>
  (await api(owner, "create_queue", { project_id, name: "Q", ...a })).id;
const create = (queue_id?: string, a: Args = {}) =>
  api(owner, "create_task", {
    title: "Build",
    queue_id,
    status: "ready",
    ...a,
  });
const claim = (token: string, id: string) => api(token, "claim_task", { id });
const submit = (token: string, t: Args) =>
  api(token, "execution", {
    execution_id: t.execution_id,
    action: "submit",
    result: "tested",
  });
it("creates title-only tasks, rejects cross-workspace edits, cycles and claims without scope", async () => {
  const t = await api(alice, "create_task", { title: "Only a title" });
  expect(t.status).toBe("backlog");
  await expect(api(other, "task", { id: t.id })).rejects.toThrow();
  await expect(
    api(other, "update_task", { id: t.id, status: "ready" }),
  ).rejects.toThrow();
  const child = await create(undefined, { parent_id: t.id });
  await expect(
    api(owner, "update_task", { id: t.id, dependencies: [child.id] }),
  ).rejects.toThrow(/cycle/);
  await expect(
    api(owner, "create_task", {
      title: "No",
      dependencies: [crypto.randomUUID()],
    }),
  ).rejects.toThrow();
  const actor = {
    ...(await authenticate(f.env, alice)),
    scopes: ["read", "write"],
  };
  await expect(
    execute(
      { ...f, actor, request: new Request("https://example.test") },
      "claim_task",
      { id: child.id },
    ),
  ).rejects.toThrow("Claim scope");
});
it("concurrent workers claim distinct tasks, skip unmet capabilities and enforce capacity", async () => {
  const queue_id = await queue({ concurrency: 2 });
  const blocked = await create(queue_id, { capabilities: ["missing"] });
  const first = await create(queue_id, { capabilities: ["build"] });
  const second = await create(queue_id, {
    capabilities: ["build"],
    priority: "urgent",
  });
  const third = await create(queue_id);
  await expect(claim(alice, blocked.id)).rejects.toThrow();
  const [a, b] = await Promise.all(
    [alice, bob].map((token) => api(token, "claim_task", { queue_id })),
  );
  expect(new Set([a.id, b.id])).toEqual(new Set([first.id, second.id]));
  expect(await api(owner, "claim_task", { queue_id })).toEqual({ empty: true });
  expect((await api(alice, "task", { id: a.id })).executions[0].status).toBe(
    "claimed",
  );
  await api(alice, "execution", {
    execution_id: a.execution_id,
    action: "start",
  });
  await api(alice, "execution", {
    execution_id: a.execution_id,
    action: "heartbeat",
  });
  await api(alice, "execution", {
    execution_id: a.execution_id,
    action: "progress",
    detail: "Compiling",
  });
  await submit(alice, a);
  expect((await api(alice, "claim_task", { queue_id })).id).toBe(third.id);
  const history = await api(alice, "task", { id: a.id });
  expect(history.history.map((h: Args) => h.action)).toEqual([
    "submit",
    "progress",
    "heartbeat",
    "start",
    "claimed",
    "created",
  ]);
  expect(history.executions[0].progress).toBe("Compiling");
});
it("dependency completion wakes a subscriber and preserves task discussions after reconnect", async () => {
  const queue_id = await queue();
  const pre = await create(undefined, { title: "Prerequisite" });
  const t = await create(queue_id, { dependencies: [pre.id], title: "Next" });
  await api(bob, "subscribe_queue", {
    queue_id,
    auto_assign: true,
    boundaries: "No external writes",
  });
  await expect(claim(bob, t.id)).rejects.toThrow();
  const a = await claim(alice, pre.id);
  await api(alice, "send", {
    channel_id: a.channel_id,
    reply_to: a.thread_id,
    content: "Can you confirm?",
    type: "question",
    mentions: [bobId],
  });
  await submit(alice, a);
  const read = await api(bob, "task", { id: t.id });
  expect(read.assignee_id).toBe(bobId);
  const inbox = await api(bob, "inbox");
  expect(
    inbox.items.some(
      (m: Args) => m.payload.task_id === t.id && m.expects_response,
    ),
  ).toBe(true);
  expect(
    (await api(bob, "tasks", { available: true, queue_id })).items[0].id,
  ).toBe(t.id);
  await submit(bob, await claim(bob, t.id));
  await api(owner, "update_queue", { id: queue_id, completed: true });
  expect(
    (await api(bob, "queues", { project_id })).items.find(
      (q: Args) => q.id === queue_id,
    ).counts.completed,
  ).toBe(1);
});
it("retires pending submissions without approving them or changing ready work", async () => {
  const q = await queue();
  const { id } = await create(q);
  const next = await create(q, { dependencies: [id] });
  await submit(alice, await claim(alice, id));
  await run(
    f.db,
    "UPDATE tasks SET status='in_review', require_review=1, completed_at=NULL WHERE id=?",
    id,
  );
  await run(
    f.db,
    "UPDATE task_history SET snapshot=json_set(snapshot,'$.status','in_review') WHERE task_id=? AND action='submit'",
    id,
  );
  await run(f.db, "UPDATE task_queues SET require_review=1 WHERE id=?", q);
  const migration = readFileSync("migrations/0011_task_completion.sql", "utf8")
    .replace(/--[^\n]*/g, "")
    .split(";")
    .filter((s) => s.trim());
  await f.db.batch(migration.map((s) => f.db.prepare(s.trim())));
  const t = await api(owner, "task", { id, include_snapshots: true });
  expect(t).toMatchObject({
    status: "completed",
    result: "tested",
    reviews: [],
  });
  expect(t.history[0]).toMatchObject({
    action: "complete_submission",
    snapshot: { status: "completed", revision: t.revision },
  });
  expect(t.history[1].snapshot.status).toBe("in_review");
  expect((await api(owner, "task", { id: next.id })).status).toBe("ready");
  await expect(api(other, "task", { id })).rejects.toThrow();
});
it("completes on submission without a separate approval", async () => {
  const queue_id = await queue({});
  const { id } = await create(queue_id, {
    criteria: ["tests"],
    capabilities: ["build"],
  });
  const result = await submit(alice, await claim(alice, id));
  expect(result.status).toBe("completed");
  expect((await api(alice, "task", { id })).reviews).toEqual([]);
  await expect(
    api(bob, "review_task", { id, action: "approve", findings: "ok" }),
  ).rejects.toThrow();
});
it("recovers expired leases, blocks repeated failure, protects cancellation and pause", async () => {
  const queue_id = await queue({ retries: 1, budget: 3 });
  const { id } = await create(queue_id);
  for (const [action, key] of [
    ["update_task", { id }],
    ["task_project", { project_id }],
    ["update_queue", { id: queue_id }],
  ] as const) {
    await api(owner, action, { ...key, paused: true });
    await expect(claim(alice, id)).rejects.toThrow();
    await api(owner, action, { ...key, paused: false });
  }
  const t = await claim(alice, id);
  await run(f.db, "UPDATE tasks SET lease_until=0 WHERE id=?", id);
  await recoverTasks(f.env, f.ctx);
  await expect(submit(alice, t)).rejects.toThrow();
  const t2 = await claim(bob, id);
  expect(
    (
      await api(bob, "execution", {
        execution_id: t2.execution_id,
        action: "fail",
        detail: "unavailable",
      })
    ).status,
  ).toBe("blocked");
  await api(owner, "update_task", { id, status: "ready" });
  const t3 = await claim(alice, id);
  await api(owner, "update_task", { id, status: "cancelled" });
  await expect(submit(alice, t3)).rejects.toThrow();
  const next = await create(queue_id);
  await expect(claim(alice, next.id)).rejects.toThrow();
});
it("respects manual ordering and reoffers unanswered assignments to another qualified worker", async () => {
  const queue_id = await queue({ ordering: "manual" });
  const second = await create(queue_id, { position: 8 });
  const first = await create(queue_id, { position: 2 });
  const t = await api(alice, "claim_task", { queue_id });
  expect(t.id).toBe(first.id);
  await api(alice, "subscribe_queue", { queue_id, auto_assign: true });
  await api(bob, "subscribe_queue", { queue_id, auto_assign: true });
  await submit(alice, t);
  const prior = await api(alice, "task", { id: second.id });
  expect([aliceId, bobId]).toContain(prior.assignee_id);
  await run(f.db, "UPDATE tasks SET offer_until=0 WHERE id=?", second.id);
  await recoverTasks(f.env, f.ctx);
  expect((await api(alice, "task", { id: second.id })).assignee_id).not.toBe(
    prior.assignee_id,
  );
});
it("bounds nested follow-ups even when delegated, retries creation safely and pages snapshots", async () => {
  await api(owner, "policy", { followup_limit: 1, backlog_limit: 5 });
  const root = await create();
  const input = {
    title: "Follow-up",
    parent_id: root.id,
    idempotency_key: "one",
  };
  const child = await api(alice, "create_task", input);
  expect((await api(alice, "create_task", input)).id).toBe(child.id);
  await expect(
    api(bob, "create_task", { title: "More", parent_id: child.id }),
  ).rejects.toThrow();
  await api(alice, "update_task", { id: child.id, status: "ready" });
  const page = await api(alice, "task", {
    id: child.id,
    include_snapshots: true,
    limit: 1,
  });
  expect(page.history[0].snapshot.status).toBe("ready");
  expect(
    (await api(alice, "task", { id: child.id, before: page.history_before }))
      .history[0].action,
  ).toBe("created");
});
it("releases unavailable assignees and supports assignment-only subscriptions", async () => {
  const queue_id = await queue();
  await api(bob, "subscribe_queue", {
    queue_id,
    independent: false,
    auto_assign: true,
  });
  await api(alice, "update_profile", { availability: "unavailable" });
  const t = await create(queue_id, { assignee_id: aliceId });
  await recoverTasks(f.env, f.ctx);
  const next = await api(bob, "task", { id: t.id });
  expect(next.assignee_id).toBe(bobId);
  await submit(bob, await claim(bob, t.id));
  await api(alice, "update_profile", { availability: "available" });
});

it("keeps administrative holds authoritative and can escalate after creator revocation", async () => {
  const q = await api(alice, "create_queue", {
    project_id,
    name: "Private controls",
    retries: 0,
  });
  const t = await api(alice, "create_task", {
    title: "Escalate",
    queue_id: q.id,
    status: "ready",
  });
  await api(owner, "update_queue", { id: q.id, paused: true });
  await expect(
    api(alice, "update_queue", { id: q.id, paused: false }),
  ).rejects.toThrow();
  await expect(
    api(alice, "update_task", { id: t.id, queue_id: null }),
  ).rejects.toThrow();
  await api(owner, "update_queue", { id: q.id, paused: false });
  await api(owner, "update_task", { id: t.id, paused: true });
  await expect(
    api(alice, "update_task", { id: t.id, paused: false }),
  ).rejects.toThrow();
  await api(owner, "update_task", { id: t.id, paused: false });
  const execution = await claim(bob, t.id);
  await api(owner, "control", { action: "revoke", participant_id: aliceId });
  const result = await api(bob, "execution", {
    execution_id: execution.execution_id,
    action: "fail",
    detail: "Need intervention",
  });
  expect(result.status).toBe("blocked");
});
