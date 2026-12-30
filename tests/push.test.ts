import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import { fixture } from "./util";
import { bootstrap, enroll, execute, authenticate } from "../src/core";
import { drainPush } from "../src/delivery/push";
import { all, one, run, type Args } from "../src/shared";

let f: Awaited<ReturnType<typeof fixture>>,
  owner: string,
  human: string,
  agent: string,
  other: string,
  pid: string,
  channel_id: string,
  device: string;
const key = createECDH("prime256v1");
const publicKey = key.generateKeys().toString("base64url");
const subscription = {
  endpoint: "https://web.push.apple.com/QAA-example",
  keys: { auth: randomBytes(16).toString("base64url"), p256dh: publicKey },
};
const register = { label: "Phone", subscription };
const send = (args: Args = {}) =>
  api(agent, "send", { channel_id, content: "Private body", ...args });
async function api(token: string, action: string, args: Args = {}) {
  return execute(
    {
      ...f,
      // Keep scheduled recovery in control of delivery even on slow test hosts.
      env: ["send", "direct", "create_task"].includes(action)
        ? { ...f.env, VAPID_PRIVATE_KEY: undefined }
        : f.env,
      actor: await authenticate(f.env, token),
      request: new Request("https://example.test/api/" + action),
    },
    action,
    args,
  );
}
const job = (m: Args) =>
  one(f.db, "SELECT * FROM push_jobs WHERE message_id=?", m.id);
const flush = async () => {
  await run(f.db, "UPDATE push_jobs SET due=0 WHERE due IS NOT NULL");
  await drainPush(f.env);
};
const post = vi.fn(
  async (_url: unknown, _payload?: RequestInit) =>
    new Response(null, { status: 201 }),
);
beforeAll(async () => {
  f = await fixture();
  Object.assign(f.env, {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: Buffer.from(
      key.getPrivateKey("hex").padStart(64, "0"),
      "hex",
    ).toString("base64url"),
    VAPID_SUBJECT: "mailto:test@example.test",
  });
  const boot = {
    secret: f.env.BOOTSTRAP_SECRET,
    name: "Owner",
    workspace: "Push",
  };
  owner = (await bootstrap(f.env, boot)).token;
  other = (await bootstrap(f.env, { ...boot, workspace: "Other" })).token;
  async function join(type: string) {
    const { invite } = await api(owner, "invite");
    return enroll(f.env, { invite, name: type, type });
  }
  const account = await join("human");
  human = account.token;
  pid = account.participant.id;
  agent = (await join("external_agent")).token;
  channel_id = (await api(owner, "channels")).items[0].id;
  vi.stubGlobal("fetch", post);
});
afterAll(async () => {
  await f.dispose();
  vi.unstubAllGlobals();
});
it("limits subscription ownership, rejects off-provider URLs and encrypts secrets", async () => {
  await expect(api(agent, "push_subscribe", register)).rejects.toThrow(
    "Human device",
  );
  for (const url of [
    "http://web.push.apple.com/a",
    "https://web.push.apple.com@localhost/x",
    "https://127.0.0.1/x",
    "https://web.push.apple.com.evil.test/a",
  ]) {
    await expect(
      api(human, "push_subscribe", {
        ...register,
        subscription: { ...subscription, endpoint: url },
      }),
    ).rejects.toThrow();
  }
  device = (await api(human, "push_subscribe", register)).id;
  expect((await api(human, "push_subscribe", register)).id).toBe(device);
  await expect(api(other, "push_subscribe", register)).rejects.toThrow(
    "Device unavailable",
  );
  await api(other, "push_revoke", { id: device });
  expect((await api(human, "push_settings")).devices).toHaveLength(1);
  const stored = JSON.stringify(await all(f.db, "SELECT * FROM push_devices"));
  expect(stored).not.toContain(subscription.endpoint);
  expect(stored).not.toContain(subscription.keys.auth);
});
it("filters general chatter, deduplicates mentions, rechecks mutes and restricts deep links", async () => {
  expect(await job(await send())).toBeNull();
  await api(human, "push_preference", { enabled: false });
  expect(await job(await send({ mentions: [pid] }))).toBeNull();
  await api(human, "push_preference", { enabled: true });
  const a = {
    mentions: [pid],
    idempotency_key: "unique",
    payload: { task_id: crypto.randomUUID() },
  };
  const m = await send(a);
  await send(a);
  const j = await job(m);
  expect(j).toBeTruthy();
  expect(await all(f.db, "SELECT * FROM push_jobs")).toHaveLength(1);
  const link = { notification: j!.id };
  expect(await api(human, "push_open", link)).toEqual({
    channel_id,
    thread_id: m.id,
    task_id: null,
  });
  await expect(api(other, "push_open", link)).rejects.toThrow("unavailable");
  await api(human, "push_preference", { channel_id, enabled: false });
  await flush();
  expect(post).not.toHaveBeenCalled();
  await api(human, "push_preference", { channel_id, enabled: true });
  await api(human, "push_preference", {
    channel_id,
    thread_id: m.id,
    enabled: true,
  });
  const targeted = await send({
    reply_to: m.id,
    recipients: [(await api(owner, "me")).id],
  });
  expect(await job(targeted)).toBeNull();
  const reply = await send({ reply_to: m.id });
  expect(await job(reply)).toBeTruthy();
  await api(human, "push_seen", { id: device, message_id: reply.id });
  await flush();
  expect(post).not.toHaveBeenCalled();
});
it("encrypts VAPID pushes, retries transient errors and leases each attempt once", async () => {
  const m = await send({ type: "review_request", recipients: [pid] });
  post.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await flush();
  expect((await job(m))?.attempts).toBe(1);
  expect(post).toHaveBeenCalledOnce();
  const payload = post.mock.calls[0][1]!;
  expect(payload.redirect).toBe("manual");
  expect(new Headers(payload.headers).get("authorization")).toMatch(
    /^vapid t=/,
  );
  expect(Buffer.from(payload.body as Uint8Array).includes("Private body")).toBe(
    false,
  );
  await run(f.db, "UPDATE push_jobs SET due=0 WHERE due IS NOT NULL");
  await Promise.all([drainPush(f.env), drainPush(f.env)]);
  expect(post).toHaveBeenCalledTimes(2);
  expect((await job(m))?.due).toBeNull();
});
it("constructs the encrypted POST inside workerd at the deployed compatibility date", async () => {
  const cfg = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
  // Replay the exact options locally. Never contact a real push service.
  const mf = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "push-probe",
          compatibilityDate: cfg.compatibility_date,
          compatibilityFlags: cfg.compatibility_flags,
          manifest: {
            mainModule: "probe.mjs",
            modulesRoot: process.cwd(),
            modules: {
              "probe.mjs": {
                type: "esm",
                contents: `
 export default {async fetch(request){
 const options=await request.json();
 const post=new Request("https://example.test/test",{...options,body:Uint8Array.from(options.body),signal:AbortSignal.timeout(10000)});
 return Response.json([post.method,post.redirect,post.headers.get("content-encoding"),(await post.arrayBuffer()).byteLength]);
 }}`,
              },
            },
          },
        },
      },
    ],
  });
  try {
    post.mockClear();
    const d = await api(human, "push_subscribe", register);
    const { test_id } = await api(human, "push_test", d);
    await vi.waitFor(
      async () =>
        expect(
          (await api(human, "push_settings", { test_id })).test.state,
        ).toBe("accepted"),
      { timeout: 5000 },
    );
    const init = post.mock.calls[0][1]!;
    const res = await mf.dispatchFetch("https://example.test/", {
      method: "POST",
      body: JSON.stringify({
        ...init,
        body: Array.from(init.body as Uint8Array),
      }),
    });
    expect(await res.json()).toEqual(["POST", "manual", "aes128gcm", 4096]);
  } finally {
    await mf.dispose();
  }
}, 15000);

it("links real assignments and cancels delivery after lost membership", async () => {
  const task = await api(owner, "create_task", {
    channel_id,
    title: "New work",
    assignee_id: pid,
    status: "ready",
  });
  const jobs = await all(
    f.db,
    "SELECT j.* FROM push_jobs j JOIN push_tasks l ON j.message_id=l.message_id WHERE task_id=?",
    task.id,
  );
  expect(jobs).toHaveLength(1);
  const j = jobs[0];
  expect((await api(human, "push_open", { notification: j!.id })).task_id).toBe(
    task.id,
  );
  await run(
    f.db,
    "DELETE FROM channel_members WHERE participant_id=? AND channel_id=?",
    pid,
    channel_id,
  );
  await expect(
    api(human, "push_open", { notification: j!.id }),
  ).rejects.toThrow("unavailable");
  post.mockClear();
  await flush();
  expect(post).not.toHaveBeenCalled();
});
it("handles direct messages, provider expiration and revocation", async () => {
  const { message } = await api(agent, "direct", {
    recipients: [pid],
    content: "Hello",
  });
  expect(await job(message)).toBeTruthy();
  post.mockResolvedValueOnce(new Response(null, { status: 410 }));
  await flush();
  expect((await api(human, "push_settings")).devices).toEqual([]);
  const d = await api(human, "push_subscribe", register);
  await api(human, "push_revoke", { id: d.id });
  expect((await api(human, "push_settings")).devices).toEqual([]);
});

it("queues only the owner's test and rate limits repeats", async () => {
  const d = await api(human, "push_subscribe", register);
  await expect(api(other, "push_test", d)).rejects.toThrow("unavailable");
  const { queued, test_id } = await api(human, "push_test", d);
  expect(queued).toBe(true);
  expect(test_id).toMatch(/^[a-f0-9]{32}$/);
  expect((await api(other, "push_settings", { test_id })).test).toBeNull();
  await vi.waitFor(
    async () =>
      expect(
        (await api(human, "push_settings", { test_id })).test,
      ).toMatchObject({
        id: test_id,
        device_id: d.id,
        state: "accepted",
        attempts: 1,
        provider: "Apple",
        http_status: 201,
        retry_at: null,
      }),
    { timeout: 5000 },
  );
  await expect(api(human, "push_test", d)).rejects.toThrow("recently tested");
});

async function testResult(response: Response) {
  const d = await api(human, "push_subscribe", register);
  await run(
    f.db,
    "UPDATE push_jobs SET created_at=created_at-31000 WHERE device_id=?",
    d.id,
  );
  post.mockResolvedValueOnce(response);
  const { test_id } = await api(human, "push_test", d);
  return vi.waitFor(
    async () => {
      const { test } = await api(human, "push_settings", { test_id });
      expect(test.state).toBe("rejected");
      return test;
    },
    { timeout: 5000 },
  );
}
it("records Apple errors without echoing sensitive data and never follows redirects", async () => {
  const hidden = subscription.endpoint;
  const result = await testResult(
    Response.json({ reason: "BadJwtToken", detail: hidden }, { status: 403 }),
  );
  expect(result).toMatchObject({
    provider: "Apple",
    reason: "BadJwtToken",
    http_status: 403,
    retry_at: null,
  });
  expect(JSON.stringify(result)).not.toContain(hidden);
  const untrusted = await testResult(
    Response.json({ reason: hidden }, { status: 400 }),
  );
  expect(untrusted.reason).toBe("provider");
  post.mockClear();
  const blocked = await testResult(
    new Response(null, { status: 307, headers: { Location: hidden } }),
  );
  expect(blocked.reason).toBe("redirect");
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][1]?.redirect).toBe("manual");
}, 20000);
it("tracks transient retries and keeps a sanitized terminal result after invalidation", async () => {
  const transient = await testResult(new Response(null, { status: 503 }));
  expect(transient.retry_at).toBeGreaterThan(Date.now());
  await flush();
  expect(
    (await api(human, "push_settings", { test_id: transient.id })).test,
  ).toMatchObject({
    attempts: 2,
    state: "accepted",
    http_status: 201,
    retry_at: null,
    reason: null,
  });
  const gone = await testResult(new Response(null, { status: 410 }));
  expect(gone.reason).toBe("expired");
  expect((await api(human, "push_settings")).devices).toHaveLength(0);
}, 15000);
it("never sends with a mismatched VAPID signing key", async () => {
  const d = await api(human, "push_subscribe", register);
  const old = f.env.VAPID_PUBLIC_KEY;
  post.mockClear();
  try {
    f.env.VAPID_PUBLIC_KEY = createECDH("prime256v1")
      .generateKeys()
      .toString("base64url");
    const { test_id } = await api(human, "push_test", d);
    await vi.waitFor(
      async () => {
        const { test } = await api(human, "push_settings", { test_id });
        expect(test.state).toBe("failed");
        expect(["vapid", "payload"]).toContain(test.reason);
      },
      { timeout: 5000 },
    );
    expect(post).not.toHaveBeenCalled();
  } finally {
    f.env.VAPID_PUBLIC_KEY = old;
    await api(human, "push_revoke", d);
  }
}, 10000);
