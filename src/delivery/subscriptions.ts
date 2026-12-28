import { z } from "zod";
import {
  type Actor,
  type Args,
  type Env,
  Fault,
  check,
  hash,
  one,
} from "../shared";
import {
  type Destination,
  EndpointError,
  open,
  seal,
  target,
  validSecret,
  verify,
} from "./webhook";

import {
  eventName,
  events,
  conversationEvents,
  permitted,
  filters,
} from "./catalog";
import { position, replay, checkpoint, resume, parsePosition } from "./replay";
const ttl = z.int().positive().nullable().optional();
const options = z.strictObject({
  event_name: eventName.default("message.created"),
  mode: z.enum(["inbox", "webhook", "mcp_events"]).default("inbox"),
  url: z.string().min(1).max(4096).optional(),
  secret: z.string().max(100).refine(validSecret).optional(),
  filters: filters.default({}),
  batch_minutes: z.int().min(0).max(1440).default(0),
  quiet_start: z.int().min(0).max(23).optional(),
  quiet_end: z.int().min(0).max(23).optional(),
  ttl_ms: ttl,
});
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  check(result.success, "Invalid event name, filters or delivery parameters");
  return result.data;
};
const month = 30 * 86400000;

async function authorize(
  db: D1Database,
  actor: Actor,
  f: z.infer<typeof filters>,
) {
  if (f.project_id)
    check(
      await one(
        db,
        "SELECT 1 FROM projects WHERE workspace_id=? AND id=?",
        actor.workspace_id,
        f.project_id,
      ),
      "Project unavailable",
      403,
    );
  if (f.queue_id)
    check(
      await one(
        db,
        "SELECT 1 FROM task_queues WHERE workspace_id=? AND id=? AND (? IS NULL OR project_id=?)",
        actor.workspace_id,
        f.queue_id,
        f.project_id ?? null,
        f.project_id ?? null,
      ),
      "Queue unavailable",
      403,
    );
  if (f.task_id)
    check(
      await one(
        db,
        `SELECT 1 FROM tasks t JOIN channel_members cm ON cm.channel_id=t.channel_id AND cm.participant_id=?
      WHERE t.workspace_id=? AND t.id=? AND (? IS NULL OR t.queue_id=?) AND (? IS NULL OR t.project_id=?)`,
        actor.id,
        actor.workspace_id,
        f.task_id,
        f.queue_id ?? null,
        f.queue_id ?? null,
        f.project_id ?? null,
        f.project_id ?? null,
      ),
      "Task unavailable",
      403,
    );
  if (f.channel_id || f.thread_id)
    check(
      await one(
        db,
        `SELECT 1 FROM channels c JOIN channel_members cm ON cm.channel_id=c.id
    WHERE cm.participant_id=? AND c.workspace_id=? AND (? IS NULL OR c.id=?)
    AND (? IS NULL OR c.project_id=?) AND (? IS NULL OR EXISTS(
    SELECT 1 FROM messages WHERE id=? AND channel_id=c.id AND thread_id=id))`,
        actor.id,
        actor.workspace_id,
        f.channel_id ?? null,
        f.channel_id ?? null,
        f.project_id ?? null,
        f.project_id ?? null,
        f.thread_id ?? null,
        f.thread_id ?? null,
      ),
      "Channel or thread unavailable",
      403,
    );
}

async function identity(actor: Actor, o: z.infer<typeof options>) {
  // Zod's strict, flat schema emits properties in declared order.
  return (
    "sub_" +
    (await hash(
      JSON.stringify([actor.id, o.mode, o.event_name, o.filters, o.url]),
    ))
  );
}

export async function subscribe(
  env: Env,
  actor: Actor,
  args: Args,
  native = false,
  cursor?: string | null,
  maxAgeMs?: number,
) {
  const db = env.DB;
  const o = parse(options, args);
  check(
    native === (o.mode === "mcp_events"),
    "Use events/subscribe for MCP events",
  );
  check(
    (o.quiet_start === undefined && o.quiet_end === undefined) ||
      (o.quiet_start !== undefined &&
        o.quiet_end !== undefined &&
        o.quiet_end !== o.quiet_start),
    "Set two different quiet hours",
  );
  check(permitted(actor, o.event_name), "Missing event permission", 403);
  await authorize(db, actor, o.filters);
  if (o.mode === "inbox")
    check(
      !o.url && !o.secret && !o.batch_minutes && o.quiet_start === undefined,
      "Inbox feeds do not use callbacks or schedules",
    );
  else {
    check(o.url && o.secret, "Callback URL and whsec_ signing secret required");
    o.url = target(env, o.url);
    check(actor.token_hash || actor.grant_id, "Credential required", 401);
  }
  const id = await identity(actor, o);
  const after = cursor == null ? null : await parsePosition(db, id, cursor);
  let verifiedKey: string | null = null;
  let callback: string | null = null;
  let verified: number | null = null;
  if (o.url && o.secret) {
    verifiedKey = await hash(JSON.stringify([actor.id, o.url, o.secret]));
    const cached = await one(
      db,
      `SELECT verified_at FROM subscriptions WHERE participant_id=? AND verified_key=? AND disabled=0 AND verified_at>? AND (expires_at IS NULL OR expires_at>?) ORDER BY verified_at DESC LIMIT 1`,
      actor.id,
      verifiedKey,
      Date.now() - 600000,
      Date.now(),
    );
    verified = cached?.verified_at ?? null;
    const existing = await one(
      db,
      "SELECT callback,verified_at FROM subscriptions WHERE id=? AND disabled=0 AND (expires_at IS NULL OR expires_at>?)",
      id,
      Date.now(),
    );
    const previous = existing && (await open(env, id, existing.callback));
    let destination: Destination = { url: o.url, secret: o.secret };
    if (previous?.secret === o.secret) {
      if (previous.rotateUntil && previous.rotateUntil > Date.now())
        destination = previous;
    } else if (previous) {
      destination.previous = previous.secret;
      destination.rotateUntil = Date.now() + 300000;
    }
    callback = await seal(env, id, destination);
    if (!verified) {
      await verify(env, destination, id);
      verified = Date.now();
    }
  }
  const now = Date.now();
  const expires =
    o.ttl_ms === null ? null : now + Math.min(o.ttl_ms ?? month, month);
  const statements = [
    db
      .prepare(
        `INSERT INTO subscriptions
    (id,participant_id,mode,filters,token_hash,grant_id,callback,verified_at,created_at,expires_at,batch_minutes,quiet_start,quiet_end,event_name,verified_key,replay_floor)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT coalesce(max(seq),0) FROM messages))
    ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash, grant_id=excluded.grant_id, callback=excluded.callback,
    verified_at=excluded.verified_at,expires_at=excluded.expires_at,batch_minutes=excluded.batch_minutes,
    quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,disabled=0,verified_key=excluded.verified_key,
    replay_floor=CASE WHEN stopped=1 THEN excluded.replay_floor ELSE replay_floor END,stopped=0`,
      )
      .bind(
        id,
        actor.id,
        o.mode,
        JSON.stringify(o.filters),
        actor.grant_id && !actor.conversation_id
          ? null
          : (actor.token_hash ?? null),
        actor.grant_id ?? null,
        callback,
        verified,
        now,
        expires,
        o.batch_minutes,
        o.quiet_start ?? null,
        o.quiet_end ?? null,
        o.event_name,
        verifiedKey,
      ),
    audit(db, actor, "subscribe", id),
  ];
  if (callback)
    statements.push(
      db
        .prepare(
          "UPDATE participants SET activation=? WHERE id=? AND revoked=0",
        )
        .bind(o.mode, actor.id),
    );
  if (after !== null) statements.push(...replay(db, id, after, now, maxAgeMs));
  if (native) statements.push(checkpoint(db, id, after, now, maxAgeMs));
  const result = await db.batch(statements);
  if (!native) return { id, expires_at: expires };
  const mark = result.at(-1)!.results[0] as Args;
  if (after !== null) await resume(env, id);
  return {
    id,
    expires_at: expires,
    cursor: position(id, mark.watermark),
    truncated: !!mark.truncated,
  };
}

function audit(db: D1Database, actor: Actor, action: string, id: string) {
  return db
    .prepare(
      "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) VALUES (?,?,?,?,?)",
    )
    .bind(actor.workspace_id, actor.id, action, id, Date.now());
}

export async function unsubscribe(db: D1Database, actor: Actor, id: string) {
  check(typeof id === "string", "Subscription ID required");
  await db.batch([
    db
      .prepare(
        "UPDATE subscriptions SET disabled=1,callback=NULL,stopped=1,verified_key=NULL WHERE id=? AND participant_id=?",
      )
      .bind(id, actor.id),
    db
      .prepare(
        `UPDATE deliveries SET status='cancelled',lease=NULL,next_at=NULL,error='unsubscribed'
      WHERE subscription_id=? AND status='pending' AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND participant_id=?)`,
      )
      .bind(id, id, actor.id),
    db
      .prepare(
        `UPDATE participants SET activation='manual' WHERE id=? AND activation IN (SELECT mode FROM subscriptions WHERE id=? AND participant_id=?)
      AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.participant_id=? AND s.mode=participants.activation AND disabled=0 AND (expires_at IS NULL OR expires_at>?))`,
      )
      .bind(actor.id, id, actor.id, actor.id, Date.now()),
    audit(db, actor, "unsubscribe", id),
  ]);
  return { ok: true };
}

const request = z.object({
  name: eventName,
  arguments: filters.default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().min(1).max(4096),
    secret: z.string().optional(),
  }),
  ttlMs: ttl,
  cursor: z.string().max(128).nullable().optional(),
  maxAgeMs: z.int().nonnegative().optional(),
});

export async function mcpEvent(
  env: Env,
  actor: Actor,
  method: string,
  params: unknown,
) {
  try {
    check(actor.scopes.includes("read"), "Read scope required", 403);
    if (method === "events/list")
      return {
        events: (actor.conversation_account
          ? conversationEvents
          : events
        ).filter((e) => permitted(actor, e.name)),
      };
    check(actor.scopes.includes("write"), "Write scope required", 403);
    const p = parse(request, params);
    const args = {
      mode: "mcp_events",
      event_name: p.name,
      filters: p.arguments,
      url: p.delivery.url,
      secret: p.delivery.secret,
      ttl_ms: p.ttlMs,
    };
    if (method === "events/unsubscribe") {
      const id = await identity(
        actor,
        parse(options, {
          ...args,
          url: URL.parse(p.delivery.url)?.href ?? p.delivery.url,
          secret: undefined,
        }),
      );
      await unsubscribe(env.DB, actor, id);
      return {};
    }
    check(method === "events/subscribe", "Unknown events method");
    const sub = await subscribe(env, actor, args, true, p.cursor, p.maxAgeMs);
    return {
      id: sub.id,
      refreshBefore:
        sub.expires_at === null ? null : new Date(sub.expires_at).toISOString(),
      cursor: sub.cursor,
      truncated: sub.truncated,
    };
  } catch (err) {
    if (err instanceof EndpointError) throw err;
    if (err instanceof Fault)
      throw Object.assign(err, {
        code: err.status === 403 ? -32003 : -32602,
        data: { reason: err.message },
      });
    throw err;
  }
}
