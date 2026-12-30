import { drainPush } from "./delivery/push";
import { ordinaryLimit, publishLimit, readJson } from "./request";
import { ZodError } from "zod";
import { check, Fault, hash, one, run, type Env } from "./shared";
import { execute, reads, bootstrap, enroll, authenticate } from "./core";
import { deliverQueue, recover } from "./delivery";
import { recoverTasks } from "./tasks";
import { native } from "./native";
export { Room } from "./delivery";

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
async function bounded(req: Request) {
  if (!req.body || req.headers.has("content-length")) return req;
  const reader = req.body.getReader(),
    chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.byteLength;
    check(n <= ordinaryLimit, "Request too large", 413);
    chunks.push(value);
  }
  const buffer = new Uint8Array(n);
  let at = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, at);
    at += chunk.byteLength;
  }
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: buffer,
  });
}
async function route(req: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(req.url),
    path = url.pathname;
  if (path === "/health" || path === "/api/health") {
    const row = await one(
      env.DB,
      "SELECT count(*) n FROM sqlite_master WHERE name IN ('participants','deliveries','oauth_grants','tasks','task_candidates','qualified_reviewers','matching_events','conversation_bindings','push_jobs','push_tests')",
    );
    return json(
      {
        ok: row?.n === 10,
        version: 1,
        deployment: env.RELEASE?.id,
        bootstrap_enabled: !!env.BOOTSTRAP_SECRET,
        callbacks_configured: !!(
          env.DELIVERY_SECRET &&
          env.DELIVERY_SECRET.length >= 32 &&
          env.WEBHOOK_HOSTS?.trim()
        ),
      },
      row?.n === 10 ? 200 : 503,
    );
  }
  const integration =
    path === "/mcp" ||
    path.startsWith("/oauth/") ||
    path.startsWith("/.well-known/");
  if (!integration && !path.startsWith("/api/")) {
    const response = await env.ASSETS.fetch(req);
    const out = new Response(response.body, response);
    out.headers.set(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    );
    out.headers.set("Referrer-Policy", "no-referrer");
    out.headers.set("X-Content-Type-Options", "nosniff");
    return out;
  }
  const publish = path === "/api/publish" && req.method === "POST";
  const rpc = path === "/mcp" && req.method === "POST";
  check(
    Number(req.headers.get("content-length")) <=
      (publish || rpc ? publishLimit : ordinaryLimit),
    "Request too large",
    413,
  );
  if (integration && !rpc) req = await bounded(req);
  const action = path.slice(5),
    isPublic = action === "bootstrap" || action === "enroll";
  if (!path.startsWith("/.well-known/")) {
    const minute = Math.floor(Date.now() / 60000),
      ip = req.headers.get("cf-connecting-ip") ?? "local",
      sensitive = isPublic || path.startsWith("/oauth/");
    const key = await hash(ip + "|" + minute + "|" + sensitive);
    const rate = await one(
      env.DB,
      "INSERT INTO rate(bucket,count,expires_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count",
      key,
      (minute + 1) * 60000,
    );
    check(
      rate && rate.count <= (sensitive ? 60 : 1200),
      "Too many requests",
      429,
    );
  }
  if (integration) return native(req, env, ctx);
  check(
    !req.headers.get("origin") || req.headers.get("origin") === url.origin,
    "Cross-origin request",
    403,
  );
  const get = req.method === "GET";
  check(
    get ? reads.includes(action) : req.method === "POST",
    "Use POST for writes",
    405,
  );
  if (!get)
    check(
      req.headers.get("content-type")?.startsWith("application/json"),
      "Use application/json",
      415,
    );
  // Authenticate protected routes before parsing large bodies.
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const actor = !isPublic && token ? await authenticate(env, token) : null;
  if (!isPublic) check(actor, "Bearer credential required", 401);
  const args = get
    ? Object.fromEntries(url.searchParams)
    : await readJson(req, publish ? "publish" : "ordinary");
  check(
    args && typeof args === "object" && !Array.isArray(args),
    "Expected object",
  );
  if (!actor)
    return json(
      await (action === "bootstrap" ? bootstrap : enroll)(env, args),
      201,
    );
  const result = await execute(
    { env, ctx, db: env.DB, actor, request: req },
    action,
    args,
  );
  return result instanceof Response ? result : json(result);
}
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    try {
      const res = await route(req, env, ctx);
      if (res.status === 401 || res.status === 403)
        console.warn({ event: "access_denied", status: res.status });
      return res;
    } catch (e) {
      if (e instanceof Fault) {
        if (e.status === 401 || e.status === 403)
          console.warn({ event: "access_denied", status: e.status });
        return json({ error: e.message }, e.status);
      }
      if (e instanceof ZodError)
        return json(
          {
            error: e.issues
              .slice(0, 3)
              .map((i) => i.path.join(".") + " " + i.message)
              .join(", "),
          },
          400,
        );
      if (e instanceof SyntaxError || String(e).includes("D1_TYPE_ERROR"))
        return json({ error: "Invalid input" }, 400);
      console.error({
        event: "internal_error",
        category: e instanceof Error ? e.name : "unknown",
      });
      return json({ error: "Internal error" }, 500);
    }
  },
  queue: deliverQueue,
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    const now = Date.now();
    await Promise.all([
      recover(env),
      drainPush(env),
      recoverTasks(env, ctx),
      run(env.DB, "DELETE FROM rate WHERE expires_at<=?", now),
      run(env.DB, "DELETE FROM oauth_grants WHERE expires_at<=?", now),
      run(env.DB, "DELETE FROM invitations WHERE expires_at<=?", now),
    ]);
  },
};
