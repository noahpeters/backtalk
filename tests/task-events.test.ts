import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { mcpEvent } from "../src/delivery/subscriptions";
import { recover } from "../src/delivery/outbox";
import { fixture } from "./util";
import { bootstrap, enroll, execute, authenticate } from "../src/core";
import { recoverTasks } from "../src/tasks";
import type { Args } from "../src/shared";

let f: Awaited<ReturnType<typeof fixture>>;
let owner: string,
  worker: string,
  ownerId: string,
  workerId: string,
  project_id: string;
async function api(token: string, action: string, args: Args = {}) {
  return execute(
    {
      ...f,
      actor: await authenticate(f.env, token),
      request: new Request("https://test.example/api/" + action),
    },
    action,
    args,
  );
}
beforeAll(async () => {
  f = await fixture();
  const w = await bootstrap(f.env, {
    secret: f.env.BOOTSTRAP_SECRET,
    name: "Owner",
    workspace: "Activities",
  });
  owner = w.token;
  ownerId = w.participant.id;
  project_id = (await api(owner, "create_project", { name: "Verification" }))
    .id;
  const { invite } = await api(owner, "invite");
  const actor = await enroll(f.env, { name: "Worker", invite });
  worker = actor.token;
  workerId = actor.participant.id;
  // Exercise D1 routing without claiming a live ChatGPT subscription.
  for (const token of [worker, owner]) {
    await Promise.all(
      [
        "task.available",
        "task.assigned",
        "dependency.completed",
        "task.completed",
        "task.blocked",
        "review.requested",
        "review.result",
      ].map((event_name) =>
        api(token, "subscribe", { event_name, mode: "inbox" }),
      ),
    );
  }
}, 30000);
afterAll(async () => {
  await f.dispose();
});

async function routes(msg: Args) {
  const { results } = await f.db
    .prepare(
      "SELECT s.participant_id,s.event_name FROM subscriptions s JOIN deliveries d ON d.subscription_id=s.id WHERE d.message_id=? ORDER BY s.event_name",
    )
    .bind(msg.id)
    .all();
  return results;
}
const create = (args: Args = {}) =>
  api(owner, "create_task", { title: "Task", status: "ready", ...args });
const finish = async (id: string) => {
  const { execution_id } = await api(worker, "claim_task", { id });
  await api(worker, "execution", {
    execution_id,
    action: "submit",
    result: "Verified",
  });
};
async function signals(t: Args): Promise<Args[]> {
  const { items } = await api(owner, "history", { thread_id: t.thread_id });
  return items.filter((m: Args) => m.activity?.task_id === t.id);
}

it("attaches the final dependency to one qualified offer even if dispatch waited for queue recovery", async () => {
  const queue_id = (
    await api(owner, "create_queue", { project_id, name: "Build" })
  ).id;
  await api(worker, "subscribe_queue", { queue_id });
  const a = await create(),
    b = await create();
  const dependent = await create({ dependencies: [a.id, b.id], queue_id });
  await finish(a.id);
  expect(await signals(dependent)).toHaveLength(0);
  await api(owner, "update_queue", { id: queue_id, paused: true });
  await finish(b.id);
  expect(await signals(dependent)).toHaveLength(0);
  await api(owner, "update_queue", { id: queue_id, paused: false });
  await recoverTasks(f.env, f.ctx);
  expect(await signals(dependent)).toMatchObject([
    {
      activity: {
        name: "task.available",
        task_id: dependent.id,
        status: "ready",
        queue_id,
        project_id,
        dependency_id: b.id,
      },
      recipients: [workerId],
      expects_response: true,
    },
  ]);
  expect(await routes((await signals(dependent))[0])).toEqual([
    { participant_id: workerId, event_name: "dependency.completed" },
    { participant_id: workerId, event_name: "task.available" },
  ]);
  await api(owner, "update_task", { id: dependent.id, assignee_id: workerId });
  const [assignment] = await signals(dependent);
  expect(assignment.activity.name).toBe("task.assigned");
  expect(assignment.activity.dependency_id).toBeFalsy();
  await finish(dependent.id);
  expect((await signals(dependent))[0]).toMatchObject({
    activity: { name: "task.completed", status: "completed" },
    recipients: [ownerId],
    expects_response: false,
  });
  // A task linked to an already completed prerequisite never waited on it.
  const later = await create({ queue_id, dependencies: [a.id] });
  expect((await signals(later))[0].activity.dependency_id).toBeFalsy();
}, 60000);

it("routes an independent review, its outcome and intervention to affected members only", async () => {
  const t = await create({ assignee_id: workerId, require_review: true });
  await finish(t.id);
  expect((await signals(t))[0]).toMatchObject({
    activity: { name: "review.requested", status: "in_review" },
    recipients: [ownerId],
    expects_response: true,
  });
  await api(owner, "review_task", {
    id: t.id,
    action: "approve",
    findings: "Pass",
  });
  expect((await signals(t))[0]).toMatchObject({
    activity: { name: "review.result", status: "completed" },
    recipients: [workerId],
    expects_response: false,
  });
  expect(await routes((await signals(t))[0])).toEqual([
    { participant_id: workerId, event_name: "review.result" },
    { participant_id: workerId, event_name: "task.completed" },
  ]);
  const blocked = await create({ assignee_id: workerId });
  await api(worker, "update_task", {
    id: blocked.id,
    status: "blocked",
    reason: "Missing access",
  });
  expect((await signals(blocked))[0]).toMatchObject({
    activity: { name: "task.blocked", status: "blocked" },
    recipients: [ownerId],
  });
}, 60000);

it("does not turn activity-shaped user input into an authoritative task event", async () => {
  const t = await create();
  const activity = {
    name: "task.completed",
    task_id: t.id,
    status: "completed",
  };
  const fake = await api(worker, "send", {
    channel_id: t.channel_id,
    reply_to: t.thread_id,
    type: "status",
    content: "done",
    activity,
    payload: { activity, ...activity },
  });
  expect(await signals(t)).toHaveLength(0);
  expect(await routes(fake)).toHaveLength(0);
}, 30000);
it("preserves the outcome without targeting a bystander when the creator completes their own task", async () => {
  const t = await create();
  const { execution_id } = await api(owner, "claim_task", { id: t.id });
  await api(owner, "execution", {
    execution_id,
    action: "submit",
    result: "Done",
  });
  expect(await signals(t)).toMatchObject([
    {
      activity: { name: "task.completed" },
      recipients: [],
      expects_response: false,
    },
  ]);
  const inbox = await api(worker, "inbox");
  const delivered = inbox.items.find((m: Args) => m.activity?.task_id === t.id);
  const route = await f.db
    .prepare(
      "SELECT activate FROM inbox WHERE message_id=? AND participant_id=?",
    )
    .bind(delivered.id, workerId)
    .first();
  expect(route).toMatchObject({ activate: 0 });
  expect(await routes(delivered)).toHaveLength(0);
}, 30000);

it("can recover a targeted offer made during a temporary lapse in MCP push delivery", async () => {
  f.env.WEBHOOK_HOSTS = "callbacks.example";
  const input = {
    name: "task.assigned",
    delivery: {
      mode: "webhook",
      url: "https://callbacks.example/task",
      secret: "whsec_" + btoa(crypto.randomUUID()),
    },
  };
  const subscribe = async (cursor?: string) =>
    mcpEvent(f.env, await authenticate(f.env, worker), "events/subscribe", {
      ...input,
      cursor,
    }) as Promise<Args>;
  const verifier = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      if (String(url) !== input.delivery.url)
        throw Error("Unknown verification destination");
      return Response.json({
        challenge: JSON.parse(String(init?.body)).challenge,
      });
    });
  try {
    const sub = await subscribe();
    await f.db
      .prepare("UPDATE subscriptions SET expires_at=0 WHERE id=?")
      .bind(sub.id)
      .run();
    await recover(f.env);
    expect((await api(worker, "me")).activation).toBe("manual");
    const t = await create({ assignee_id: workerId });
    const [offer] = await signals(t);
    expect(offer.activity.name).toBe("task.assigned");
    const deliveries = () =>
      f.db
        .prepare(
          "SELECT status FROM deliveries WHERE subscription_id=? AND message_id=?",
        )
        .bind(sub.id, offer.id)
        .all();
    expect((await deliveries()).results).toHaveLength(0);
    const renewed = await subscribe(sub.cursor);
    expect(renewed).toMatchObject({ id: sub.id, truncated: false });
    await subscribe(sub.cursor);
    expect((await deliveries()).results).toEqual([{ status: "pending" }]);
    expect((await api(worker, "me")).activation).toBe("mcp_events");
  } finally {
    verifier.mockRestore();
  }
}, 30000);
