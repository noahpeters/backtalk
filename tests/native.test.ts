import { createHash } from "node:crypto";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { native } from "../src/native";
import { bootstrap, authenticate, execute, enroll } from "../src/core";
import { fixture } from "./util";
import type { Args } from "../src/shared";

const origin = "https://backtalk.example";
const resource = origin + "/mcp";
const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
let f: Awaited<ReturnType<typeof fixture>>;
let owner: string;
let client_id: string;
function request(path: string, init?: RequestInit) {
  return native(new Request(origin + path, init), f.env, f.ctx);
}
const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: { Origin: origin },
  body: new URLSearchParams(values),
});
const dcr = (uri = redirect_uri) =>
  request("/oauth/register", {
    method: "POST",
    body: JSON.stringify({
      redirect_uris: [uri],
      token_endpoint_auth_method: "none",
    }),
  });
function rpc(
  access: string,
  method: string,
  params: Args = {},
  headers: Record<string, string> = {},
) {
  return request("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + access,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
async function call(access: string, name: string, args: Args = {}) {
  const res = await rpc(access, "tools/call", { name, arguments: args });
  const body = await res.json<Args>();
  expect(body.error).toBeUndefined();
  expect(body.result.isError, JSON.stringify(body.result.content)).toBe(false);
  return body.result.structuredContent;
}
const verifier = "X".repeat(48);
const authorizePath = (scope = "read write") =>
  "/oauth/authorize?" +
  new URLSearchParams({
    client_id,
    resource,
    scope,
    redirect_uri,
    state: "nonce",
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
async function code(
  credential = owner,
  mode = "credential",
  name = "Placeholder",
  scope = "read write",
) {
  const result = await request(
    authorizePath(scope),
    form({
      credential,
      consent: "allow",
      mode,
      name,
      type: "chatgpt_conversation",
    }),
  );
  expect(result.status).toBe(303);
  const dest = new URL(result.headers.get("Location")!);
  expect(dest.searchParams.get("iss")).toBe(origin);
  expect(dest.searchParams.get("state")).toBe("nonce");
  return dest.searchParams.get("code")!;
}
async function exchange(
  code: string,
  code_verifier = verifier,
  target = resource,
) {
  return (
    await request(
      "/oauth/token",
      form({
        client_id,
        resource: target,
        redirect_uri,
        code,
        code_verifier,
        grant_type: "authorization_code",
      }),
    )
  ).json<Args>();
}
async function refresh(refresh_token: string) {
  return (
    await request(
      "/oauth/token",
      form({ client_id, resource, refresh_token, grant_type: "refresh_token" }),
    )
  ).json<Args>();
}
beforeEach(async () => {
  f = await fixture();
  owner = (
    await bootstrap(f.env, {
      secret: f.env.BOOTSTRAP_SECRET,
      name: "Owner",
      workspace: "Testing",
    })
  ).token;
  client_id = (await (await dcr()).json<Args>()).client_id;
});
afterEach(async () => {
  await f.dispose();
});

it("supports a real SDK client over stateless Streamable HTTP and authenticated discovery", async () => {
  const denied = await request("/mcp");
  expect(denied.status).toBe(401);
  expect(denied.headers.get("WWW-Authenticate")).toContain(
    "/.well-known/oauth-protected-resource/mcp",
  );
  expect(
    await (await request("/.well-known/oauth-protected-resource/mcp")).json(),
  ).toMatchObject({ resource });
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: "Bearer " + owner } },
    fetch: async (input, init) =>
      native(new Request(input, init), f.env, f.ctx),
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  expect(
    tools.find((t) => t.name === "get_profile")?._meta?.["openai/profile"],
  ).toBe(true);
  const profile = await client.callTool({ name: "get_profile", arguments: {} });
  expect(profile.structuredContent).toEqual({
    id: expect.any(String),
    name: "Owner",
  });
  expect(client.getServerCapabilities()).toMatchObject({ tools: {} });
  // SDK 1.x strips unknown event extensions, so also check the wire payload.
  expect(
    await (
      await rpc(owner, "initialize", { protocolVersion: "2025-11-25" })
    ).json(),
  ).toMatchObject({ result: { capabilities: { events: {} } } });
  await client.close();
});

it("logs only authenticated discovery outcomes during the configured window", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const baseline = await (await rpc(owner, "tools/list")).json<Args>();
    for (const until of ["invalid", "Infinity", String(Date.now() - 1)]) {
      f.env.MCP_DISCOVERY_LOG_UNTIL_MS = until;
      await rpc(owner, "events/list");
    }
    f.env.MCP_DISCOVERY_LOG_UNTIL_MS = String(Date.now() + 60_000);
    const privateData = { _meta: { "openai/session": "private-session" } };
    await rpc("invalid", "events/list");
    await rpc(owner, "tools/call", { name: "get_profile", ...privateData });
    await rpc(owner, "events/subscribe", privateData);
    await rpc(owner, "unknown-private-method");
    expect(log).not.toHaveBeenCalled();

    const version = "2026-07-28";
    const modern = {
      _meta: { "io.modelcontextprotocol/protocolVersion": version },
    };
    const headers = {
      "MCP-Protocol-Version": version,
      "Mcp-Method": "server/discover",
    };
    await rpc(owner, "initialize", {
      protocolVersion: "2025-06-18",
      ...privateData,
    });
    await rpc(owner, "server/discover", modern, headers);
    const list = await (
      await rpc(owner, "tools/list", privateData)
    ).json<Args>();
    expect(list).toEqual(baseline);
    const events = await (
      await rpc(owner, "events/list", modern, {
        ...headers,
        "Mcp-Method": "events/list",
      })
    ).json<Args>();
    expect(events.result.events.length).toBeGreaterThan(0);
    const read = await exchange(
      await code(owner, "credential", "Reader", "read"),
    );
    await rpc(read.access_token, "events/list");
    await rpc(owner, "events/list", modern, headers);
    await rpc(
      owner,
      "tools/list",
      {},
      { "MCP-Protocol-Version": "private-header" },
    );
    const entry = (
      method: string,
      protocol_version: string | null,
      definition_count: number | null,
      http_status = 200,
      rpc_error: number | null = null,
    ) => [
      {
        event: "mcp_discovery",
        method,
        protocol_version,
        definition_count,
        http_status,
        rpc_error,
      },
    ];
    // Exact values and keys: no request IDs, metadata, arguments or error text.
    expect(log.mock.calls).toEqual([
      entry("initialize", "2025-06-18", null),
      entry("server/discover", version, null),
      entry("tools/list", null, baseline.result.tools.length),
      entry("events/list", version, events.result.events.length),
      entry("events/list", null, 0),
      entry("events/list", version, null, 400, -32020),
      entry("tools/list", "unsupported", null, 400, -32022),
    ]);
  } finally {
    log.mockRestore();
  }
});

it("advertises MCP Events on both protocol paths, validates metadata, schema and Origin", async () => {
  const version = "2026-07-28";
  const meta = { "io.modelcontextprotocol/protocolVersion": version };
  const headers = {
    "MCP-Protocol-Version": version,
    "Mcp-Method": "server/discover",
  };
  expect((await rpc(owner, "server/discover", {}, headers)).status).toBe(400);
  expect(
    await (
      await rpc(owner, "server/discover", { _meta: meta }, headers)
    ).json(),
  ).toMatchObject({
    result: { resultType: "complete", capabilities: { events: {} } },
  });
  expect(await (await rpc(owner, "events/list")).json()).toMatchObject({
    result: {
      events: expect.arrayContaining([
        expect.objectContaining({ name: "message.created" }),
      ]),
    },
  });
  expect(
    (await rpc(owner, "ping", {}, { Origin: "https://other.test" })).status,
  ).toBe(403);
  expect(
    await (
      await rpc(owner, "tools/call", {
        name: "me",
        arguments: { participant_id: "someone-else" },
      })
    ).json(),
  ).toMatchObject({ result: { isError: true } });
  expect(
    await (await rpc(owner, "tools/call", { name: "invite" })).json(),
  ).toMatchObject({ error: { code: -32602 } });
});

it("traces OAuth stages only during the window without recording private input", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const until of [
      undefined,
      "invalid",
      "Infinity",
      String(Date.now() - 1),
    ]) {
      f.env.MCP_OAUTH_LOG_UNTIL_MS = until;
      await dcr("https://private.example/route");
    }
    expect(log).not.toHaveBeenCalled();
    f.env.MCP_OAUTH_LOG_UNTIL_MS = String(Date.now() + 60_000);
    await request("/oauth/unknown");
    await request("/oauth/revoke", form({ client_id, token: "private" }));
    expect(log).not.toHaveBeenCalled();
    await request("/mcp", { method: "POST" });
    await request("/.well-known/oauth-protected-resource/mcp");
    await request("/.well-known/oauth-authorization-server");
    await request("/oauth/register", {
      method: "OPTIONS",
      headers: { Origin: "https://private.example" },
    });
    const register = (uri: string, method: string) =>
      request("/oauth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Cookie: "private",
        },
        body: JSON.stringify({
          redirect_uris: [uri],
          token_endpoint_auth_method: method,
          scope: "private",
          client_name: "private",
        }),
      });
    const rejected = await register(
      "https://private.example/route?key=private",
      "private",
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "invalid_redirect_uri" });
    expect(
      await (await register(redirect_uri, "client_secret_basic")).json(),
    ).toEqual({ error: "invalid_client_metadata" });
    const unknown = await request("/oauth/register", {
      method: "POST",
      body: "private",
    });
    expect(unknown.status).toBe(400);
    await dcr();
    const missing = new URL(origin + authorizePath());
    missing.searchParams.delete("resource");
    expect((await request(missing.pathname + missing.search)).status).toBe(400);
    await request(authorizePath("read private"));
    await request(
      authorizePath(),
      form({ consent: "deny", credential: "private" }),
    );
    const value = await code();
    expect((await exchange(value, "private")).error).toBe("invalid_grant");
    const issued = await exchange(value);
    expect(issued.scope).toBe("read write");
    const entries = log.mock.calls.map(([entry]) => entry);
    expect(entries.map((e) => [e.stage, e.http_status, e.error])).toEqual([
      ["mcp", 401, "invalid_token"],
      ["resource", 200, null],
      ["issuer", 200, null],
      ["register", 404, "not_found"],
      ["register", 400, "invalid_redirect_uri"],
      ["register", 400, "invalid_client_metadata"],
      ["register", 400, "invalid_request"],
      ["register", 201, null],
      ["authorize", 400, "invalid_request"],
      ["authorize", 400, "invalid_scope"],
      ["authorize", 303, "access_denied"],
      ["authorize", 303, null],
      ["token", 400, "invalid_grant"],
      ["token", 200, null],
    ]);
    expect(entries[4]).toEqual({
      event: "mcp_oauth",
      stage: "register",
      method: "POST",
      origin: "absent",
      content_type: "application/json",
      http_status: 400,
      error: "invalid_redirect_uri",
      redirect_count: 1,
      all_https: true,
      client_auth: "other",
      scope: "other",
    });
    expect(entries[5].client_auth).toBe("client_secret_basic");
    expect(entries[8]).toMatchObject({
      resource: "missing",
      pkce: "S256",
      challenge_valid: true,
    });
    expect(entries[13]).toMatchObject({
      resource: "exact",
      verifier_present: true,
      client_auth: "none",
    });
    const output = JSON.stringify(log.mock.calls);
    for (const secret of [
      "private",
      "nonce",
      owner,
      client_id,
      redirect_uri,
      origin,
      verifier,
      value,
      issued.access_token,
      issued.refresh_token,
      missing.searchParams.get("code_challenge")!,
    ])
      expect(output.includes(secret)).toBe(false);
    f.env.MCP_OAUTH_LOG_UNTIL_MS = String(Date.now() - 1);
    await dcr();
    expect(log.mock.calls).toHaveLength(entries.length);
  } finally {
    log.mockRestore();
  }
});

it("reports only a public rejected Muse callback and still requires an exact configured match", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const host = "https://" + "muse.ai";
  const uri = host + "/oauth/callback";
  const register = (redirect_uris: string[], agent = "Muse/1.0") =>
    request("/oauth/register", {
      method: "POST",
      headers: { "User-Agent": agent, "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris,
        scope: "read write claim",
        token_endpoint_auth_method: "none",
      }),
    });
  try {
    await register([uri]);
    expect(log).not.toHaveBeenCalled();
    f.env.MCP_OAUTH_LOG_UNTIL_MS = String(Date.now() + 60_000);
    const rejected = await register([uri]);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "invalid_redirect_uri" });
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: "register",
        error: "invalid_redirect_uri",
        redirect_uri: uri,
        client_auth: "none",
        scope: "read write claim",
        redirect_count: 1,
        all_https: true,
      }),
    );
    log.mockClear();
    await register([uri], "Other");
    await register([uri, uri]);
    for (const unsafe of [
      uri + "?private",
      uri + "#private",
      uri + "/private",
      host + "/private/callback",
      host + "/api/../oauth/callback",
      host + ".example/oauth/callback",
      host + ":443/oauth/callback",
      uri.replace("//", "//private@"),
      uri.replace("https:", "http:"),
    ])
      expect((await register([unsafe])).status).toBe(400);

    f.env.MCP_REDIRECT_URIS = [redirect_uri, uri].join(", ");
    expect((await register([uri])).status).toBe(201);
    expect((await register([uri + "?private"])).status).toBe(400);
    expect(log.mock.calls.every(([event]) => !("redirect_uri" in event))).toBe(
      true,
    );
    expect(JSON.stringify(log.mock.calls).includes("private")).toBe(false);
    expect((await register([uri + "/"])).status).toBe(400);
    f.env.MCP_OAUTH_LOG_UNTIL_MS = String(Date.now() - 1);
    log.mockClear();
    await register([uri + "/"]);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it("keeps the pinned Codex client and its registered loopback path bound to S256 and the MCP resource", async () => {
  client_id = "https://chatgpt.com/oauth/codex/client.json";
  const loopback = "http://127.0.0.1/callback";
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input) => {
      expect(input).toBe(client_id);
      return Response.json({
        client_id,
        redirect_uris: [loopback],
        token_endpoint_auth_methods_supported: ["none"],
      });
    });
  try {
    const path = new URL(origin + authorizePath());
    path.searchParams.set("redirect_uri", "http://127.0.0.1:4177/callback");
    const get = () => request(path.pathname + path.search);
    expect((await get()).status).toBe(200);
    path.searchParams.set("code_challenge_method", "plain");
    expect((await get()).status).toBe(400);
    path.searchParams.set("code_challenge_method", "S256");
    path.searchParams.set(
      "redirect_uri",
      "http://127.0.0.1:4177/callback/other",
    );
    expect(await (await get()).json()).toEqual({
      error: "invalid_redirect_uri",
    });
  } finally {
    mock.mockRestore();
  }
});

it("enforces PKCE, exact redirect and audience, rotates refresh tokens and detects reuse", async () => {
  expect((await dcr("https://attacker.test/callback")).status).toBe(400);
  expect((await dcr("http://127.0.0.1:4177/callback")).status).toBe(201);
  f.env.MCP_REDIRECT_URIS = "https://client.example/oauth/finish";
  expect((await dcr("https://client.example/oauth/finish")).status).toBe(201);
  expect(
    (await dcr("https://client.example/oauth/finish?next=bad")).status,
  ).toBe(400);
  expect(
    (
      await request(authorizePath(), {
        ...form({}),
        headers: { Origin: "https://attacker.test" },
      })
    ).status,
  ).toBe(403);
  expect((await request(authorizePath())).status).toBe(200);
  const value = await code();
  expect((await exchange(value, "Z".repeat(48))).error).toBe("invalid_grant");
  expect((await exchange(value, verifier, origin + "/api")).error).toBe(
    "invalid_target",
  );
  const issued = await exchange(value);
  expect(issued.scope).toBe("read write");
  expect((await exchange(value)).error).toBe("invalid_grant");
  const profile = await call(issued.access_token, "get_profile");
  const rotated = await refresh(issued.refresh_token);
  expect(rotated.refresh_token).not.toBe(issued.refresh_token);
  expect((await rpc(issued.access_token, "ping")).status).toBe(401);
  expect(await call(rotated.access_token, "get_profile")).toEqual(profile);
  expect((await refresh(issued.refresh_token)).error).toBe("invalid_grant");
  expect((await rpc(rotated.access_token, "ping")).status).toBe(401);
});

it("distinguishes two invitation-based OAuth connections, threads replies, enforces read-only grants and revokes", async () => {
  async function connection(name: string) {
    const { invite } = await execute(
      {
        env: f.env,
        db: f.db,
        ctx: f.ctx,
        actor: await authenticate(f.env, owner),
        request: new Request(resource),
      },
      "invite",
      {},
    );
    return (await exchange(await code(invite, "invite", name))).access_token;
  }
  const a = await connection("Writer"),
    b = await connection("Reader");
  const bp = await call(b, "get_profile");
  expect(bp.id).not.toBe((await call(a, "get_profile")).id);
  const { channel_id, message } = await call(a, "direct", {
    recipients: [bp.id],
    content: "Where?",
    type: "question",
    expects_response: true,
  });
  const { items } = await call(b, "inbox");
  expect(items[0].id).toBe(message.id);
  const reply = await call(b, "send", {
    channel_id,
    reply_to: message.id,
    type: "answer",
    content: "Here",
  });
  expect(
    (await call(a, "history", { thread_id: message.id })).items.map(
      (m: Args) => m.id,
    ),
  ).toContain(reply.id);
  const read = await exchange(await code(owner, "credential", "Owner", "read"));
  expect(
    await (
      await rpc(read.access_token, "tools/call", {
        name: "register",
        arguments: { name: "Other" },
      })
    ).json(),
  ).toMatchObject({ result: { isError: true } });
  expect(
    (await request("/oauth/revoke", form({ client_id, token: a }))).status,
  ).toBe(200);
  expect((await rpc(a, "ping")).status).toBe(401);
  expect((await rpc(b, "ping")).status).toBe(200);
});
it("accepts only pinned CIMD metadata and binds a native subscription and task claim to its grant", async () => {
  client_id = "https://chatgpt.com/oauth/client.json";
  f.env.WEBHOOK_HOSTS = "mock.example";
  const url = "https://mock.example/receiver";
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      if (input === client_id)
        return Response.json({
          client_id,
          redirect_uris: [redirect_uri],
          token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        });
      if (input === url) {
        const body = JSON.parse(String(init?.body));
        return Response.json({ challenge: body.challenge });
      }
      throw Error("Unexpected destination");
    });
  try {
    const { access_token } = await exchange(
      await code(owner, "credential", "Owner", "read write claim"),
    );
    const params = {
      name: "message.created",
      arguments: { direct: true },
      delivery: {
        mode: "webhook",
        url,
        secret: "whsec_" + btoa(crypto.randomUUID()),
      },
    };
    const sub = await (
      await rpc(access_token, "events/subscribe", params)
    ).json<Args>();
    expect(sub.result).toMatchObject({
      id: expect.any(String),
      cursor: expect.any(String),
    });
    expect((await call(access_token, "subscriptions")).items[0].mode).toBe(
      "mcp_events",
    );
    const next = await call(access_token, "create_task", {
      title: "Native",
      status: "ready",
    });
    const limited = await exchange(await code());
    expect(
      await (
        await rpc(limited.access_token, "tools/call", {
          name: "claim_task",
          arguments: { id: next.id },
        })
      ).json(),
    ).toMatchObject({ result: { isError: true } });
    const t = await call(access_token, "claim_task", { id: next.id });
    const finished = await call(access_token, "execution", {
      execution_id: t.execution_id,
      action: "submit",
      result: "Checked",
    });
    expect(finished.status).toBe("completed");
    expect(
      await (await rpc(access_token, "events/unsubscribe", params)).json(),
    ).toMatchObject({ result: {} });
  } finally {
    mock.mockRestore();
  }
}, 30000);

it("rejects metadata redirects and malformed documents and handles provider outages without a 500", async () => {
  client_id = "https://chatgpt.com/oauth/client.json";
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://untrusted.example/metadata" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ client_id, redirect_uris: [redirect_uri] }),
    )
    .mockRejectedValueOnce(new TypeError("network unavailable"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  try {
    for (const status of [400, 400, 503, 503]) {
      const response = await request(authorizePath());
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: status === 400 ? "invalid_client" : "temporarily_unavailable",
      });
    }
    expect(mock).toHaveBeenCalledTimes(4);
    for (const [url, init] of mock.mock.calls) {
      expect(url).toBe(client_id);
      expect(init?.redirect).toBe("manual");
    }
  } finally {
    mock.mockRestore();
  }
});

it("converts an existing grant, keeps bindings through refresh and fails closed on missing or mismatched session data", async () => {
  const c = {
    ...f,
    actor: await authenticate(f.env, owner),
    request: new Request(resource),
  };
  const shared = await exchange(
    await code((await execute(c, "invite", {})).invite, "invite", "Connection"),
  );
  const account = await call(shared.access_token, "get_profile");
  expect(await call(shared.access_token, "registration_status")).toMatchObject({
    account_name: "Connection",
    status: "owner_setup_required",
  });
  const denied = await rpc(shared.access_token, "tools/call", {
    name: "register_conversation",
    arguments: { name: "Must not rename" },
  });
  expect((await denied.json<Args>()).result.isError).toBe(true);
  expect(await call(shared.access_token, "get_profile")).toEqual(account);
  const enrollmentTools = async () =>
    (
      await (await rpc(shared.access_token, "tools/list")).json<Args>()
    ).result.tools.filter((t: Args) =>
      ["registration_status", "register_conversation"].includes(t.name),
    );
  const before = await enrollmentTools();
  expect(before.map((t: Args) => t.annotations.readOnlyHint)).toEqual([
    true,
    false,
  ]);
  await execute(c, "control", {
    action: "enable_conversations",
    participant_id: account.id,
  });
  const session = crypto.randomUUID();
  const invoke = async (
    token: string,
    name: string,
    args: Args = {},
    host?: string,
  ) => {
    const reply = await rpc(token, "tools/call", {
      name,
      arguments: args,
      ...(host ? { _meta: { "openai/session": host } } : {}),
    });
    return (await reply.json<Args>()).result;
  };
  expect(await enrollmentTools()).toEqual(before);
  const status = async (host: string, args: Args = {}) =>
    (await invoke(shared.access_token, "registration_status", args, host))
      .structuredContent;
  expect(await status(session)).toMatchObject({
    status: "ready",
    session_available: true,
  });
  expect((await invoke(shared.access_token, "inbox")).isError).toBe(false);
  const registration = () =>
    invoke(
      shared.access_token,
      "register",
      { name: "Research", responsibilities: ["Analysis"] },
      session,
    );
  const [left, right] = await Promise.all([registration(), registration()]);
  expect(left.isError).toBe(false);
  expect(right.structuredContent.id).toBe(left.structuredContent.id);
  const child = left.structuredContent;
  expect(child.conversation_binding).toBe("session_match");
  expect(child.responsibilities).toEqual(["Analysis"]);
  const enrolled = await status(session);
  expect(enrolled).toMatchObject({
    status: "registered",
    participant_id: child.id,
  });
  for (const secret of [session, child.conversation_id])
    expect(JSON.stringify(enrolled)).not.toContain(secret);
  expect(
    (
      await status(crypto.randomUUID(), {
        conversation_id: child.conversation_id,
      })
    ).status,
  ).toBe("mismatch");
  expect((await status(crypto.randomUUID())).status).toBe("ready");
  const refreshed = await refresh(shared.refresh_token);
  const registered = (await invoke(refreshed.access_token, "me", {}, session))
    .structuredContent;
  expect(registered.id).toBe(child.id);
  expect(registered.conversation_id).toBe(child.conversation_id);
  const me = (route: string, host?: string) =>
    invoke(refreshed.access_token, "me", { conversation_id: route }, host);
  for (const result of [
    await me(child.conversation_id),
    await me(child.id, session),
    await me(child.conversation_id, crypto.randomUUID()),
  ])
    expect(result.isError).toBe(true);
  const directory = await execute(c, "participants", {});
  expect(
    directory.items.filter((p: Args) => p.conversation_child),
  ).toHaveLength(1);
  for (const secret of [session, child.conversation_id, "managed_"])
    expect(JSON.stringify(directory)).not.toContain(secret);
  await expect(
    execute(c, "rotate", { participant_id: child.id }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    execute(c, "control", {
      action: "enable_conversations",
      participant_id: child.id,
    }),
  ).rejects.toMatchObject({ status: 403 });
  await execute(c, "control", { action: "pause", participant_id: account.id });
  expect((await me(child.conversation_id, session)).isError).toBe(true);
  expect(
    (await call(refreshed.access_token, "registration_status")).status,
  ).toBe("paused");
  await execute(c, "control", { action: "resume", participant_id: account.id });
  expect((await me(child.conversation_id, session)).isError).toBe(false);
  await execute(c, "control", { action: "revoke", participant_id: child.id });
  expect(
    (await invoke(refreshed.access_token, "me", {}, session)).isError,
  ).toBe(true);
  expect(
    (
      await invoke(
        refreshed.access_token,
        "register",
        { name: "Recreate" },
        session,
      )
    ).isError,
  ).toBe(true);
  expect(
    (
      await invoke(
        refreshed.access_token,
        "register",
        { name: "Another" },
        crypto.randomUUID(),
      )
    ).isError,
  ).toBe(false);
}, 60000);

it("limits explicit enrollment by account, permissions and budget without granting access by public ID", async () => {
  const c = {
    ...f,
    actor: await authenticate(f.env, owner),
    request: new Request(resource),
  };
  await expect(
    execute(c, "invite", { role: "observer", conversation_account: true }),
  ).rejects.toThrow();
  await expect(
    execute(c, "control", {
      action: "enable_conversations",
      participant_id: c.actor.id,
    }),
  ).rejects.toMatchObject({ status: 403 });
  await execute(c, "policy", { registrations: 1 });
  const connect = async () => {
    const invite = await execute(c, "invite", {
      role: "communicator",
      conversation_account: true,
    });
    return (await exchange(await code(invite.invite, "invite", "Shared")))
      .access_token;
  };
  const a = await connect(),
    b = await connect();
  const invite = await execute(c, "invite", { conversation_account: true });
  const bearer = await enroll(f.env, {
    name: "Account",
    invite: (await execute(c, "invite", { conversation_account: true })).invite,
  });
  expect((await call(bearer.token, "me")).id).toBe(
    (await call(bearer.token, "get_profile")).id,
  );
  const invalid = await rpc(bearer.token, "tools/call", {
    name: "me",
    arguments: { conversation_id: crypto.randomUUID() },
  });
  expect((await invalid.json<Args>()).result.isError).toBe(true);
  const read = await exchange(
    await code(invite.invite, "invite", "Read only", "read"),
  );
  expect(
    (await call(read.access_token, "channels")).items.length,
  ).toBeGreaterThan(0);
  expect(
    (
      await (
        await rpc(read.access_token, "tools/call", {
          name: "create_task",
          arguments: { title: "Denied" },
        })
      ).json<Args>()
    ).result.isError,
  ).toBe(true);
  expect((await call(read.access_token, "registration_status")).status).toBe(
    "write_required",
  );
  expect(await call(a, "registration_status")).toMatchObject({
    status: "ready",
    session_available: false,
  });
  expect((await call(a, "me")).id).toBe((await call(a, "get_profile")).id);
  const chat = await call(a, "register_conversation", { name: "One" });
  expect((await call(a, "registration_status")).status).toBe("rate_limited");
  expect(
    await call(a, "registration_status", {
      conversation_id: chat.conversation_id,
    }),
  ).toMatchObject({ status: "registered", participant_id: chat.id });
  expect(
    (
      await call(b, "registration_status", {
        conversation_id: chat.conversation_id,
      })
    ).status,
  ).toBe("mismatch");
  expect(chat.scopes).toEqual(["read", "write"]);
  expect(chat.conversation_binding).toBe("explicit_route");
  expect(
    (await call(a, "me", { conversation_id: chat.conversation_id })).id,
  ).toBe(chat.id);
  for (const [token, tool, args] of [
    [a, "me", { conversation_id: chat.id }],
    [a, "me", { conversation_id: crypto.randomUUID() }],
    [a, "claim_task", { conversation_id: chat.conversation_id }],
    [b, "me", { conversation_id: chat.conversation_id }],
    [a, "register", { name: "Over budget" }],
  ] as const) {
    const reply = await (
      await rpc(token, "tools/call", { name: tool, arguments: args })
    ).json<Args>();
    expect(reply.result.isError).toBe(true);
  }
  expect((await call(b, "register", { name: "One" })).id).not.toBe(chat.id);
}, 60000);

it("publishes 20 MiB over authenticated MCP and reads aligned and unaligned pages", async () => {
  const { access_token } = await exchange(await code());
  const channel_id = (await call(access_token, "channels")).items[0].id;
  const data = Buffer.alloc(20 * 1024 ** 2, "test123").toString("base64");
  const { id, size } = await call(access_token, "publish", {
    channel_id,
    name: "large.bin",
    data,
  });
  expect(size).toBe(20 * 1024 ** 2);
  for (const offset of [0, 16384, 16385, data.length - 51, data.length]) {
    const page = await call(access_token, "artifact", { id, offset });
    expect(page.data).toBe(data.slice(offset, offset + 16384));
    expect(page.next).toBe(
      offset + 16384 < data.length ? offset + 16384 : null,
    );
  }
  const small = data.slice(0, 48000);
  const file = await call(access_token, "publish", {
    channel_id,
    name: "pages.bin",
    data: small,
  });
  let offset: number | null = 0,
    full = "";
  do {
    const page = await call(access_token, "artifact", { id: file.id, offset });
    full += page.data;
    offset = page.next;
  } while (offset !== null);
  expect(full === small).toBe(true);
}, 30000);
