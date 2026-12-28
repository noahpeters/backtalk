import { all, check, one, type Env } from "../shared";
import { enqueue } from "./outbox";

import { position } from "./position";
export { position };
export async function parsePosition(db: D1Database, id: string, value: string) {
  const seq = Number(value.split(".").at(-1));
  check(
    Number.isSafeInteger(seq) &&
      seq >= 0 &&
      value === position(id, seq) &&
      (await one(
        db,
        "SELECT 1 FROM subscriptions WHERE id=? AND ?<=(SELECT coalesce(max(seq),0) FROM messages)",
        id,
        seq,
      )),
    "Invalid subscription cursor",
  );
  return seq;
}

export function replay(
  db: D1Database,
  id: string,
  after: number,
  now: number,
  maxAgeMs?: number,
) {
  const since = maxAgeMs === undefined ? 0 : now - maxAgeMs;
  // Preserve acknowledged deliveries, in-flight leases, backoff and terminal
  // responses. Only a cancellation caused by subscription expiry can reopen.
  return [
    db
      .prepare(
        `INSERT INTO deliveries(id,message_id,subscription_id,created_at,status,next_at)
      SELECT 'evt_'||lower(hex(randomblob(16))),message_id,subscription_id,created_at,'pending',?
      FROM matching_events WHERE subscription_id=? AND message_seq>max(?,replay_floor) AND created_at>=?
      ORDER BY message_seq
      ON CONFLICT(subscription_id,message_id) DO UPDATE SET status='pending',next_at=excluded.next_at,error=NULL
      WHERE deliveries.status='cancelled' AND deliveries.error='subscription_ended'`,
      )
      .bind(now, id, after, since),
  ];
}

// Never persist a position beyond an outstanding delivery, even when webhooks
// finish out of order. A fresh subscribe with no cursor starts at the present.
export function checkpoint(
  db: D1Database,
  id: string,
  after: number | null,
  now: number,
  maxAgeMs?: number,
) {
  return db
    .prepare(
      `SELECT coalesce(
    (SELECT min(m.seq)-1 FROM deliveries d JOIN messages m ON m.id=d.message_id
     WHERE d.subscription_id=s.id AND d.status='pending'),
    (SELECT max(seq) FROM messages),0) watermark,
    ?2 IS NOT NULL AND (s.replay_floor>?2 OR EXISTS(
      SELECT 1 FROM matching_events v LEFT JOIN deliveries d ON d.message_id=v.message_id AND d.subscription_id=v.subscription_id
      WHERE v.subscription_id=s.id AND v.message_seq>?2 AND
      ((d.id IS NULL AND v.created_at<?3) OR d.status IN ('dead','cancelled')))) truncated
    FROM subscriptions s WHERE s.id=?1`,
    )
    .bind(id, after, maxAgeMs === undefined ? 0 : now - maxAgeMs);
}

export async function resume(env: Env, id: string) {
  try {
    await enqueue(
      env,
      await all(
        env.DB,
        "SELECT id FROM deliveries WHERE subscription_id=? AND status='pending' AND next_at<=? ORDER BY seq LIMIT 100",
        id,
        Date.now(),
      ),
    );
  } catch {
    console.warn("Replay deferred to scheduled outbox recovery");
  }
}
