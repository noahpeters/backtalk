// Read-only discovery. Add BACKTALK_TOKEN_FILE for the authenticated SDK
// handshake. No enrollment, message publication, subscriptions or model runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = new URL(process.argv[2] || process.env.BACKTALK_URL);
assert(
  !base.username &&
    !base.password &&
    !base.search &&
    !base.hash &&
    ["/", "/mcp"].includes(base.pathname),
  "Use the Backtalk origin or /mcp URL without credentials or query parameters",
);
assert(
  base.protocol === "https:" ||
    (base.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname)),
  "Use HTTPS or loopback",
);
const url = new URL("/mcp", base);
const localFetch = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : input, base);
  assert.equal(target.origin, base.origin);
  return fetch(target, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
};
async function rpc(token, method, params = {}) {
  return localFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
const hello = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "backtalk-smoke", version: "1" },
};
async function discovery() {
  const challenge = await rpc(null, "initialize", hello);
  assert.equal(challenge.status, 401);
  const metadata = challenge.headers
    .get("www-authenticate")
    ?.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(
    metadata,
    base.origin + "/.well-known/oauth-protected-resource/mcp",
  );
  const resource = await (await localFetch(metadata)).json();
  assert.equal(resource.resource, url.href);
  assert.deepEqual(resource.authorization_servers, [base.origin]);
  const server = await (
    await localFetch("/.well-known/oauth-authorization-server")
  ).json();
  assert.equal(server.issuer, base.origin);
  assert.equal(server.registration_endpoint, base.origin + "/oauth/register");
  assert.ok(server.code_challenge_methods_supported.includes("S256"));
  console.log("Verified direct MCP challenge and OAuth discovery at", url.href);
}
// Exercise the actual Worker fetch implementation against public metadata.
// Never authenticate, follow the callback, or send a credential to the form.
async function consent() {
  for (const [client_id, redirect_uri] of [
    [
      "https://chatgpt.com/oauth/client.json",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ],
    [
      "https://chatgpt.com/oauth/codex/client.json",
      "http://127.0.0.1:43187/callback",
    ],
  ]) {
    const state = crypto.randomUUID();
    const params = new URLSearchParams({
      client_id,
      redirect_uri,
      state,
      resource: url.href,
      scope: "read write claim",
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: Buffer.from(
        crypto.getRandomValues(new Uint8Array(32)),
      ).toString("base64url"),
    });
    const path = "/oauth/authorize?" + params;
    const page = await localFetch(path);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("referrer-policy"), "strict-origin");
    assert.match(await page.text(), /Connect Backtalk/);
    const cancel = await fetch(new URL(path, base), {
      method: "POST",
      headers: { Origin: base.origin },
      body: new URLSearchParams({ consent: "deny" }),
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(cancel.status, 303);
    const dest = new URL(cancel.headers.get("location"));
    assert.equal(dest.origin + dest.pathname, redirect_uri);
    assert.equal(dest.searchParams.get("state"), state);
    assert.equal(dest.searchParams.get("iss"), base.origin);
    assert.equal(dest.searchParams.get("error"), "access_denied");
    assert.ok(!dest.searchParams.has("code"));
    console.log("Verified OAuth consent and cancellation for", client_id);
  }
}
async function authenticated(file) {
  const token = readFileSync(file, "utf8").trim();
  assert(
    token && !/\s/.test(token),
    "Expected a single participant credential or OAuth access token",
  );
  const client = new Client(hello.clientInfo);
  try {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + token } },
      fetch: localFetch,
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(
      tools.some(
        (t) => t.name === "get_profile" && t._meta?.["openai/profile"],
      ),
    );
    assert.ok(tools.some((t) => t.name === "register_conversation"));
    const readiness = await client.callTool({
      name: "registration_status",
      arguments: {},
    });
    assert.ok(
      !readiness.isError &&
        readiness.structuredContent?.status &&
        readiness.structuredContent?.next_step,
    );
    assert.ok(!("conversation_id" in readiness.structuredContent));
    const profile = await client.callTool({
      name: "get_profile",
      arguments: {},
    });
    assert.ok(!profile.isError && profile.structuredContent?.id);
    const shared = tools.some(
      (t) => t.name === "me" && t.inputSchema.properties?.conversation_id,
    );
    const account = await client.callTool({ name: "me", arguments: {} });
    if (shared) {
      // Deliberately omit a session. Do not register or inspect a private chat.
      assert.ok(account.isError);
    } else {
      assert.ok(
        !account.isError &&
          account.structuredContent?.id === profile.structuredContent.id,
      );
    }
    const scopes = account.structuredContent?.scopes;
    if (!shared) assert.ok(Array.isArray(scopes) && scopes.includes("read"));
    // The SDK normalizes unknown capabilities. Inspect the wire extension too.
    const handshake = await (await rpc(token, "initialize", hello)).json();
    assert.ok(handshake.result?.capabilities?.events);
    const catalog = await (await rpc(token, "events/list")).json();
    const events = catalog.result?.events;
    assert.ok(Array.isArray(events));
    if (shared) {
      assert.ok(
        events.every((e) =>
          e.inputSchema.required?.includes("conversation_id"),
        ),
      );
      console.log(
        "Shared connection requires a conversation for participation.",
      );
    } else if (!scopes.includes("write")) assert.equal(events.length, 0);
    else {
      assert.ok(
        events.some(
          (e) => e.name === "message.created" && e.delivery.includes("webhook"),
        ),
      );
      assert.equal(
        events.some((e) => e.name === "task.available"),
        scopes.includes("claim"),
      );
    }
    console.log(
      "Verified SDK profile and discovery of",
      tools.length,
      "tools and",
      events.length,
      "events.",
    );
  } finally {
    await client.close();
  }
}
try {
  await discovery();
  if (process.argv.includes("--consent")) await consent();
  if (process.env.BACKTALK_TOKEN_FILE)
    await authenticated(process.env.BACKTALK_TOKEN_FILE);
  else
    console.log(
      "Authenticated checks skipped. Set BACKTALK_TOKEN_FILE to include them.",
    );
  console.log(
    "No callback, activation or conversational execution was tested.",
  );
} catch {
  console.error(
    "MCP check failed. Verify the endpoint, network, and credential if supplied.",
  );
  process.exitCode = 1;
}
