import type { Env } from "../shared";

const stages = new Map([
  ["/mcp", "mcp"],
  ["/.well-known/oauth-protected-resource/mcp", "resource"],
  ["/.well-known/oauth-protected-resource", "resource_root"],
  ["/.well-known/oauth-authorization-server", "issuer"],
  ["/oauth/register", "register"],
  ["/oauth/authorize", "authorize"],
  ["/oauth/token", "token"],
]);

const errors = [
  "invalid_redirect_uri",
  "invalid_client_metadata",
  "invalid_client",
  "invalid_request",
  "invalid_scope",
  "invalid_target",
  "invalid_grant",
  "unsupported_grant_type",
  "access_denied",
  "temporarily_unavailable",
  "not_found",
  "invalid_token",
];

export function category(value: unknown, allowed: string[]) {
  if (value == null) return "missing";
  return typeof value === "string" && allowed.includes(value) ? value : "other";
}

// Never copy arbitrary request values, URLs or exception messages into a trace.
export function oauthTrace(req: Request, env: Env, url: URL) {
  const until = env.MCP_OAUTH_LOG_UNTIL_MS;
  if (!until || !/^\d{13}$/.test(until) || Number(until) <= Date.now()) return;
  const stage = stages.get(url.pathname);
  if (!stage) return;
  const origin = req.headers.get("Origin");
  const fields: Record<string, string | number | boolean> = {};
  return {
    fields,
    error: null as string | null,
    record(status: number, error?: unknown) {
      if (Number(until) <= Date.now()) return;
      console.log({
        event: "mcp_oauth",
        stage,
        method: category(req.method, ["GET", "POST", "OPTIONS", "HEAD"]),
        origin:
          origin === null ? "absent" : origin === url.origin ? "same" : "other",
        content_type: category(
          req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase(),
          ["application/json", "application/x-www-form-urlencoded"],
        ),
        http_status: status,
        error: error == null ? null : category(error, errors),
        ...fields,
      });
    },
  };
}

export type Trace = ReturnType<typeof oauthTrace>;
