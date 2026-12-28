import { position } from "./position";
import { all, run, uid, type Env, type Args } from "../shared";
import { open, post, EndpointError } from "./webhook";
import { wake } from "./room";

const second = 1000,
  minute = 60000,
  hour = 3600000;
export function quietUntil(
  now: number,
  start: number | null,
  end: number | null,
) {
  if (start === null || end === null) return now;
  const h = Math.floor(now / hour) % 24;
  if (start < end ? h >= start && h < end : h >= start || h < end) {
    return Math.floor(now / hour) * hour + ((end - h + 24) % 24) * hour;
  }
  return now;
}

export async function enqueue(env: Env, ids: Args[]) {
  if (!ids.length) return;
  if (ids.length === 1) return env.EVENTS.send({ id: ids[0].id });
  for (let i = 0; i < ids.length; i += 100)
    await env.EVENTS.sendBatch(
      ids.slice(i, i + 100).map(({ id }) => ({ body: { id } })),
    );
}

export async function notify(env: Env, message: string) {
  const rows = await all(
    env.DB,
    `SELECT i.participant_id,json_group_array(k.token_hash) credentials
    FROM inbox i JOIN participants p ON p.id=i.participant_id JOIN credentials k ON k.participant_id=p.id
    WHERE message_id=? AND p.revoked=0 AND k.revoked=0 AND k.expires_at>? GROUP BY i.participant_id`,
    message,
    Date.now(),
  );
  const due = await all(
    env.DB,
    "SELECT id FROM deliveries WHERE message_id=? AND status='pending' AND next_at<=?",
    message,
    Date.now(),
  );
  await enqueue(env, due);
  if (env.ROOMS)
    await Promise.allSettled(
      rows.map((r) => wake(env, r.participant_id, r.credentials)),
    );
}

// The same authorization check gates both a delivery attempt and background
// cleanup. An ordinary subscription has one credential source (bearer or
// OAuth). A conversation needs its current managed credential AND the
// account's live OAuth grant. A missing binding must never fall back to the
// ordinary path. Keep all credential data in D1.
const accessJoins = `
  LEFT JOIN conversation_bindings b ON b.participant_id=p.id
  LEFT JOIN oauth_grants g ON g.id=s.grant_id
  LEFT JOIN credentials k ON k.token_hash=coalesce(s.token_hash,g.parent_hash) AND k.participant_id=p.id
  LEFT JOIN conversation_accounts a ON a.participant_id=b.account_id
  LEFT JOIN participants root ON root.id=a.participant_id AND root.workspace_id=p.workspace_id
  LEFT JOIN credentials parent_key ON parent_key.token_hash=g.parent_hash AND parent_key.participant_id=root.id`;
const offer =
  "s.event_name IN ('task.available','task.assigned','dependency.completed')";
const credential = (key: "k" | "parent_key", participant: "p" | "root") => `(
  ${participant}.revoked=0 AND ${participant}.role!='observer'
  AND ${key}.revoked=0 AND ${key}.expires_at>?1
  AND EXISTS(SELECT 1 FROM json_each(${key}.scopes) WHERE value='read')
  AND EXISTS(SELECT 1 FROM json_each(${key}.scopes) WHERE value='write')
  AND (NOT (${offer}) OR (${participant}.role!='communicator' AND
    EXISTS(SELECT 1 FROM json_each(${key}.scopes) WHERE value='claim')))
)`;
const authorized = `
  ${credential("k", "p")}
  AND (s.mode!='mcp_events' OR NOT EXISTS(SELECT 1 FROM conversation_accounts direct WHERE direct.participant_id=p.id))
  AND (s.grant_id IS NULL OR (
    g.expires_at>?1 AND g.code_hash IS NULL AND g.access_hash IS NOT NULL
    AND instr(' '||g.scopes||' ',' read ')>0 AND instr(' '||g.scopes||' ',' write ')>0
    AND (NOT (${offer}) OR instr(' '||g.scopes||' ',' claim ')>0)
  ))
  AND (
    (b.participant_id IS NULL AND k.token_hash NOT GLOB 'managed_*'
      AND ((s.grant_id IS NULL AND s.token_hash IS NOT NULL)
        OR (s.grant_id IS NOT NULL AND s.token_hash IS NULL)))
    OR (s.mode='mcp_events' AND s.grant_id IS NOT NULL AND b.credential_hash=s.token_hash AND g.client_id=b.client_id
      AND length(b.conversation_id)>0 AND root.role IN ('member','communicator') AND ${credential("parent_key", "root")})
  )`;

export async function recover(env: Env) {
  const now = Date.now();
  // Discard expired secrets, including those orphaned by grant revocation.
  await run(
    env.DB,
    `UPDATE subscriptions AS s SET callback=NULL,disabled=1 WHERE disabled=0 AND (
    expires_at<=?1 OR (mode!='inbox' AND NOT EXISTS(
      SELECT 1 FROM participants p JOIN workspaces w ON w.id=p.workspace_id
      ${accessJoins}
      WHERE p.id=s.participant_id AND ${authorized}
    )))`,
    now,
  );
  await run(
    env.DB,
    `UPDATE participants SET activation='manual' WHERE activation!='manual'
    AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.participant_id=participants.id AND s.mode=participants.activation)
    AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.participant_id=participants.id AND s.mode=participants.activation AND disabled=0)`,
  );
  await enqueue(
    env,
    await all(
      env.DB,
      "SELECT id FROM deliveries WHERE status='pending' AND next_at<=? ORDER BY next_at LIMIT 100",
      now,
    ),
  );
}

export async function deliverQueue(
  batch: MessageBatch<{ id: string }>,
  env: Env,
) {
  for (const message of batch.messages) {
    try {
      await deliver(env, message.body.id);
      message.ack();
    } catch {
      console.error("Outbox temporarily unavailable", message.id);
      message.retry({ delaySeconds: 60 });
    }
  }
}

// A lease is one atomic write. All retries keep the original batch membership,
// including across a process crash after remote success but before local commit.
async function claim(db: D1Database, id: string, lease: string, now: number) {
  return run(
    db,
    `UPDATE deliveries SET lease=?,next_at=?,batch_id=coalesce(batch_id,?)
    WHERE seq IN (
      SELECT d.seq FROM deliveries seed
      JOIN subscriptions s ON s.id=seed.subscription_id
      JOIN deliveries d ON d.subscription_id=seed.subscription_id
      WHERE seed.id=? AND seed.status='pending' AND seed.next_at<=?
        AND d.status='pending' AND d.next_at<=?
        AND (seed.batch_id=d.batch_id OR (seed.batch_id IS NULL AND d.batch_id IS NULL AND
          (d.seq=seed.seq OR (s.batch_minutes>0 AND seed.next_at=d.next_at))))
      ORDER BY d.seq LIMIT 50
    )`,
    lease,
    now + 60000,
    "evt_" + uid(),
    id,
    now,
    now,
  );
}

const reads = `SELECT d.*,s.mode,s.event_name,s.callback,s.participant_id,s.quiet_start,s.quiet_end,
  m.channel_id,m.thread_id,m.sender_id,m.type,b.conversation_id,
  json_extract(m.envelope,'$.activity') activity,c.project_id,
  coalesce((SELECT min(prior.seq)-1 FROM deliveries pending JOIN messages prior ON prior.id=pending.message_id
    WHERE pending.subscription_id=d.subscription_id AND pending.status='pending' AND prior.seq<m.seq),m.seq) watermark,
  CASE WHEN s.disabled=1 OR s.expires_at<=?1 THEN 'subscription_ended'
  WHEN NOT coalesce((${authorized}),0) THEN 'access_revoked'
  WHEN cm.participant_id IS NULL OR p.workspace_id!=m.workspace_id OR p.workspace_id!=c.workspace_id OR p.activation!=s.mode THEN 'access_changed'
  WHEN c.archived=1 OR c.stopped=1 OR t.stopped=1 THEN 'closed'
  WHEN w.paused=1 OR p.paused=1 OR root.paused=1 OR c.paused=1 OR t.paused=1 OR p.availability!='available' THEN 'paused'
  WHEN job.paused OR queue.paused OR project.paused THEN 'paused'
  WHEN json_extract(m.envelope,'$.activity.name') IN ('task.available','task.assigned') THEN
    CASE WHEN job.status IS NOT 'ready' OR job.offer_until IS NULL OR job.offer_until<=?1
           OR coalesce(job.assignee_id,job.offered_to) IS NOT p.id THEN 'offer_ended'
         WHEN NOT EXISTS(SELECT 1 FROM eligible_tasks e WHERE e.task_id=job.id AND e.participant_id=p.id
              AND (e.subscribed OR job.assignee_id=p.id)) THEN 'paused' END
  WHEN json_extract(m.envelope,'$.activity.name')='review.requested' AND
       (job.status IS NOT 'in_review' OR NOT EXISTS(
        SELECT 1 FROM qualified_reviewers r WHERE r.task_id=job.id AND r.participant_id=p.id)) THEN 'review_ended'
  END AS blocked
  FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id
  JOIN participants p ON p.id=s.participant_id
  JOIN workspaces w ON w.id=p.workspace_id
  JOIN messages m ON m.id=d.message_id
  JOIN channels c ON c.id=m.channel_id
  LEFT JOIN tasks job ON job.id=json_extract(m.envelope,'$.activity.task_id') AND job.channel_id=m.channel_id
  LEFT JOIN task_queues queue ON queue.id=job.queue_id
  LEFT JOIN task_projects project ON project.project_id=job.project_id
  LEFT JOIN thread_controls t ON t.thread_id=m.thread_id
  LEFT JOIN channel_members cm ON cm.channel_id=c.id AND cm.participant_id=p.id
  ${accessJoins}
  WHERE d.lease=?2 AND d.status='pending' ORDER BY d.seq`;

function envelope(d: Args) {
  const { message_id, channel_id, thread_id, sender_id, participant_id, type } =
    d;
  const activity = d.activity ? JSON.parse(d.activity) : {};
  return {
    eventId: d.id,
    name: d.event_name,
    timestamp: new Date(d.created_at).toISOString(),
    data: {
      message_id,
      channel_id,
      thread_id,
      sender_id,
      participant_id,
      conversation_id: d.conversation_id ?? undefined,
      type,
      project_id: activity.project_id ?? d.project_id ?? undefined,
      task_id: activity.task_id ?? undefined,
      queue_id: activity.queue_id ?? undefined,
      dependency_id: activity.dependency_id ?? undefined,
      status: activity.status ?? undefined,
    },
    cursor:
      d.mode === "mcp_events" ? position(d.subscription_id, d.watermark) : null,
  };
}

async function deliver(env: Env, id: string) {
  const db = env.DB,
    now = Date.now(),
    lease = uid();
  if (!(await claim(db, id, lease, now)).meta.changes) return;
  const rows = await all(db, reads, now, lease);
  if (!rows.length) return;
  // Split paused/closed members out before assembling the signed request.
  const allowed = rows.filter((d) => !d.blocked);
  if (allowed.length !== rows.length) {
    for (const reason of new Set(rows.map((d) => d.blocked).filter(Boolean))) {
      const ids = rows.filter((d) => d.blocked === reason).map((d) => d.id);
      const paused = reason === "paused";
      await run(
        db,
        `UPDATE deliveries SET status=?,error=?,lease=NULL,next_at=?,batch_id=? WHERE lease=? AND id IN(SELECT value FROM json_each(?))`,
        paused ? "pending" : "cancelled",
        reason,
        paused ? now + 5 * minute : null,
        "evt_" + uid(),
        lease,
        JSON.stringify(ids),
      );
    }
    if (!allowed.length) return;
  }
  const d = allowed[0];
  const until = quietUntil(now, d.quiet_start, d.quiet_end);
  if (until > now) {
    await run(
      db,
      "UPDATE deliveries SET next_at=?,lease=NULL,error='quiet_hours' WHERE lease=?",
      until,
      lease,
    );
    return;
  }
  const event =
    allowed.length === 1
      ? envelope(d)
      : {
          eventId: d.batch_id,
          name: "messages.created",
          timestamp: new Date(d.created_at).toISOString(),
          data: { messages: allowed.map(envelope) },
          cursor: null,
        };
  let status = 0,
    reason = "";
  try {
    const response = await post(
      env,
      await open(env, d.subscription_id, d.callback),
      d.subscription_id,
      event.eventId,
      JSON.stringify(event),
    );
    status = response.status;
    reason = "http_" + status;
    await response.body?.cancel().catch(() => {});
  } catch (err) {
    reason = err instanceof EndpointError ? err.data.reason : "transport_error";
  }
  const ended = Date.now();
  if (status >= 200 && status < 300) {
    await db.batch([
      db
        .prepare(
          `UPDATE inbox SET delivered_at=coalesce(delivered_at,?) WHERE participant_id=?
        AND message_id IN (SELECT message_id FROM deliveries WHERE lease=?)`,
        )
        .bind(ended, d.participant_id, lease),
      db
        .prepare(
          `UPDATE deliveries SET status='delivered',attempts=attempts+1,delivered_at=?,next_at=NULL,
        lease=NULL,error=NULL WHERE lease=?`,
        )
        .bind(ended, lease),
    ]);
    return;
  }
  const terminal =
    d.attempts >= 7 ||
    (status > 0 && status < 500 && ![408, 425, 429].includes(status)) ||
    reason === "forbidden_destination";
  const delay = 30 * 2 ** d.attempts + Math.floor(Math.random() * 10);
  const due = terminal ? null : ended + delay * second;
  await run(
    db,
    `UPDATE deliveries SET attempts=attempts+1,lease=NULL,error=?,status=?,next_at=? WHERE lease=?`,
    reason,
    terminal ? "dead" : "pending",
    due,
    lease,
  );
  if (status === 410)
    await run(
      db,
      "UPDATE subscriptions SET callback=NULL,disabled=1 WHERE id=? AND callback=?",
      d.subscription_id,
      d.callback,
    );
  if (!terminal) await env.EVENTS.send({ id: d.id }, { delaySeconds: delay });
}
