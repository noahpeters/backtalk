import { test, expect } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";

test("browser consent preserves the same-origin POST and completes PKCE without exposing the invitation", async ({
  page,
  request,
  baseURL,
}) => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    "Uses a disposable local workspace and an intercepted callback",
  );
  const issuer = new URL(baseURL!).origin;
  const resource = issuer + "/mcp";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const { client_id } = await (
    await request.post("/oauth/register", {
      data: {
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: "none",
      },
    })
  ).json();
  const owner = await (
    await request.post("/api/bootstrap", {
      data: {
        secret: process.env.BOOTSTRAP_SECRET,
        name: "Local owner",
        workspace: "OAuth browser test",
      },
    })
  ).json();
  const { invite } = await (
    await request.post("/api/invite", {
      headers: { Authorization: "Bearer " + owner.token },
      data: {},
    })
  ).json();
  const code_verifier = randomUUID() + randomUUID();
  const state = randomUUID();
  const params = new URLSearchParams({
    client_id,
    resource,
    redirect_uri,
    state,
    scope: "read write claim",
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(code_verifier)
      .digest("base64url"),
  });
  // Intercept before the browser could send a local code to an external host.
  await page.route("https://chatgpt.com/**", (route) =>
    route.fulfill({ body: "Local callback", contentType: "text/plain" }),
  );
  await page.goto("/oauth/authorize?" + params);
  await page
    .getByLabel("Invitation code, link or participant token")
    .fill(invite);
  await page.getByLabel("Name for new participant").fill("Test chat");
  const posted = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/oauth/authorize",
  );
  await page.getByRole("button", { name: "Authorize connection" }).click();
  const response = await posted;
  expect(await response.request().headerValue("origin")).toBe(issuer);
  expect(response.status()).toBe(303);
  const dest = new URL(response.headers().location);
  expect(dest.origin + dest.pathname).toBe(redirect_uri);
  expect(dest.searchParams.get("iss")).toBe(issuer);
  expect(dest.searchParams.get("state")).toBe(state);
  expect(dest.href.includes(invite)).toBe(false);
  const tokens = await request.post("/oauth/token", {
    form: {
      client_id,
      resource,
      redirect_uri,
      code_verifier,
      code: dest.searchParams.get("code")!,
      grant_type: "authorization_code",
    },
  });
  expect(tokens.status()).toBe(200);
  const { access_token } = await tokens.json();
  const profile = await request.post("/mcp", {
    headers: { Authorization: "Bearer " + access_token },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_profile", arguments: {} },
    },
  });
  expect((await profile.json()).result.structuredContent.name).toBe(
    "Test chat",
  );
});

test("Wrangler allows Muse's exact public callback and rejects a path mismatch", async ({
  request,
}) => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    "Exercise only the local Worker configuration",
  );
  const callback = "https://agent.meta.ai/api/hatch/oauth/callback";
  const register = (uri: string) =>
    request.post("/oauth/register", {
      data: {
        redirect_uris: [uri],
        token_endpoint_auth_method: "none",
        scope: "read write claim",
      },
    });
  expect((await register(callback)).status()).toBe(201);
  const mismatch = await register(callback + "/");
  expect(mismatch.status()).toBe(400);
  expect(await mismatch.json()).toEqual({ error: "invalid_redirect_uri" });
});
