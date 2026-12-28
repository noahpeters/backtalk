import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
const base = new URL(process.argv[2] || process.env.BACKTALK_URL).origin;
const get = (path, method = "GET") =>
  fetch(base + path, {
    method,
    signal: AbortSignal.timeout(10000),
    redirect: "error",
  });
async function check() {
  const health = await get("/api/health");
  assert.equal(health.status, 200);
  const report = await health.json();
  assert.equal(report.ok, true);
  if (process.env.EXPECTED_VERSION)
    assert.equal(report.deployment, process.env.EXPECTED_VERSION);
  assert.match(await (await get("/setup")).text(), /id="root"/);
  assert.match(await (await get("/")).text(), /id="root"/);
  const challenge = await get("/mcp", "POST");
  assert.equal(challenge.status, 401);
  assert.ok(
    challenge.headers
      .get("www-authenticate")
      ?.includes(base + "/.well-known/oauth-protected-resource/mcp"),
  );
  assert.equal(
    (await (await get("/.well-known/oauth-protected-resource/mcp")).json())
      .resource,
    base + "/mcp",
  );
  assert.equal(
    (await (await get("/.well-known/oauth-authorization-server")).json())
      .issuer,
    base,
  );
  assert.equal((await get("/api/me")).status, 401);
}
for (let attempt = 0; ; attempt++) {
  try {
    await check();
    break;
  } catch (error) {
    if (attempt === 8) throw error;
    await pause(2000 * (attempt + 1));
  }
}
console.log(
  "Backtalk web, database schema, API boundary and MCP discovery checked at",
  base,
);
