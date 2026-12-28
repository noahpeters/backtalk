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
    const profile = await client.callTool({
      name: "get_profile",
      arguments: {},
    });
    assert.ok(!profile.isError && profile.structuredContent?.id);
    const account = await client.callTool({ name: "me", arguments: {} });
    assert.ok(
      !account.isError &&
        account.structuredContent?.id === profile.structuredContent.id,
    );
    const scopes = account.structuredContent.scopes;
    assert.ok(Array.isArray(scopes) && scopes.includes("read"));
    // The SDK normalizes unknown capabilities. Inspect the wire extension too.
    const handshake = await (await rpc(token, "initialize", hello)).json();
    assert.ok(handshake.result?.capabilities?.events);
    const catalog = await (await rpc(token, "events/list")).json();
    const events = catalog.result?.events;
    assert.ok(Array.isArray(events));
    if (!scopes.includes("write")) assert.equal(events.length, 0);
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
