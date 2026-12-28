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
        type: "external_agent",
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
    async function rpc(method: string, params: Args = {}) {
      const id = randomUUID();
      const metadata = modern
        ? { _meta: { "io.modelcontextprotocol/protocolVersion": version } }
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
      expect(data.error, method).toBeUndefined();
      if (modern) expect(data.result.resultType).toBe("complete");
      return data.result;
    }
    async function call(tool: string, args: Args = {}) {
      const result = await rpc("tools/call", { name: tool, arguments: args });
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
    async function monitor(eventName: string, filters: Args = {}) {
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
      const result = await rpc("events/subscribe", params);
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
        stop: () => rpc("events/unsubscribe", identity),
        async receive() {
          await drain();
          const next = deliveries.shift();
          expect(next).toMatchObject({
            url,
            subscription: result.id,
            event: { name: eventName, data: { participant_id: profile.id } },
          });
          return next!.event.data;
        },
      };
    }
    return {
      id: profile.id,
      call,
      rpc,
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
    secret: f.env.BOOTSTRAP_SECRET,
    async dispose() {
      outbound.mockRestore();
      await Promise.allSettled(pending);
      await f.dispose();
    },
  };
}

it("connects two independent OAuth grants via direct MCP, routes signed questions, replies and eligible queue work", async () => {
  const f = await setup();
  try {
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
    const connect = async (name: string, modern: boolean, scope: string) =>
      f.connection(
        server,
        client.client_id,
        name,
        (await admin("invite", { project_id })).invite,
        modern,
        scope,
      );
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
