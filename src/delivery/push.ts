import { buildPushPayload } from "@block65/webcrypto-web-push";
import { z } from "zod";
import {
  all,
  check,
  hash,
  one,
  run,
  uid,
  type Args,
  type Context,
  type Env,
} from "../shared";
import { id, member } from "../access";
import { open, seal } from "./webhook";

const endpoint = z
  .string()
  .max(2048)
  .regex(
    /^https:\/\/(?:web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com)\/[a-zA-Z0-9_:/=-]+$/,
  );
const subscription = z.strictObject({
  endpoint,
  expirationTime: z.number().int().positive().nullable().default(null),
  keys: z.strictObject({
    auth: z.string().regex(/^[\w-]{22}$/),
    p256dh: z.string().regex(/^[\w-]{87}$/),
  }),
});
const link = z.string().regex(/^[a-f0-9]{32}$/);
const configured = (e: Env) =>
  e.VAPID_PRIVATE_KEY &&
  e.VAPID_PUBLIC_KEY &&
  e.VAPID_SUBJECT &&
  e.DELIVERY_SECRET &&
  e.DELIVERY_SECRET.length >= 32;
const eligible = `FROM push_devices d JOIN participants p ON p.id=d.participant_id
 JOIN credentials k ON k.token_hash=d.credential AND k.participant_id=p.id
 JOIN workspaces w ON w.id=p.workspace_id
 WHERE p.type='human' AND NOT (p.paused OR p.revoked OR w.paused OR k.revoked)
 AND k.expires_at>?1 AND d.expires_at>?1 AND EXISTS(SELECT 1 FROM json_each(k.scopes) WHERE value='read')
 AND NOT EXISTS(SELECT 1 FROM conversation_bindings b WHERE b.participant_id=p.id)`;

export async function pushAction(c: Context, action: string, a: Args) {
  const { actor: p, db, env } = c;
  check(
    p.type === "human" &&
      !p.conversation_account &&
      !p.grant_id &&
      p.token_hash,
    "Human device account required",
    403,
  );
  check(new URL(c.request.url).protocol === "https:", "HTTPS required", 403);
  if (action === "push_settings") {
    const { channel_id, thread_id } = z
      .strictObject({ channel_id: id.optional(), thread_id: id.optional() })
      .parse(a);
    if (channel_id) await member(c, channel_id);
    if (thread_id)
      check(
        await one(
          db,
          "SELECT 1 FROM messages WHERE channel_id=? AND id=? AND thread_id=id",
          channel_id ?? null,
          thread_id,
        ),
        "Thread unavailable",
        404,
      );
    const muted = await all(
      db,
      "SELECT scope FROM push_muted WHERE participant_id=? AND scope IN ('account',?)",
      p.id,
      channel_id ?? null,
    );
    return {
      public_key: configured(env) ? env.VAPID_PUBLIC_KEY : null,
      muted: muted.map((r) => r.scope),
      following:
        !!thread_id &&
        !!(await one(
          db,
          "SELECT 1 FROM push_follows WHERE participant_id=? AND thread_id=?",
          p.id,
          thread_id,
        )),
      devices: await all(
        db,
        "SELECT id,label,created_at FROM push_devices WHERE participant_id=? AND expires_at>? ORDER BY created_at DESC",
        p.id,
        Date.now(),
      ),
    };
  }
  if (action === "push_open") {
    const { notification } = z.strictObject({ notification: link }).parse(a);
    const row = await one(
      db,
      `SELECT t.channel_id,t.thread_id,t.task_id FROM push_jobs j JOIN push_devices d ON j.device_id=d.id
 JOIN push_targets t ON t.message_id=j.message_id AND t.device_id=d.id
 WHERE j.id=? AND d.participant_id=? AND t.channel_id IN (SELECT id FROM channels WHERE workspace_id=?)`,
      notification,
      p.id,
      p.workspace_id,
    );
    check(row, "Notification unavailable", 404);
    return row;
  }
  if (action === "push_preference") {
    const { channel_id, thread_id, enabled } = z
      .strictObject({
        channel_id: id.optional(),
        thread_id: id.optional(),
        enabled: z.boolean(),
      })
      .parse(a);
    if (channel_id) await member(c, channel_id);
    if (thread_id) {
      check(
        await one(
          db,
          "SELECT 1 FROM messages WHERE id=? AND thread_id=id AND channel_id=?",
          thread_id,
          channel_id ?? null,
        ),
        "Thread unavailable",
        404,
      );
      await run(
        db,
        enabled
          ? "INSERT OR IGNORE INTO push_follows VALUES(?,?)"
          : "DELETE FROM push_follows WHERE participant_id=? AND thread_id=?",
        p.id,
        thread_id,
      );
    } else
      await run(
        db,
        enabled
          ? "DELETE FROM push_muted WHERE participant_id=? AND scope=?"
          : "INSERT OR IGNORE INTO push_muted VALUES(?,?)",
        p.id,
        channel_id ?? "account",
      );
    return { enabled };
  }
  if (action === "push_revoke") {
    const device = z.strictObject({ id }).parse(a);
    await run(
      db,
      "DELETE FROM push_devices WHERE id=? AND participant_id=?",
      device.id,
      p.id,
    );
    return { revoked: true };
  }
  if (action === "push_seen") {
    const body = z.strictObject({ id, message_id: id }).parse(a);
    await run(
      db,
      `UPDATE push_jobs SET due=NULL WHERE device_id=? AND message_id=? AND attempts=0
 AND device_id IN (SELECT id FROM push_devices WHERE participant_id=?)`,
      body.id,
      body.message_id,
      p.id,
    );
    return { ok: true };
  }
  check(configured(env), "Push unavailable", 503);
  if (action === "push_subscribe") {
    const body = z
      .strictObject({ subscription, label: z.string().trim().min(1).max(60) })
      .parse(a);
    const sub = body.subscription;
    const bytes = Uint8Array.from(
      atob(sub.keys.p256dh.replaceAll("-", "+").replaceAll("_", "/") + "="),
      (x) => x.charCodeAt(0),
    );
    check(
      await crypto.subtle
        .importKey(
          "raw",
          bytes,
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        )
        .catch(() => null),
      "Invalid device key",
    );
    const fingerprint = await hash(sub.endpoint);
    const expires = Math.min(
      sub.expirationTime ?? Infinity,
      p.credential_expires_at,
    );
    check(expires > Date.now(), "Expired subscription");
    const encrypted = await seal(env, "push:" + p.id + ":" + fingerprint, sub);
    const row = await one(
      db,
      `INSERT INTO push_devices SELECT ?,?,?,?,?,?,?,? WHERE
 (SELECT count(*) FROM push_devices WHERE participant_id=?)<20 OR EXISTS(SELECT 1 FROM push_devices WHERE participant_id=? AND fingerprint=?)
 ON CONFLICT(fingerprint) DO UPDATE SET credential=excluded.credential,sealed=excluded.sealed,label=excluded.label,expires_at=excluded.expires_at
 WHERE participant_id=excluded.participant_id RETURNING id`,
      uid(),
      p.id,
      p.token_hash,
      fingerprint,
      encrypted,
      body.label,
      expires,
      Date.now(),
      p.id,
      p.id,
      fingerprint,
    );
    check(
      row,
      "Device unavailable. Revoke an existing registration first.",
      409,
    );
    return row;
  }
  check(action === "push_test", "Unknown action", 404);
  const device = z.strictObject({ id }).parse(a);
  const now = Date.now();
  const row = await one(
    db,
    `INSERT INTO push_jobs(id,device_id,created_at,due)
 SELECT lower(hex(randomblob(16))),id,?,? FROM push_devices WHERE id=? AND participant_id=?
 AND NOT EXISTS(SELECT 1 FROM push_jobs WHERE device_id=? AND message_id IS NULL AND created_at>?) RETURNING id`,
    now,
    now,
    device.id,
    p.id,
    device.id,
    now - 30000,
  );
  check(row, "Device unavailable or recently tested", 409);
  c.ctx.waitUntil(drainPush(env));
  return { queued: true };
}

export function queuePush(db: D1Database, message: string, now: number) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO push_jobs(id,device_id,message_id,created_at,due)
 SELECT lower(hex(randomblob(16))),device_id,message_id,?,? FROM push_targets WHERE message_id=?`,
    )
    .bind(now, now + 3000, message);
}

async function deliver(env: Env, id: string) {
  const db = env.DB,
    now = Date.now();
  const job = await one(
    db,
    `UPDATE push_jobs SET due=?,attempts=attempts+1 WHERE id=? AND due<=? AND attempts<5 RETURNING *`,
    now + 60000,
    id,
    now,
  );
  if (!job) return;
  const device = await one(
    db,
    `SELECT d.* ${eligible} AND d.id=?2 AND (?3 IS NULL OR EXISTS(SELECT 1 FROM push_targets WHERE device_id=?2 AND message_id=?3))`,
    Date.now(),
    job.device_id,
    job.message_id,
  );
  let retry = false;
  if (device) {
    try {
      const sub = subscription.parse(
        await open(
          env,
          "push:" + device.participant_id + ":" + device.fingerprint,
          device.sealed,
        ),
      );
      const payload = await buildPushPayload(
        {
          data: { id, test: !job.message_id },
          options: { ttl: 3600, topic: id },
        },
        sub,
        {
          publicKey: env.VAPID_PUBLIC_KEY!,
          privateKey: env.VAPID_PRIVATE_KEY!,
          subject: env.VAPID_SUBJECT!,
        },
      );
      const response = await fetch(sub.endpoint, {
        ...payload,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel().catch(() => {});
      if ([404, 410].includes(response.status))
        await run(
          db,
          "DELETE FROM push_devices WHERE id=? AND sealed=?",
          device.id,
          device.sealed,
        );
      retry =
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;
    } catch {
      retry = true;
    }
  }
  await run(
    db,
    "UPDATE push_jobs SET due=? WHERE id=? AND attempts=?",
    retry && job.attempts < 5
      ? Date.now() + 60000 * 2 ** (job.attempts - 1)
      : null,
    id,
    job.attempts,
  );
}

export async function drainPush(env: Env, message?: string) {
  if (!configured(env)) return;
  const db = env.DB;
  if (message) await new Promise((resolve) => setTimeout(resolve, 3000));
  else {
    await run(
      db,
      "DELETE FROM push_jobs WHERE created_at<?",
      Date.now() - 7 * 86400000,
    );
    await run(
      db,
      "DELETE FROM push_devices WHERE expires_at<=? OR credential IN (SELECT token_hash FROM credentials WHERE revoked=1) OR participant_id IN (SELECT id FROM participants WHERE revoked=1)",
      Date.now(),
    );
  }
  const jobs = await all(
    db,
    "SELECT id FROM push_jobs WHERE due<=? AND attempts<5 AND (? IS NULL OR message_id=?) ORDER BY due LIMIT 15",
    Date.now(),
    message ?? null,
    message ?? null,
  );
  await Promise.all(jobs.map((job) => deliver(env, job.id)));
}
