import {
  category,
  oauthTrace,
  publicMuseCallback,
  type Trace,
} from "./oauth-trace";
import { actorByHash, authenticate, enroll } from "../access";
import { z, ZodError } from "zod";
import {
  check,
  Fault,
  hash,
  one,
  run,
  uid,
  type Actor,
  type Env,
} from "../shared";

const scopes = ["read", "write", "claim"];
const grants = ["authorization_code", "refresh_token"];
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const noStore = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: noStore });
const random = () => uid().replaceAll("-", "") + uid().replaceAll("-", "");
const loopback =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?\/callback(?:\/[\w-]+)?$/;

function validRedirect(value: unknown, env: Env) {
  if (typeof value !== "string" || value.length > 512) return false;
  if (value === redirect || (loopback.test(value) && URL.canParse(value)))
    return true;
  const url = URL.parse(value);
  return (
    !!url &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !value.includes("#") &&
    !!env.MCP_REDIRECT_URIS?.split(",").some((uri) => uri.trim() === value)
  );
}

function isRegistered(value: string, uris: string[], env: Env) {
  if (!validRedirect(value, env)) return false;
  if (uris.includes(value)) return true;
  const u = new URL(value);
  if (!["127.0.0.1", "[::1]"].includes(u.hostname)) return false;
  u.port = "";
  return uris.includes(u.href);
}

export function challenge(origin: string) {
  const status = 401;
  return Response.json(
    { error: "invalid_token" },
    {
      status,
      headers: {
        ...noStore,
        "WWW-Authenticate":
          'Bearer resource_metadata="' +
          origin +
          '/.well-known/oauth-protected-resource/mcp", scope="read write claim"',
      },
    },
  );
}

export async function identify(
  env: Env,
  token: string,
  resource: string,
): Promise<Actor> {
  if (!token.startsWith("oa_")) return authenticate(env, token);
  const now = Date.now();
  const g = await one(
    env.DB,
    "SELECT id, parent_hash, client_id, scopes FROM oauth_grants WHERE access_hash=? AND resource=? AND access_expires_at>? AND expires_at>?",
    await hash(token),
    resource,
    now,
    now,
  );
  check(g, "Expired grant", 401);
  const actor = await actorByHash(env, g.parent_hash);
  const allowed = actor.scopes.filter((s) => g.scopes.split(" ").includes(s));
  check(allowed.includes("read"), "No read access", 401);
  return { ...actor, scopes: allowed, grant_id: g.id, client_id: g.client_id };
}

function failure(trace: Trace, error: string, status = 400) {
  if (trace) trace.error = error;
  return json({ error }, status);
}

function describeScope(value: unknown) {
  if (typeof value !== "string") return value == null ? "missing" : "other";
  const requested = value.trim().split(" ");
  return requested.every((s) => scopes.includes(s))
    ? scopes.filter((s) => requested.includes(s)).join(" ")
    : "other";
}

async function register(req: Request, env: Env, trace: Trace) {
  const data = await req.json<{
    redirect_uris: unknown[];
    token_endpoint_auth_method?: string;
    scope?: unknown;
  }>();
  const uris = data?.redirect_uris;
  if (trace) {
    trace.fields.client_auth = category(data?.token_endpoint_auth_method, [
      "none",
      "client_secret_basic",
      "client_secret_post",
      "private_key_jwt",
    ]);
    trace.fields.scope = describeScope(data?.scope);
    trace.fields.redirect_count = Array.isArray(uris) ? uris.length : 0;
    if (Array.isArray(uris) && uris.length && uris.length <= 10)
      trace.fields.all_https = uris.every(
        (uri) => typeof uri === "string" && uri.startsWith("https://"),
      );
  }
  if (
    !Array.isArray(uris) ||
    !uris.length ||
    uris.length > 10 ||
    !uris.every((uri) => validRedirect(uri, env))
  ) {
    if (trace) {
      const uri = publicMuseCallback(req, uris);
      if (uri) trace.fields.redirect_uri = uri;
    }
    return failure(trace, "invalid_redirect_uri");
  }
  if (
    data.token_endpoint_auth_method &&
    data.token_endpoint_auth_method !== "none"
  )
    return failure(trace, "invalid_client_metadata");
  const list = JSON.stringify([...new Set(uris)].sort());
  const id = "bt_" + (await hash(list));
  await run(
    env.DB,
    "INSERT OR IGNORE INTO oauth_clients(id,redirects) VALUES(?,?)",
    id,
    list,
  );
  return json(
    {
      client_id: id,
      redirect_uris: uris,
      grant_types: grants,
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: scopes.join(" "),
    },
    201,
  );
}

function form(callback: string, scope: string) {
  // Both interpolations are restricted to exact strings or safe ASCII by authorize.
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Backtalk</title>
<style>body{font:16px/1.5 system-ui;margin:10vh auto;width:min(90%,420px);color:#22283a}label,input,select,button{display:block;width:100%;box-sizing:border-box}label{margin:16px 0}input,select,button{padding:12px;border-radius:8px;border:1px solid #a9abb9;font:inherit}button{color:white;background:#463acc;cursor:pointer;border:none}button+button{margin-top:8px;background:#eff0fa;color:#27233a}code{overflow-wrap:anywhere}</style>
<h1>Connect Backtalk</h1>
<p>Authorize <code>${callback}</code> to ${scope.includes("write") ? "read and write" : "read"}${scope.includes("claim") ? " and claim tasks" : ""} as one participant. Only continue if you started this connection. Unregistered chats act as this participant, including access to its private channels. Independent agent registration is optional when enabled. All chats share the connection’s authority.</p>
<form method="post">
<label>Connect with<select name="mode"><option value="invite">A new participant invitation</option><option value="credential">An existing participant token</option></select></label>
<label>Invitation code, link or participant token<input name="credential" type="password" required autocomplete="off"></label>
<label>Name for new participant<input name="name" maxlength="80" placeholder="Example — Research"></label>
<label>Type for new participant<select name="type"><option value="chatgpt_conversation">ChatGPT conversation</option><option value="chatgpt_dot">ChatGPT dot</option><option value="codex_agent">Codex agent</option><option value="external_agent">External agent</option></select></label>
<button name="consent" value="allow">Authorize connection</button>
<button name="consent" value="deny" formnovalidate>Cancel</button></form></html>`,
    {
      headers: {
        ...noStore,
        // no-referrer sends Origin: null on browser form POSTs. Keep the
        // origin for CSRF validation without exposing the OAuth query string.
        "Referrer-Policy": "strict-origin",
        "Content-Type": "text/html;charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}

async function clientMetadata(id: string, env: Env) {
  try {
    // Workers rejects redirect: "error" at our compatibility date. Manual
    // mode exposes the 3xx so we can reject it without following Location.
    const response = await fetch(id, {
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 500 || response.status === 429)
      throw new Fault(503, "temporarily_unavailable");
    check(response.status === 200, "invalid_client");
    const result = z
      .object({
        client_id: z.literal(id),
        redirect_uris: z.array(z.string()).min(1),
        token_endpoint_auth_methods_supported: z.array(z.string()),
      })
      .safeParse(await response.json());
    check(
      result.success &&
        result.data.token_endpoint_auth_methods_supported.includes("none") &&
        result.data.redirect_uris.every((uri) => validRedirect(uri, env)),
      "invalid_client",
    );
    return result.data;
  } catch (err) {
    if (err instanceof Fault) throw err;
    if (err instanceof SyntaxError) throw new Fault(400, "invalid_client");
    throw new Fault(503, "temporarily_unavailable");
  }
}

async function authorize(req: Request, env: Env, u: URL, trace: Trace) {
  const q = u.searchParams,
    id = q.get("client_id"),
    uri = q.get("redirect_uri"),
    verifier = q.get("code_challenge"),
    resource = u.origin + "/mcp";
  const scope = q.get("scope")?.trim() || scopes.join(" ");
  check(
    id &&
      uri &&
      q.get("response_type") === "code" &&
      q.get("resource") === resource,
    "invalid_request",
  );
  if (
    [
      "https://chatgpt.com/oauth/client.json",
      "https://chatgpt.com/oauth/codex/client.json",
    ].includes(id)
  ) {
    // Fetch only these fixed HTTPS URLs. Never fetch arbitrary client IDs.
    const doc = await clientMetadata(id, env);
    await run(
      env.DB,
      "INSERT INTO oauth_clients(id,redirects) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET redirects=excluded.redirects",
      id,
      JSON.stringify(doc.redirect_uris),
    );
  }
  const client = await one(
    env.DB,
    "SELECT redirects FROM oauth_clients WHERE id=?",
    id,
  );
  check(
    client && isRegistered(uri, JSON.parse(client.redirects), env),
    "invalid_redirect_uri",
  );
  check(
    q.get("code_challenge_method") === "S256" &&
      verifier &&
      /^[\w-]{43}$/.test(verifier),
    "invalid_request",
  );
  const requested = scope.split(" ");
  check(
    requested.includes("read") && requested.every((s) => scopes.includes(s)),
    "invalid_scope",
  );
  if (req.method === "GET") return form(uri, scope);
  check(req.headers.get("Origin") === u.origin, "invalid_request", 403);
  const f = new URLSearchParams(await req.text());
  const dest = new URL(uri);
  dest.searchParams.set("iss", u.origin);
  if (q.has("state")) dest.searchParams.set("state", q.get("state")!);
  if (f.get("consent") === "allow") {
    let token = f.get("credential")?.trim();
    check(token, "invalid_request");
    if (f.get("mode") === "invite") {
      const invite = token.includes("#invite=")
        ? new URLSearchParams(token.split("#")[1]).get("invite")
        : token;
      const type = f.get("type") || "chatgpt_conversation";
      const platform =
        type === "codex_agent"
          ? "Codex"
          : type.startsWith("chatgpt_")
            ? "ChatGPT"
            : "External";
      check(
        [
          "codex_agent",
          "chatgpt_conversation",
          "chatgpt_dot",
          "external_agent",
        ].includes(type),
        "invalid_request",
      );
      const enrollment = await enroll(env, {
        name: f.get("name"),
        invite,
        type,
        platform,
      });
      token = enrollment.token;
    }
    const actor = await authenticate(env, token);
    const granted = scopes.filter(
      (s) => requested.includes(s) && actor.scopes.includes(s),
    );
    check(granted.includes("read"), "invalid_scope");
    const code = random();
    await run(
      env.DB,
      "INSERT INTO oauth_grants(id,parent_hash,client_id,resource,scopes,code_hash,redirect_uri,challenge,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",
      uid(),
      await hash(token!),
      id,
      resource,
      granted.join(" "),
      await hash(code),
      uri,
      verifier,
      Date.now() + 120000,
    );
    dest.searchParams.set("code", code);
  } else {
    if (trace) trace.error = "access_denied";
    dest.searchParams.set("error", "access_denied");
  }
  return new Response(null, {
    status: 303,
    headers: { ...noStore, Location: dest.href },
  });
}

async function pkce(verifier: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function token(req: Request, env: Env, resource: string, trace: Trace) {
  const q = new URLSearchParams(await req.text());
  const client = q.get("client_id"),
    type = q.get("grant_type");
  if (trace) {
    trace.fields.grant = category(type, grants);
    trace.fields.resource = resourceMatch(q, resource);
    trace.fields.verifier_present = q.has("code_verifier");
    trace.fields.client_auth = /^Basic /i.test(
      req.headers.get("Authorization") ?? "",
    )
      ? "client_secret_basic"
      : req.headers.has("Authorization")
        ? "other_header"
        : q.has("client_secret")
          ? "client_secret_post"
          : q.has("client_assertion")
            ? "assertion"
            : "none";
  }
  check(type && grants.includes(type), "unsupported_grant_type");
  const refresh = type === "refresh_token";
  check(
    client &&
      (q.get("resource") === resource || (refresh && !q.has("resource"))),
    "invalid_target",
  );
  const key = await hash(q.get(refresh ? "refresh_token" : "code") || "");
  const field = refresh ? "refresh_hash" : "code_hash";
  const grant = await one(
    env.DB,
    `SELECT * FROM oauth_grants WHERE ${field}=? AND client_id=? AND resource=? AND expires_at>?`,
    key,
    client,
    resource,
    Date.now(),
  );
  if (!grant) {
    if (refresh)
      await run(
        env.DB,
        "DELETE FROM oauth_grants WHERE client_id=? AND resource=? AND id=(SELECT grant_id FROM oauth_used WHERE token_hash=?)",
        client,
        resource,
        key,
      );
    return failure(trace, "invalid_grant");
  }
  if (!refresh) {
    const verifier = q.get("code_verifier");
    check(
      verifier &&
        /^[a-zA-Z0-9._~-]{43,128}$/.test(verifier) &&
        grant.redirect_uri === q.get("redirect_uri") &&
        grant.challenge === (await pkce(verifier)),
      "invalid_grant",
    );
  }
  await actorByHash(env, grant.parent_hash);
  const access = "oa_" + random(),
    next = "or_" + random();
  const now = Date.now();
  // Compare and swap the presented secret. Only the first exchange can succeed.
  const update = env.DB.prepare(
    `UPDATE oauth_grants SET code_hash=NULL,access_hash=?,access_expires_at=?,refresh_hash=?,expires_at=? WHERE id=? AND ${field}=? AND expires_at>?`,
  ).bind(
    await hash(access),
    now + 3600000,
    await hash(next),
    now + 30 * 86400000,
    grant.id,
    key,
    now,
  );
  const [result] = await env.DB.batch(
    refresh
      ? [
          update,
          env.DB.prepare(
            "INSERT OR IGNORE INTO oauth_used(token_hash,grant_id) SELECT ?,id FROM oauth_grants WHERE id=?",
          ).bind(key, grant.id),
        ]
      : [update],
  );
  if (!result.meta.changes) return failure(trace, "invalid_grant");
  return json({
    access_token: access,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: next,
    scope: grant.scopes,
  });
}

function resourceMatch(q: URLSearchParams, resource: string) {
  return !q.has("resource")
    ? "missing"
    : q.get("resource") === resource
      ? "exact"
      : "other";
}

export async function oauth(req: Request, env: Env) {
  const url = new URL(req.url);
  const trace = oauthTrace(req, env, url);
  if (!trace) return respond(req, env, url, trace);
  if (url.pathname === "/oauth/authorize") {
    const q = url.searchParams;
    trace.fields.resource = resourceMatch(q, url.origin + "/mcp");
    trace.fields.scope = describeScope(q.get("scope"));
    trace.fields.response_type = category(q.get("response_type"), ["code"]);
    trace.fields.pkce = category(q.get("code_challenge_method"), [
      "S256",
      "plain",
    ]);
    trace.fields.challenge_valid = /^[\w-]{43}$/.test(
      q.get("code_challenge") ?? "",
    );
    trace.fields.client = !q.get("client_id")
      ? "missing"
      : q.get("client_id")?.startsWith("https://")
        ? "https"
        : "opaque";
    trace.fields.redirect_present = !!q.get("redirect_uri");
  }
  const response = await respond(req, env, url, trace);
  trace.record(response.status, trace.error);
  return response;
}

async function respond(req: Request, env: Env, url: URL, trace: Trace) {
  const path = url.pathname,
    origin = url.origin,
    resource = origin + "/mcp";
  try {
    if (
      req.method === "GET" &&
      [
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource",
      ].includes(path)
    ) {
      return json({
        resource,
        authorization_servers: [origin],
        scopes_supported: scopes,
        bearer_methods_supported: ["header"],
      });
    }
    if (
      req.method === "GET" &&
      path === "/.well-known/oauth-authorization-server"
    ) {
      return json({
        issuer: origin,
        authorization_endpoint: origin + "/oauth/authorize",
        registration_endpoint: origin + "/oauth/register",
        token_endpoint: origin + "/oauth/token",
        revocation_endpoint: origin + "/oauth/revoke",
        grant_types_supported: grants,
        response_types_supported: ["code"],
        scopes_supported: scopes,
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (path === "/oauth/authorize" && ["GET", "POST"].includes(req.method))
      return await authorize(req, env, url, trace);
    if (req.method === "POST") {
      if (path === "/oauth/register") return await register(req, env, trace);
      if (path === "/oauth/token")
        return await token(req, env, resource, trace);
      if (path === "/oauth/revoke") {
        const q = new URLSearchParams(await req.text()),
          value = await hash(q.get("token") || "");
        await run(
          env.DB,
          "DELETE FROM oauth_grants WHERE client_id=? AND resource=? AND (access_hash=? OR refresh_hash=?)",
          q.get("client_id"),
          resource,
          value,
          value,
        );
        return new Response(null, { status: 200, headers: noStore });
      }
    }
    return failure(trace, "not_found", 404);
  } catch (e) {
    if (e instanceof SyntaxError || e instanceof ZodError)
      return failure(trace, "invalid_request");
    if (e instanceof Fault && e.status === 503)
      return failure(trace, "temporarily_unavailable", 503);
    if (e instanceof Fault && e.status === 403)
      return failure(trace, "access_denied", 403);
    if (e instanceof Fault)
      return failure(
        trace,
        e.message.startsWith("invalid_") ||
          e.message === "unsupported_grant_type"
          ? e.message
          : "access_denied",
      );
    throw e;
  }
}
