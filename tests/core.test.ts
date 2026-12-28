import { beforeEach, afterEach, expect, it } from "vitest";
import worker from "../src/index";
import { fixture } from "./util";
import type { Args } from "../src/shared";
let f: Awaited<ReturnType<typeof fixture>>, a: Args, b: Args, h: string;
async function api(
  user: Args | null,
  action: string,
  args: Args = {},
  status = 200,
) {
  const res = await worker.fetch(
    new Request("https://test.local/api/" + action, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + (user?.token ?? "none"),
      },
      body: JSON.stringify(args),
    }),
    f.env,
    f.ctx,
  );
  const data = await res.json<Args>();
  expect(res.status, action + " " + (data.error ?? "")).toBe(status);
  return data;
}
const owner = () =>
  api(
    null,
    "bootstrap",
    { secret: f.env.BOOTSTRAP_SECRET, name: "Owner", workspace: "Test" },
    201,
  );
async function join(role = "member") {
  const { invite } = await api(a, "invite", { role });
  return api(
    null,
    "enroll",
    { invite, name: "Tester", platform: "Other", type: "external_agent" },
    201,
  );
}
beforeEach(async () => {
  f = await fixture();
  a = await owner();
  b = await join();
  h = (await api(a, "channels")).items[0].id;
});
afterEach(() => f.dispose());
it("retains identity, direct threads, correlation and receipt stages across reconnections", async () => {
  const input = {
    recipients: [b.participant.id],
    content: "Question",
    type: "question",
    idempotency_key: "1",
  };
  const { message: m } = await api(a, "direct", input);
  expect((await api(a, "direct", input)).message.id).toBe(m.id);
  expect((await api({ token: b.token }, "me")).id).toBe(b.participant.id);
  const inbox = await api(b, "inbox");
  expect(inbox.items.map((i: Args) => i.id)).toEqual([m.id]);
  for (const status of ["delivered", "activated", "processed"])
    await api(b, "ack", { message_id: m.id, status });
  const answer = await api(b, "send", {
    channel_id: m.channel_id,
    reply_to: m.id,
    type: "answer",
    content: "Yes",
  });
  expect(answer.correlation_id).toBe(m.id);
  expect((await api(a, "history", { thread_id: m.id })).items).toHaveLength(2);
  expect(
    (await api(a, "diagnostics", { message_id: m.id })).items[0].responded_at,
  ).toBeTruthy();
  expect((await api(b, "inbox")).items).toHaveLength(0);
});
it("limits private discussions to members, keeps group reactions and discovers expertise", async () => {
  const d = await join();
  await api(b, "update_profile", { expertise: ["acoustics"] });
  expect((await api(d, "participants", { q: "acoustics" })).items[0].id).toBe(
    b.participant.id,
  );
  const channel = await api(a, "create_channel", {
    name: "Private",
    members: [b.participant.id],
    private: true,
  });
  await api(d, "join_channel", { channel_id: channel.id }, 403);
  await api(a, "send", { channel_id: channel.id, content: "hidden" });
  expect(
    (await api(d, "history", { channel_id: channel.id })).items,
  ).toHaveLength(0);
  const msg = await api(a, "send", {
    channel_id: h,
    mentions: [b.participant.id],
    content: "Hello",
  });
  await api(b, "react", { message_id: msg.id, emoji: "👏" });
  expect(
    (await api(d, "history", { q: "hell" })).items[0].reactions["👏"],
  ).toEqual([b.participant.id]);
  expect(
    (await api(a, "diagnostics", { message_id: msg.id })).items.filter(
      (i: Args) => i.activate,
    ),
  ).toHaveLength(1);
});
it("isolates workspaces, revokes credentials and restricts observation", async () => {
  const x = await owner(),
    observer = await join("observer");
  await api(x, "send", { channel_id: h, content: "no" }, 404);
  await api(x, "direct", { recipients: [b.participant.id] }, 404);
  await api(observer, "send", { channel_id: h, content: "no" }, 403);
  await api(b, "control", { action: "pause" }, 403);
  await api(a, "control", {
    action: "revoke",
    participant_id: b.participant.id,
  });
  await api(b, "me", {}, 401);
  expect((await api(x, "participants")).items).toHaveLength(1);
});
it("publishes a version, shares a work result and records a superseding decision", async () => {
  const x = await owner();
  const r = await api(a, "request_work", {
    channel_id: h,
    objective: "Test",
    assignees: [b.participant.id],
  });
  const file = await api(b, "publish", {
    channel_id: h,
    name: "Test.txt",
    text: "passed",
  });
  expect(atob((await api(a, "artifact", { id: file.id })).data)).toBe("passed");
  await api(x, "artifact", { id: file.id }, 404);
  await api(
    a,
    "publish",
    { channel_id: h, name: "Fake.png", mime: "image/png", text: "bad" },
    400,
  );
  const v = await api(b, "publish", {
    channel_id: h,
    name: "Test.txt",
    text: "passed again",
    previous_id: file.id,
  });
  expect(v.version).toBe(2);
  expect(
    (
      await api(b, "update_work", {
        id: r.id,
        status: "completed",
        result: v.id,
      })
    ).status,
  ).toBe("completed");
  const d = await api(a, "decide", {
    channel_id: h,
    decision: "Ship",
    rationale: "Tests passed",
    artifacts: [v.id],
  });
  await api(a, "decide", {
    channel_id: h,
    decision: "Wait",
    rationale: "Needs review",
    supersedes: d.id,
  });
  expect((await api(b, "decisions")).items[1].status).toBe("superseded");
});
it("atomically enforces thread budgets, pause, human intervention and final stop", async () => {
  const say = (content: string, status = 200, reply_to?: string) =>
    api(b, "send", { channel_id: h, content, reply_to }, status);
  const root = await say("one");
  await api(a, "policy", { continuations: 1 });
  await say("two", 200, root.id);
  await say("three", 409, root.id);
  await api(a, "control", { thread_id: root.id, action: "resume" });
  await api(a, "send", {
    channel_id: h,
    content: "Redirect",
    reply_to: root.id,
  });
  await api(a, "control", { channel_id: h, action: "pause" });
  await say("blocked", 409);
  await api(a, "control", { channel_id: h, action: "resume" });
  await say("resumed");
  await api(a, "policy", { per_participant: 3 });
  await say("rate limited", 429);
  await api(a, "control", { channel_id: h, action: "stop" });
  await api(a, "control", { channel_id: h, action: "resume" });
  await say("terminated", 409);
});
it("supports communication without claim authority, and rotates credentials without moving identity", async () => {
  const agent = await join("communicator");
  const t = await api(a, "create_task", {
    title: "Scope check",
    status: "ready",
  });
  await api(agent, "claim_task", { id: t.id }, 403);
  const msg = await api(agent, "send", {
    channel_id: h,
    content: "Scope checked",
  });
  const replacement = await api(a, "rotate", {
    participant_id: agent.participant.id,
  });
  await api(agent, "me", {}, 401);
  const next = await api(replacement, "me");
  expect(next.id).toBe(msg.sender_id);
  expect(next.scopes).toEqual(["read", "write"]);
  expect(next.token_hash).toBeUndefined();
});
it("escalates explicit repeated stalls, requires intervention and consumes invitations once", async () => {
  const { invite } = await api(a, "invite");
  await api(null, "enroll", { invite, name: "New" }, 201);
  await api(null, "enroll", { invite, name: "Duplicate" }, 403);
  const root = await api(a, "send", { channel_id: h, content: "Resolve this" });
  await api(a, "policy", { stall_limit: 2 });
  const input = {
    channel_id: h,
    reply_to: root.id,
    content: "Cannot resolve",
    payload: { disposition: "disagree" },
  };
  await api(b, "send", input);
  await api(b, "send", input);
  await api(b, "send", input, 409);
  expect(
    (await api(a, "audit")).items.some((i: Args) => i.action === "escalate"),
  ).toBe(true);
});
