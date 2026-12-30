export interface Env {
  RELEASE?: { id: string };
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
  EVENTS: Queue;
  BOOTSTRAP_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  DELIVERY_SECRET?: string;
  WEBHOOK_HOSTS?: string;
  MCP_REDIRECT_URIS?: string;
  MCP_DISCOVERY_LOG_UNTIL_MS?: string;
  MCP_OAUTH_LOG_UNTIL_MS?: string;
}
export type Args = Record<string, any>;
export interface Actor extends Args {
  id: string;
  workspace_id: string;
  role: string;
  scopes: string[];
}
export interface Context {
  env: Env;
  db: D1Database;
  actor: Actor;
  ctx: ExecutionContext;
  request: Request;
}
export class Fault extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function check(ok: unknown, msg: string, status = 400): asserts ok {
  if (!ok) throw new Fault(status, msg);
}
export const uid = () => crypto.randomUUID();
export const hash = async (s: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
export const one = (db: D1Database, sql: string, ...params: unknown[]) =>
  db
    .prepare(sql)
    .bind(...params)
    .first<Args>();
export const all = async (db: D1Database, sql: string, ...params: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...params)
      .all<Args>()
  ).results;
export const run = (db: D1Database, sql: string, ...params: unknown[]) =>
  db
    .prepare(sql)
    .bind(...params)
    .run();
