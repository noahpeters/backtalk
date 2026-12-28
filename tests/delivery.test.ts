import { execute } from "../src/core";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import { fixture } from "./util";
import { access, authenticate, bootstrap, enroll } from "../src/access";
import { type Args, type Context, all, one, run, uid } from "../src/shared";
import {
  deliverQueue,
  deliveryAction,
  mcpEvent,
  notify,
  recover,
} from "../src/delivery";
import { quietUntil } from "../src/delivery/outbox";

let f: Awaited<ReturnType<typeof fixture>>;
let owner: Context, recipient: Context, channel: string;
const url = "https://receiver.example/opaque?key=private";
const secret = () => "whsec_" + randomBytes(32).toString("base64");
const args = (key = secret()) => ({
  name: "message.created",
  arguments: { channel_id: channel, mentions: true },
  delivery: { url, mode: "webhook", secret: key },
});
const rpc = (params: Args, method = "events/subscribe") =>
  mcpEvent(f.env, recipient.actor, method, params) as Promise<Args>;
let requests: { body: Args; headers: Headers; text: string }[] = [];
let queue: string[] = [];
let status = 204;
beforeEach(async () => {
  f = await fixture();
  const { env, db, ctx } = f;
  env.WEBHOOK_HOSTS = "receiver.example";
  queue = [];
  env.EVENTS = {
    send: async ({ id }: { id: string }) => {
      queue.push(id);
    },
    sendBatch: async (items: { body: { id: string } }[]) => {
      queue.push(...items.map((i) => i.body.id));
    },
  } as unknown as Queue;
  const request = new Request("https://example.test");
  const first = await bootstrap(env, {
    secret: env.BOOTSTRAP_SECRET,
    name: "First",
    workspace: "Workshop",
  });
  owner = {
    env,
    db,
    ctx,
    request,
    actor: await authenticate(env, first.token),
  };
  channel = (await access(owner, "channels", {})).items[0].id;
  const second = await enroll(env, {
    ...(await access(owner, "invite", {})),
    name: "Second",
  });
  recipient = {
    env,
    db,
    ctx,
    request,
    actor: await authenticate(env, second.token),
  };
  requests = [];
  status = 204;
  vi.stubGlobal("fetch", async (destination: string, options: RequestInit) => {
    expect([url, url + "-second"]).toContain(destination);
    expect(options.redirect).toBe("manual");
    const headers = new Headers(options.headers),
      text = String(options.body);
    const body = JSON.parse(text);
    requests.push({ body, headers, text });
    if (body.type === "verification")
      return Response.json({ challenge: body.challenge });
    return new Response(null, { status });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await f?.dispose();
});

async function insert(activate = 1, mentions = [recipient.actor.id]) {
  const db = f.db,
    id = uid(),
    now = Date.now();
  const envelope = JSON.stringify({
    mentions,
    payload: { expertise: ["design"] },
    content: "Private content",
  });
  await db.batch([
    db
      .prepare(
        "INSERT INTO messages(id,workspace_id,channel_id,sender_id,type,thread_id,created_at,envelope) VALUES (?,?,?,?,'request',?,?,?)",
      )
      .bind(
        id,
        owner.actor.workspace_id,
        channel,
        owner.actor.id,
        id,
        now,
        envelope,
      ),
    db
      .prepare(
        "INSERT INTO inbox(message_id,participant_id,created_at,activate) VALUES (?,?,?,?)",
      )
      .bind(id, recipient.actor.id, now, activate),
  ]);
  await notify(f.env, id);
  return id;
}
async function drain(ids = queue.splice(0)) {
  const retry = vi.fn(),
    ack = vi.fn();
  await deliverQueue(
    {
      messages: ids.map((id) => ({ body: { id }, ack, retry })),
    } as unknown as MessageBatch<{ id: string }>,
    f.env,
  );
  expect(retry).not.toHaveBeenCalled();
  expect(ack).toHaveBeenCalledTimes(ids.length);
}
async function forceDue() {
  await run(f.db, "UPDATE deliveries SET next_at=1 WHERE status='pending'");
  await recover(f.env);
}
function verifySignature(req: (typeof requests)[number], key: string) {
  const id = req.headers.get("webhook-id");
  const time = req.headers.get("webhook-timestamp");
  const raw = Buffer.from(key.slice(6), "base64");
  const signature = createHmac("sha256", raw)
    .update(id + "." + time + "." + req.text)
    .digest("base64");
  expect(req.headers.get("webhook-signature")?.split(" ")).toContain(
    "v1," + signature,
  );
}
it("verifies callbacks, canonicalizes filters, rotates keys, filters activation, delivers exactly one signed event per attempt", async () => {
  const p = args(),
    key = p.delivery.secret;
  const s = await rpc(p);
  expect(requests[0].body.type).toBe("verification");
  verifySignature(requests[0], key);
  expect(s.refreshBefore).toBeTruthy();
  expect(
    (await rpc({ ...p, arguments: { mentions: true, channel_id: channel } }))
      .id,
  ).toBe(s.id);
  expect(requests).toHaveLength(1);
  const next = args();
  expect((await rpc({ ...next, ttlMs: null })).refreshBefore).toBeNull();
  expect(requests).toHaveLength(2);
  const saved = await one(f.db, "SELECT * FROM subscriptions");
  expect(JSON.stringify(saved)).not.toContain(key);
  expect(JSON.stringify(saved)).not.toContain(url);
  await insert(0);
  await insert(1, []);
  const id = await insert();
  expect(queue).toHaveLength(1);
  const duplicate = queue[0];
  await drain();
  await drain([duplicate]);
  expect(requests).toHaveLength(3);
  const event = requests[2];
  expect(event.body).toMatchObject({
    eventId: duplicate,
    name: "message.created",
    data: {
      message_id: id,
      channel_id: channel,
      participant_id: recipient.actor.id,
    },
    cursor: expect.any(String),
  });
  expect(event.text).not.toContain("Private content");
  expect(event.headers.get("x-mcp-subscription-id")).toBe(s.id);
  verifySignature(event, key);
  verifySignature(event, next.delivery.secret);
  const diag = (await deliveryAction(recipient, "diagnostics", {
    message_id: id,
  })) as Args;
  expect(diag.counts.delivered).toBe(1);
  expect(diag.items[0].delivered_at).toBeTruthy();
  expect(diag.items[0].activated_at).toBeNull();
  expect(diag.items[0].processed_at).toBeNull();
  await rpc(
    { ...next, delivery: { url, mode: "webhook" } },
    "events/unsubscribe",
  );
  await rpc(next, "events/unsubscribe");
  await insert();
  expect(queue).toHaveLength(0);
  expect(
    (
      await one(
        f.db,
        "SELECT activation FROM participants WHERE id=?",
        recipient.actor.id,
      )
    )?.activation,
  ).toBe("manual");
});
it("recovers a dropped queue notice and retries transient failure without duplicating the event", async () => {
  await rpc(args());
  await insert();
  queue = [];
  await recover(f.env);
  status = 503;
  await drain();
  const attempt = await one(f.db, "SELECT * FROM deliveries");
  expect(attempt).toMatchObject({
    attempts: 1,
    error: "http_503",
    status: "pending",
  });
  expect(attempt?.next_at).toBeGreaterThan(Date.now() + 20000);
  await drain();
  expect(requests).toHaveLength(2);
  await forceDue();
  status = 204;
  await drain();
  expect(requests[2].text).toEqual(requests[1].text);
  expect(await one(f.db, "SELECT * FROM deliveries")).toMatchObject({
    attempts: 2,
    status: "delivered",
  });
});
it.each([410, 413])("dead-letters terminal HTTP %i", async (code) => {
  await rpc(args());
  status = code;
  await insert();
  await drain();
  await recover(f.env);
  expect(queue).toHaveLength(0);
  expect(await one(f.db, "SELECT * FROM deliveries")).toMatchObject({
    attempts: 1,
    status: "dead",
  });
});
it("blocks unapproved destinations, invalid keys, wrong challenges and inaccessible filters", async () => {
  const p = args();
  await expect(
    rpc({ ...p, arguments: { channel_id: uid() } }),
  ).rejects.toMatchObject({ status: 403 });
  for (const bad of [
    "https://127.0.0.1",
    "http://receiver.example",
    "https://x@receiver.example",
    "https://receiver.example.evil",
    "https://receiver.example:444",
  ]) {
    await expect(
      rpc({ ...p, delivery: { ...p.delivery, url: bad } }),
    ).rejects.toMatchObject({
      code: -32015,
      data: { reason: "forbidden_destination" },
    });
  }
  await expect(
    rpc({ ...p, delivery: { ...p.delivery, secret: "whsec_Zg==" } }),
  ).rejects.toMatchObject({ code: -32602 });
  expect(requests).toHaveLength(0);
  vi.stubGlobal("fetch", async () => Response.json({ challenge: "wrong" }));
  await expect(rpc(p)).rejects.toMatchObject({
    code: -32015,
    data: { reason: "challenge_failed" },
  });
  expect(await all(f.db, "SELECT * FROM subscriptions")).toHaveLength(0);
});
it("rechecks pause, revocation, and expiration after enqueue", async () => {
  await rpc(args());
  await insert();
  await run(f.db, "UPDATE channels SET paused=1");
  await drain();
  expect(await one(f.db, "SELECT error FROM deliveries")).toEqual({
    error: "paused",
  });
  await run(f.db, "UPDATE channels SET paused=0");
  await forceDue();
  await run(f.db, "UPDATE credentials SET revoked=1");
  await drain();
  expect(await one(f.db, "SELECT status FROM deliveries")).toEqual({
    status: "cancelled",
  });
  expect(requests).toHaveLength(1);
  await run(f.db, "UPDATE credentials SET revoked=0");
  await insert();
  await run(f.db, "UPDATE subscriptions SET expires_at=1");
  await drain();
  await recover(f.env);
  expect(
    (await one(f.db, "SELECT callback FROM subscriptions"))?.callback,
  ).toBeNull();
  expect(requests).toHaveLength(1);
});
it("batches signed callbacks, keeps durable filtered event feeds and honors overnight quiet hours", async () => {
  const sub = (await deliveryAction(recipient, "subscribe", {
    filters: { types: ["request"], expertise: ["Design"] },
  })) as Args;
  await deliveryAction(recipient, "subscribe", {
    mode: "webhook",
    url,
    secret: secret(),
    batch_minutes: 60,
  });
  await insert();
  await insert();
  expect(queue).toHaveLength(0);
  await forceDue();
  await drain();
  expect(requests).toHaveLength(2);
  expect(requests[1].body.data.messages).toHaveLength(2);
  expect(
    (
      (await deliveryAction(recipient, "events", {
        subscription_id: sub.id,
      })) as Args
    ).items,
  ).toHaveLength(2);
  expect(
    (
      (await deliveryAction(owner, "events", {
        subscription_id: sub.id,
      })) as Args
    ).items,
  ).toHaveLength(0);
  const h = 3600000;
  expect(quietUntil(23 * h, 21, 8)).toBe(32 * h);
  expect(quietUntil(h, 21, 8)).toBe(8 * h);
  expect(quietUntil(12 * h, 21, 8)).toBe(12 * h);
});

it("routes a direct question and its answer to different signed MCP callbacks without activating on ordinary discussion", async () => {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  } as unknown as ExecutionContext;
  const first = { ...owner, ctx },
    second = { ...recipient, ctx };
  const a = secret(),
    b = secret();
  const monitor = (actor: Context["actor"], address: string, key: string) =>
    mcpEvent(f.env, actor, "events/subscribe", {
      ...args(key),
      arguments: { direct: true },
      delivery: { mode: "webhook", url: address, secret: key },
    });
  await monitor(first.actor, url, a);
  await monitor(second.actor, url + "-second", b);
  const question = await execute(first, "direct", {
    type: "question",
    content: "Ready?",
    recipients: [second.actor.id],
    expects_response: true,
  });
  await Promise.all(pending.splice(0));
  await drain();
  const event = requests[2];
  verifySignature(event, b);
  expect(event.body.data).toMatchObject({
    message_id: question.message.id,
    participant_id: second.actor.id,
  });
  const msg = (
    await execute(second, "history", { message_id: event.body.data.message_id })
  ).items[0];
  await execute(second, "ack", { message_id: msg.id, status: "activated" });
  const answer = {
    channel_id: msg.channel_id,
    type: "answer",
    content: "Yes",
    reply_to: msg.id,
    expects_response: false,
    idempotency_key: "reply-" + msg.id,
  };
  const sent = await execute(second, "send", answer);
  expect((await execute(second, "send", answer)).duplicate).toBe(true);
  await execute(second, "ack", { message_id: msg.id, status: "processed" });
  await Promise.all(pending.splice(0));
  await drain();
  verifySignature(requests[3], a);
  expect(requests[3].body.data).toMatchObject({
    message_id: sent.id,
    thread_id: msg.id,
    participant_id: first.actor.id,
  });
  await execute(first, "send", {
    channel_id: msg.channel_id,
    reply_to: sent.id,
    content: "Filed.",
  });
  await Promise.all(pending.splice(0));
  await drain();
  expect(requests).toHaveLength(4);
  const trace = (await execute(second, "diagnostics", { message_id: msg.id }))
    .items[0];
  expect(trace.delivered_at).toBeTruthy();
  expect(trace.activated_at).toBeTruthy();
  expect(trace.processed_at).toBeTruthy();
  expect(trace.responded_at).toBeTruthy();
});

it("replays missed and interrupted deliveries after expiry without skipping earlier attempts", async () => {
  const p = args();
  const start = await rpc(p);
  const first = await insert();
  const firstEvent = queue.shift()!;
  const second = await insert();
  await drain();
  const received = requests.at(-1)!.body;
  expect(received.data.message_id).toBe(second);
  expect(received.cursor).toBe(start.cursor);
  await run(f.db, "UPDATE subscriptions SET expires_at=1");
  await drain([firstEvent]);
  await recover(f.env);
  const third = await insert();
  await insert(1, []);
  expect(queue).toHaveLength(0);
  const renewed = await rpc({ ...p, cursor: received.cursor });
  expect(renewed).toMatchObject({
    id: start.id,
    cursor: start.cursor,
    truncated: false,
  });
  expect(queue).toHaveLength(2);
  expect(queue).toContain(firstEvent);
  await drain();
  const notifications = requests
    .filter((r) => r.body.eventId)
    .map((r) => r.body.data.message_id);
  expect(notifications.sort()).toEqual([first, second, third].sort());
  const advanced = await rpc({ ...p, cursor: start.cursor });
  expect(advanced.cursor).not.toBe(start.cursor);
  expect(queue).toHaveLength(0);
  await expect(
    rpc({ ...p, name: "message.mentioned", cursor: start.cursor }),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(
    rpc({ ...p, cursor: start.cursor + "garbage" }),
  ).rejects.toMatchObject({ code: -32602 });
  await rpc(p, "events/unsubscribe");
  await insert();
  const restarted = await rpc({ ...p, cursor: advanced.cursor });
  expect(restarted.truncated).toBe(true);
  expect(queue).toHaveLength(0);
});

it("limits replay by age, rechecks access and never replays terminal webhook failures", async () => {
  const p = args();
  const start = await rpc(p);
  status = 413;
  await insert();
  await drain();
  await run(f.db, "UPDATE subscriptions SET expires_at=1");
  await insert();
  await run(f.db, "UPDATE inbox SET created_at=1");
  const renewed = await rpc({ ...p, cursor: start.cursor, maxAgeMs: 1000 });
  expect(renewed.truncated).toBe(true);
  expect(queue).toHaveLength(0);
  await run(
    f.db,
    "DELETE FROM channel_members WHERE participant_id=?",
    recipient.actor.id,
  );
  await expect(rpc({ ...p, cursor: start.cursor })).rejects.toMatchObject({
    code: -32003,
  });
  f.env.WEBHOOK_HOSTS = "";
  expect(await rpc(p, "events/unsubscribe")).toEqual({});
});

it("shares challenge verification only for the same principal, destination and key and scopes event names", async () => {
  const p = args();
  await rpc(p);
  await rpc({ ...p, name: "message.mentioned" });
  expect(requests).toHaveLength(1);
  const actor = { ...recipient.actor, scopes: ["read", "write"] };
  const result = (await mcpEvent(f.env, actor, "events/list", {})) as Args;
  expect(result.events.map((e: Args) => e.name)).not.toContain(
    "task.available",
  );
  await expect(
    mcpEvent(f.env, actor, "events/subscribe", {
      ...p,
      name: "task.available",
    }),
  ).rejects.toMatchObject({ code: -32003 });
  await expect(
    rpc({ ...p, arguments: { queue_id: "missing" } }),
  ).rejects.toMatchObject({ code: -32003 });
  await expect(
    rpc({ ...p, arguments: { task_id: "missing" } }),
  ).rejects.toMatchObject({ code: -32003 });
});
