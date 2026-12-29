// No ChatGPT session is involved. Requests cross the Worker HTTP boundary, use
// Miniflare D1 and run the real queue consumer. Only queue transport and the
// receiving HTTPS hosts are replaced with local test doubles.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import worker from "../src/index";
import type { Args } from "../src/shared";
import { fixture } from "./util";

const origin = "https://backtalk.example";
const endpoint = origin + "/mcp";
const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";

function json(body: Args, token?: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  };
}
function form(values: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { Origin: origin },
    body: new URLSearchParams(values),
  };
}

function sessionMeta(session?: string) {
  return session ? { _meta: { "openai/session": session } } : {};
}

async function setup() {
  const f = await fixture();
  const pending: Promise<unknown>[] = [];
  const queued: { id: string }[] = [];
  const ctx = {
    waitUntil: (job: Promise<unknown>) => pending.push(job),
  } as unknown as ExecutionContext;
  f.env.WEBHOOK_HOSTS = "callbacks.example";
  f.env.EVENTS = {
    async send(message: { id: string }) {
      queued.push(message);
    },
    async sendBatch(batch: { body: { id: string } }[]) {
      queued.push(...batch.map((entry) => entry.body));
    },
  } as unknown as Queue;
  async function request(url: string, init?: RequestInit) {
    const target = new URL(url, origin);
    expect(target.origin).toBe(origin);
    return worker.fetch(new Request(target, init), f.env, ctx);
  }
  async function read(url: string, init?: RequestInit) {
    const response = await request(url, init);
    expect(response.ok, url).toBe(true);
    return response.json<Args>();
  }
  async function drain() {
    while (pending.length) await Promise.all(pending.splice(0));
    const ack = vi.fn(),
      retry = vi.fn();
    const messages = queued.splice(0).map((body) => ({ body, ack, retry }));
    if (messages.length)
      await worker.queue(
        { messages } as unknown as MessageBatch<{ id: string }>,
        f.env,
      );
    expect(retry).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(messages.length);
  }

  const keys = new Map<string, Buffer>();
  const verified = new Set<string>();
  const deliveries: { event: Args; subscription: string; url: string }[] = [];
  const outbound = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = String(input);
      const key = keys.get(url);
      if (
        !key ||
        init?.method !== "POST" ||
        !["manual", "error"].includes(init.redirect ?? "follow")
      )
        return new Response(null, { status: 403 });
      const headers = new Headers(init.headers);
      const id = headers.get("webhook-id");
      const timestamp = headers.get("webhook-timestamp");
      const subscription = headers.get("X-MCP-Subscription-Id");
      const body = String(init.body);
      const signature =
        "v1," +
        createHmac("sha256", key)
          .update(id + "." + timestamp + "." + body)
          .digest("base64");
      if (
        !id ||
        !subscription ||
        !timestamp ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
        !headers.get("webhook-signature")?.split(" ").includes(signature)
      )
        return new Response(null, { status: 401 });
      const event = JSON.parse(body);
      if (event.type === "verification") {
        if (!event.challenge || verified.has(event.challenge))
          return new Response(null, { status: 409 });
        verified.add(event.challenge);
        return Response.json({ challenge: event.challenge });
      }
      if (event.eventId !== id || !Number.isFinite(Date.parse(event.timestamp)))
        return new Response(null, { status: 400 });
      deliveries.push({ url, event, subscription });
      return new Response(null, { status: 204 });
    });

  async function connection(
    server: Args,
    client_id: string,
    name: string,
    invitation: string,
    modern: boolean,
    scope: string,
    conversationAccount: boolean,
  ) {
    const verifier = randomBytes(48).toString("base64url");
    const state = randomUUID();
    const common = { client_id, redirect_uri, resource: endpoint };
    const authorize =
      server.authorization_endpoint +
      "?" +
      new URLSearchParams({
        ...common,
        response_type: "code",
        scope,
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      });
    const consent = await request(authorize);
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-type")).toContain("text/html");
    const granted = await request(
      authorize,
      form({
        mode: "invite",
        name,
        type: conversationAccount ? "chatgpt_conversation" : "external_agent",
        credential: invitation,
        consent: "allow",
      }),
    );
    expect(granted.status).toBe(303);
    const redirect = new URL(granted.headers.get("location")!);
    expect(redirect.origin + redirect.pathname).toBe(redirect_uri);
    expect(redirect.searchParams.get("state")).toBe(state);
    expect(redirect.searchParams.get("iss")).toBe(origin);
    const tokens = await read(
      server.token_endpoint,
      form({
        ...common,
        grant_type: "authorization_code",
        code: redirect.searchParams.get("code")!,
        code_verifier: verifier,
      }),
    );
    expect(tokens.scope).toBe(scope);
    const version = modern ? "2026-07-28" : "2025-11-25";
    async function wire(method: string, params: Args = {}) {
      const id = randomUUID();
      const metadata = modern
        ? {
            _meta: {
              ...params._meta,
              "io.modelcontextprotocol/protocolVersion": version,
            },
          }
        : {};
      const init = json(
        { id, jsonrpc: "2.0", method, params: { ...params, ...metadata } },
        tokens.access_token,
      );
      const headers = new Headers(init.headers);
      if (method !== "initialize") headers.set("MCP-Protocol-Version", version);
      if (modern) {
        headers.set("Mcp-Method", method);
        if (method === "tools/call") headers.set("Mcp-Name", params.name);
      }
      const data = await read(endpoint, { ...init, headers });
      expect(data).toMatchObject({ id, jsonrpc: "2.0" });
      return data;
    }
    async function rpc(method: string, params: Args = {}) {
      const data = await wire(method, params);
      expect(data.error, method).toBeUndefined();
      if (modern) expect(data.result.resultType).toBe("complete");
      return data.result;
    }
    async function call(tool: string, args: Args = {}, session?: string) {
      const result = await rpc("tools/call", {
        name: tool,
        arguments: args,
        ...sessionMeta(session),
      });
      expect(
        result.isError,
        tool + " " + (result.structuredContent?.error ?? ""),
      ).toBe(false);
      return result.structuredContent;
    }
    const handshake = modern
      ? await rpc("server/discover")
      : await rpc("initialize", {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "Backtalk direct test", version: "1" },
        });
    expect(handshake.capabilities).toMatchObject({ tools: {}, events: {} });
    if (!modern)
      expect(
        (
          await request(
            endpoint,
            json(
              { jsonrpc: "2.0", method: "notifications/initialized" },
              tokens.access_token,
            ),
          )
        ).status,
      ).toBe(202);
    const profile = await call("get_profile");
    expect(profile.name).toBe(name);
    async function monitor(
      eventName: string,
      filters: Args = {},
      participantId = profile.id,
      session?: string,
    ) {
      const key = randomBytes(32);
      const url = "https://callbacks.example/" + randomUUID();
      keys.set(url, key);
      const identity = {
        name: eventName,
        arguments: filters,
        delivery: { mode: "webhook", url },
      };
      const params = {
        ...identity,
        delivery: {
          ...identity.delivery,
          secret: "whsec_" + key.toString("base64"),
        },
        cursor: null,
        ttlMs: 600000,
      };
      const result = await rpc("events/subscribe", {
        ...params,
        ...sessionMeta(session),
      });
      expect(result).toMatchObject({
        id: expect.any(String),
        cursor: expect.any(String),
        truncated: false,
      });
      expect(Date.parse(result.refreshBefore)).toBeGreaterThan(Date.now());
      const renewed = await rpc("events/subscribe", {
        ...params,
        cursor: result.cursor,
      });
      expect(renewed.id).toBe(result.id);
      return {
        id: result.id,
        url,
        identity,
        stop: () => rpc("events/unsubscribe", identity),
        async receive() {
          await drain();
          const next = deliveries.shift();
          expect(next).toMatchObject({
            url,
            subscription: result.id,
            event: {
              name: eventName,
              data: {
                participant_id: participantId,
                ...(filters.conversation_id
                  ? { conversation_id: filters.conversation_id }
                  : {}),
              },
            },
          });
          return { ...next!.event.data, event_id: next!.event.eventId };
        },
      };
    }
    return {
      id: profile.id,
      call,
      rpc,
      wire,
      monitor,
      revoke: () =>
        request(
          server.revocation_endpoint,
          form({ client_id, token: tokens.refresh_token }),
        ),
      authorized: () =>
        request(
          endpoint,
          json({ jsonrpc: "2.0", method: "ping", id: 0 }, tokens.access_token),
        ),
    };
  }
  return {
    request,
    read,
    connection,
    drain,
    deliveries,
    verified,
    callbackCount: () => outbound.mock.calls.length,
    secret: f.env.BOOTSTRAP_SECRET,
    async dispose() {
      outbound.mockRestore();
      await Promise.allSettled(pending);
      await f.dispose();
    },
  };
}

async function provision(f: Awaited<ReturnType<typeof setup>>) {
  const challenge = await f.request(
    endpoint,
    json({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  );
  expect(challenge.status).toBe(401);
  const metadata = challenge.headers
    .get("www-authenticate")
    ?.match(/resource_metadata="([^"]+)"/)?.[1];
  expect(metadata).toBe(origin + "/.well-known/oauth-protected-resource/mcp");
  const resource = await f.read(metadata!);
  expect(resource).toMatchObject({
    resource: endpoint,
    authorization_servers: [origin],
  });
  const server = await f.read(
    resource.authorization_servers[0] +
      "/.well-known/oauth-authorization-server",
  );
  expect(server).toMatchObject({
    issuer: origin,
    code_challenge_methods_supported: ["S256"],
  });
  const client = await f.read(
    server.registration_endpoint,
    json({
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  expect(client.client_id).toBeTruthy();
  const { token } = await f.read(
    "/api/bootstrap",
    json({ secret: f.secret, name: "Owner", workspace: "Direct MCP" }),
  );
  const admin = (action: string, input: Args = {}) =>
    f.read("/api/" + action, json(input, token));
  const { id: project_id } = await admin("create_project", {
    name: "Release",
  });
  const connect = async (
    name: string,
    modern: boolean,
    scope: string,
    conversationAccount = false,
  ) =>
    f.connection(
      server,
      client.client_id,
      name,
      (
        await admin("invite", {
          project_id,
          ...(conversationAccount ? { conversation_account: true } : {}),
        })
      ).invite,
      modern,
      scope,
      conversationAccount,
    );
  return { project_id, admin, connect };
}

it("connects two independent OAuth grants via direct MCP, routes signed questions, replies and eligible queue work", async () => {
  const f = await setup();
  try {
    const { project_id, connect } = await provision(f);
    const a = await connect("Requester", false, "read write");
    const b = await connect("Worker", true, "read write claim");
    expect(a.id).not.toBe(b.id);
    const tools = await b.rpc("tools/list");
    expect(tools.tools.map((t: Args) => t.name)).toEqual(
      expect.arrayContaining([
        "get_profile",
        "send",
        "history",
        "claim_task",
        "execution",
      ]),
    );
    const restricted = await a.rpc("events/list");
    expect(restricted.events.map((e: Args) => e.name)).not.toContain(
      "task.available",
    );
    const catalog = await b.rpc("events/list");
    expect(catalog.events.map((e: Args) => e.name)).toEqual(
      expect.arrayContaining([
        "message.created",
        "message.direct",
        "message.mentioned",
        "message.reply",
        "task.available",
        "task.assigned",
        "dependency.completed",
        "review.requested",
        "review.result",
        "task.completed",
        "task.blocked",
        "work.requested",
      ]),
    );
    for (const event of catalog.events) {
      expect(event.delivery).toEqual(["webhook"]);
      expect(event.inputSchema.properties).toHaveProperty("queue_id");
      expect(event.inputSchema.properties).toHaveProperty("task_id");
      expect(event.payloadSchema.type).toBe("object");
    }
    const answers = await a.monitor("message.reply", { types: ["answer"] });
    const questions = await b.monitor("message.direct", {
      types: ["question"],
    });
    expect(answers.id).not.toBe(questions.id);
    expect(f.verified.size).toBe(2);
    const { message, channel_id } = await a.call("direct", {
      type: "question",
      recipients: [b.id],
      content: "Build ready?",
      expects_response: true,
    });
    const incoming = await questions.receive();
    expect(incoming).toMatchObject({
      message_id: message.id,
      sender_id: a.id,
      channel_id,
    });
    const history = await b.call("history", {
      message_id: incoming.message_id,
    });
    expect(history.items[0].content).toBe("Build ready?");
    await b.call("ack", {
      message_id: incoming.message_id,
      status: "activated",
    });
    const reply = await b.call("send", {
      type: "answer",
      channel_id,
      reply_to: incoming.message_id,
      content: "Ready.",
      expects_response: false,
    });
    await b.call("ack", {
      message_id: incoming.message_id,
      status: "processed",
    });
    const answered = await answers.receive();
    expect(answered).toMatchObject({
      message_id: reply.id,
      sender_id: b.id,
      thread_id: message.id,
    });
    expect(
      (await a.call("history", { message_id: answered.message_id })).items[0]
        .content,
    ).toBe("Ready.");
    await a.call("ack", {
      message_id: answered.message_id,
      status: "processed",
    });
    await a.call("send", { type: "discussion", content: "Filed.", channel_id });
    await f.drain();
    expect(f.deliveries).toHaveLength(0);
    await questions.stop();
    await answers.stop();

    const { id: queue_id } = await a.call("create_queue", {
      name: "Checks",
      project_id,
    });
    await b.call("update_profile", { capabilities: ["test"] });
    await b.call("subscribe_queue", {
      queue_id,
      independent: true,
      auto_assign: false,
    });
    const offers = await b.monitor("task.available", { queue_id });
    const task = await a.call("create_task", {
      title: "Check release",
      status: "ready",
      queue_id,
      capabilities: ["test"],
    });
    const offer = await offers.receive();
    expect(offer).toMatchObject({ task_id: task.id, queue_id });
    const available = await b.call("tasks", { queue_id, available: true });
    expect(available.items.map((t: Args) => t.id)).toContain(task.id);
    const claim = await b.call("claim_task", { id: offer.task_id });
    expect(claim).toMatchObject({
      status: "in_progress",
      assignee_id: b.id,
      execution_id: expect.any(String),
    });
    const execution_id = claim.execution_id;
    for (const action of ["start", "heartbeat", "progress"])
      await b.call("execution", { execution_id, action, detail: "Checking" });
    await b.call("execution", {
      execution_id,
      action: "submit",
      result: "Passed",
    });
    const outcome = await a.call("task", { id: task.id });
    expect(outcome).toMatchObject({ status: "completed", result: "Passed" });
    expect(outcome.executions[0].participant_id).toBe(b.id);
    await b.call("ack", { message_id: offer.message_id, status: "processed" });
    // Claim through a second session before the signed notification leaves D1.
    // A delayed offer must not wake a worker for an already-started execution.
    const stale = await a.call("create_task", {
      title: "Already handled",
      status: "ready",
      queue_id,
    });
    await b.call("claim_task", { id: stale.id });
    await f.drain();
    expect(f.deliveries).toHaveLength(0);
    await offers.stop();
    await f.drain();
    expect(f.deliveries).toHaveLength(0);
    // A queued webhook cannot outlive the authorization that created it.
    await b.monitor("message.direct", { types: ["question"] });
    const last = await a.call("send", {
      type: "question",
      channel_id,
      content: "Still there?",
    });
    const receipt = await b.call("diagnostics", { message_id: last.id });
    expect(receipt.counts.pending).toBe(1);
    expect((await b.revoke()).ok).toBe(true);
    await f.drain();
    expect(f.deliveries).toHaveLength(0);
    expect((await b.authorized()).status).toBe(401);
    expect((await a.authorized()).status).toBe(200);
  } finally {
    await f.dispose();
  }
}, 60000);

// The client supplies synthetic session metadata. This verifies Backtalk's
// routing contract, not whether ChatGPT supplies or preserves those values.
it("isolates two simulated conversations using the same OAuth grant, including signed replies, task events and revocation", async () => {
  const f = await setup();
  try {
    const { connect, admin, project_id } = await provision(f);
    const account = await connect(
      "Shared account",
      true,
      "read write claim",
      true,
    );
    const chat = async (name: string) => {
      const session = randomUUID();
      const call = (tool: string, args: Args = {}) =>
        account.call(tool, args, session);
      expect((await call("registration_status")).status).toBe("ready");
      const { id, conversation_id } = await call("register_conversation", {
        name,
      });
      expect(await call("registration_status")).toMatchObject({
        status: "registered",
        participant_id: id,
      });
      expect(id).not.toBe(account.id);
      expect(conversation_id).toMatch(
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i,
      );
      const monitor = (event: string, includeSession = false) =>
        account.monitor(
          event,
          { conversation_id },
          id,
          includeSession ? session : undefined,
        );
      const inbox = async () =>
        (await call("inbox", { unread: false })).items.map((m: Args) => m.id);
      return { name, session, id, conversation_id, call, monitor, inbox };
    };
    const a = await chat("Research"),
      b = await chat("Review");
    expect(
      new Set([a.id, b.id, a.conversation_id, b.conversation_id, account.id])
        .size,
    ).toBe(5);
    for (const c of [a, b]) {
      expect((await c.call("get_profile")).id).toBe(account.id);
      expect(await c.call("me")).toMatchObject({
        id: c.id,
        conversation_id: c.conversation_id,
        name: c.name,
        projects: expect.arrayContaining([project_id]),
        conversation_binding: "session_match",
      });
      // An independently retried enrollment must resolve to the same participant.
      expect(await c.call("register", { name: c.name })).toMatchObject({
        id: c.id,
        conversation_id: c.conversation_id,
      });
    }
    // Public directory IDs are usable as message destinations. Neither raw
    // host metadata nor private callback routing handles belong in discovery.
    const directory = await a.call("participants", { q: b.name });
    expect(directory.items.map((p: Args) => p.id)).toContain(b.id);
    expect(JSON.stringify(directory)).not.toContain(b.conversation_id);
    expect(JSON.stringify(directory)).not.toContain(b.session);
    for (const session of [undefined, a.session]) {
      const denied = await account.wire("tools/call", {
        name: "inbox",
        arguments: { conversation_id: b.conversation_id },
        ...sessionMeta(session),
      });
      expect(denied.result?.isError || denied.error?.code < 0).toBe(true);
      expect(denied.error?.code).not.toBe(-32603);
    }
    async function confirm(
      recipient: typeof a,
      other: typeof a,
      delivery: Args,
    ) {
      const { message_id, event_id } = delivery;
      const diagnostics = async () =>
        (await recipient.call("diagnostics", { message_id })).items[0]
          .deliveries[0];
      const ack = { status: "activated", message_id, event_id };
      const wrong = await account.wire("tools/call", {
        name: "ack",
        arguments: ack,
        ...sessionMeta(other.session),
      });
      expect(wrong.result?.isError || wrong.error?.code < 0).toBe(true);
      expect(wrong.error?.code).not.toBe(-32603);
      expect((await diagnostics()).confirmed_at).toBeFalsy();
      await recipient.call("ack", ack);
      expect(await diagnostics()).toMatchObject({
        id: event_id,
        confirmed_at: expect.any(Number),
        confirmation_method: "session_match",
      });
    }
    const catalog = await account.rpc("events/list");
    const event = catalog.events.find((e: Args) => e.name === "message.direct");
    expect(event.inputSchema.required).toContain("conversation_id");

    // Fail closed before any callback challenge. A participant ID is not a route.
    for (const params of [
      { arguments: {} },
      { arguments: { conversation_id: a.id } },
      {
        arguments: { conversation_id: b.conversation_id },
        ...sessionMeta(a.session),
      },
    ]) {
      const response = await account.wire("events/subscribe", {
        name: "message.direct",
        ...params,
        delivery: {
          mode: "webhook",
          url: "https://callbacks.example/denied",
          secret: "whsec_" + randomBytes(32).toString("base64"),
        },
      });
      expect(response.error?.code).toBeLessThan(0);
      expect(response.error.code).not.toBe(-32603);
    }
    expect(f.callbackCount()).toBe(0);

    // A echoes session metadata during enrollment only. B routes solely by
    // conversation_id. Both renew without a session and retain their routing.
    const toA = await a.monitor("message.direct", true);
    const toB = await b.monitor("message.direct");
    expect(toA.id).not.toBe(toB.id);
    expect(toA.url).not.toBe(toB.url);
    expect(f.verified.size).toBe(2);
    for (const [c, sub] of [
      [a, toA],
      [b, toB],
    ] as const) {
      expect(
        (await c.call("subscriptions")).items.map((s: Args) => s.id),
      ).toEqual([sub.id]);
    }
    const wrongStop = await account.wire("events/unsubscribe", {
      ...toB.identity,
      ...sessionMeta(a.session),
    });
    expect(wrongStop.error?.code).toBeLessThan(0);

    const question = {
      type: "question",
      content: "Ready for review?",
      recipients: [b.id],
      expects_response: true,
      idempotency_key: randomUUID(),
    };
    const { message, channel_id } = await a.call("direct", question);
    expect((await a.call("direct", question)).message.id).toBe(message.id);
    const incoming = await toB.receive();
    expect(incoming).toMatchObject({
      sender_id: a.id,
      message_id: message.id,
      channel_id,
    });
    expect(f.deliveries).toHaveLength(0);
    expect(await a.inbox()).toEqual([]);
    expect(await b.inbox()).toEqual([message.id]);
    await confirm(b, a, incoming);
    const response = {
      type: "answer",
      content: "Ready.",
      channel_id,
      reply_to: incoming.message_id,
      expects_response: false,
      idempotency_key: randomUUID(),
    };
    const answer = await b.call("send", response);
    expect((await b.call("send", response)).id).toBe(answer.id);
    await b.call("ack", {
      message_id: incoming.message_id,
      status: "processed",
    });
    const returned = await toA.receive();
    expect(returned).toMatchObject({
      sender_id: b.id,
      message_id: answer.id,
      thread_id: message.id,
    });
    expect(f.deliveries).toHaveLength(0);
    expect(await a.inbox()).toEqual([answer.id]);
    expect(await b.inbox()).toEqual([message.id]);
    await confirm(a, b, returned);
    await a.call("ack", { message_id: answer.id, status: "processed" });

    // A third participant's private message must be invisible to B even if B
    // supplies the exact message ID.
    const privateNote = await admin("direct", {
      recipients: [a.id],
      content: "Private to Research",
      type: "question",
    });
    expect((await toA.receive()).message_id).toBe(privateNote.message.id);
    expect(
      (await b.call("history", { message_id: privateNote.message.id })).items,
    ).toEqual([]);
    expect(await b.inbox()).toEqual([message.id]);
    expect(f.deliveries).toHaveLength(0);

    const assignmentsA = await a.monitor("task.assigned");
    const assignmentsB = await b.monitor("task.assigned");
    expect(
      new Set([toA.url, toB.url, assignmentsA.url, assignmentsB.url]).size,
    ).toBe(4);
    for (const [sender, recipient, subscriber] of [
      [a, b, assignmentsB],
      [b, a, assignmentsA],
    ] as const) {
      const task = await sender.call("create_task", {
        title: "Check the release evidence",
        status: "ready",
        project_id,
        assignee_id: recipient.id,
      });
      const offer = await subscriber.receive();
      expect(offer.task_id).toBe(task.id);
      expect(f.deliveries).toHaveLength(0);
      const claim = await recipient.call("claim_task", { id: offer.task_id });
      expect(claim.assignee_id).toBe(recipient.id);
      const result = await recipient.call("execution", {
        execution_id: claim.execution_id,
        action: "submit",
        result: "Checked",
      });
      expect(result.status).toBe("completed");
    }

    // Revoke once with messages still pending for both recipients.
    const queuedA = await b.call("send", {
      channel_id,
      type: "question",
      content: "One last check?",
    });
    const queuedB = await a.call("send", {
      channel_id,
      type: "question",
      content: "Which one?",
    });
    for (const [c, msg] of [
      [a, queuedA],
      [b, queuedB],
    ] as const) {
      expect(
        (await c.call("diagnostics", { message_id: msg.id })).counts.pending,
      ).toBe(1);
    }
    expect((await account.revoke()).ok).toBe(true);
    await f.drain();
    expect(f.deliveries).toHaveLength(0);
    expect((await account.authorized()).status).toBe(401);
  } finally {
    await f.dispose();
  }
}, 90000);

it("dispatches as the shared account across fresh sessions and preserves independent agent routing", async () => {
  const f = await setup();
  try {
    const { connect, admin, project_id } = await provision(f);
    const a = await connect("Dispatcher", true, "read write claim", true);
    const b = await connect("Partner", false, "read write claim", true);
    const fresh =
      (session = randomUUID()) =>
      (name: string, args: Args = {}) =>
        a.call(name, args, session);
    const first = fresh(),
      second = fresh();
    const channel = await admin("create_channel", {
      name: "Public release",
      project_id,
    });
    const channel_id = channel.id;
    const ids = async () =>
      (await admin("participants")).items.map((p: Args) => p.id).sort();
    const before = await ids();
    for (const call of [first, second]) {
      expect(await call("me")).toMatchObject({ id: a.id });
      expect(await call("me")).not.toHaveProperty("conversation_id");
      expect(await call("registration_status")).toMatchObject({
        participation: "account",
        participant_id: a.id,
      });
      expect((await call("channels")).items).toContainEqual(
        expect.objectContaining({ id: channel_id }),
      );
    }
    await first("join_channel", { channel_id });
    const msg = await first("send", { channel_id, content: "Start release" });
    const reply = await second("send", {
      channel_id,
      content: "Continue release",
      reply_to: msg.id,
    });
    expect([msg.sender_id, reply.sender_id]).toEqual([a.id, a.id]);
    expect(await ids()).toEqual(before);
    expect((await a.call("subscriptions")).items).toEqual([]);
    const session = randomUUID();
    const worker = await b.call(
      "register_conversation",
      { name: "Builder" },
      session,
    );
    const reviewer = await a.call("register_conversation", {
      name: "Reviewer",
    });
    for (const [client, agent] of [
      [b, worker],
      [a, reviewer],
    ] as const) {
      await client.call(
        "join_channel",
        { channel_id, conversation_id: agent.conversation_id },
        client === b ? session : undefined,
      );
    }
    await b.call("join_channel", { channel_id });
    for (const [client, host, id] of [
      [b, undefined, b.id],
      [b, session, worker.id],
    ] as const) {
      expect(
        (await client.call("send", { channel_id, content: "Joined" }, host))
          .sender_id,
      ).toBe(id);
    }
    expect(
      (
        await a.call("send", {
          channel_id,
          content: "Reviewing",
          conversation_id: reviewer.conversation_id,
        })
      ).sender_id,
    ).toBe(reviewer.id);
    expect(
      (await first("participants", { q: "Builder" })).items,
    ).toContainEqual(expect.objectContaining({ id: worker.id }));
    const route = { conversation_id: worker.conversation_id };
    const mentions = await b.monitor(
      "message.mentioned",
      route,
      worker.id,
      session,
    );
    const assignments = await b.monitor(
      "task.assigned",
      route,
      worker.id,
      session,
    );
    const request = await first("send", {
      channel_id,
      content: "Please check",
      mentions: [worker.id],
    });
    expect(await mentions.receive()).toMatchObject({
      message_id: request.id,
      sender_id: a.id,
      channel_id,
    });
    expect((await b.call("inbox", {}, session)).items).toContainEqual(
      expect.objectContaining({ id: request.id, sender_id: a.id }),
    );
    const task = await second("create_task", {
      channel_id,
      project_id,
      title: "Check release",
      status: "ready",
      assignee_id: worker.id,
    });
    expect(task.creator_id).toBe(a.id);
    expect((await assignments.receive()).task_id).toBe(task.id);
    const claim = await b.call("claim_task", { id: task.id }, session);
    await b.call(
      "execution",
      { execution_id: claim.execution_id, action: "submit", result: "Checked" },
      session,
    );
    const later = fresh();
    expect(
      (await later("history", { thread_id: msg.id })).items.map(
        (m: Args) => m.id,
      ),
    ).toEqual(expect.arrayContaining([msg.id, reply.id]));
    expect(await later("task", { id: task.id })).toMatchObject({
      creator_id: a.id,
      assignee_id: worker.id,
      status: "completed",
    });
    const hidden = await admin("create_channel", {
      name: "Private",
      private: true,
    });
    expect(
      (await later("channels")).items.map((c: Args) => c.id),
    ).not.toContain(hidden.id);
    await admin("control", { action: "revoke", participant_id: reviewer.id });
    for (const extra of [
      { channel_id: hidden.id },
      { sender_id: b.id },
      route,
      { conversation_id: randomUUID() },
      { conversation_id: reviewer.conversation_id },
    ]) {
      const denied = await a.wire("tools/call", {
        name: "send",
        arguments: { channel_id, content: "Denied", ...extra },
      });
      expect(denied.result?.isError || denied.error?.code < 0).toBe(true);
    }
    await a.revoke();
    expect((await a.authorized()).status).toBe(401);
  } finally {
    await f.dispose();
  }
}, 60000);
