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

// Diagnostic filter only. A user agent can be spoofed and grants no trust.
// Never log arbitrary hosts, identifiers, userinfo, queries or fragments.
export function publicMuseCallback(req: Request, uris: unknown) {
  if (
    !/^Muse\/[0-9.]+$/.test(req.headers.get("User-Agent") ?? "") ||
    !Array.isArray(uris) ||
    uris.length !== 1
  )
    return;
  const value = uris[0];
  if (typeof value !== "string" || value.length > 512) return;
  const url = URL.parse(value);
  if (
    !url ||
    ![
      "agent.meta.ai",
      "meta.ai",
      "www.meta.ai",
      "muse.ai",
      "www.muse.ai",
    ].includes(url.hostname)
  )
    return;
  // Require a byte-for-byte canonical HTTPS URI and only public route words.
  if (value !== "https://" + url.hostname + url.pathname) return;
  if (
    /^\/(?:api\/|hatch\/|mcp\/|connectors?\/|oauth2?\/|auth\/){1,6}(?:callback|redirect)\/?$/.test(
      url.pathname,
    )
  )
    return value;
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
