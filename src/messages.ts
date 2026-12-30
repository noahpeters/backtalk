import { queuePush, drainPush } from "./delivery/push";
import { z } from "zod";
import {
  all,
  check,
  one,
  uid,
  run,
  Fault,
  type Args,
  type Context,
} from "./shared";
import {
  member,
  validateMembers,
  id,
  ids,
  list,
  page,
  stringify,
  name,
  createChannel,
} from "./access";
import { notify } from "./delivery";

const types = z.enum([
  "discussion",
  "question",
  "answer",
  "request",
  "response",
  "proposal",
  "decision",
  "status",
  "handoff",
  "review_request",
  "review_result",
  "artifact",
  "notification",
  "acknowledgment",
  "system",
]);
export const url = z.url({ protocol: /^https?$/ }).max(4096);
const defaults = {
  messages: 240,
  activations: 20,
  per_participant: 40,
  per_thread: 40,
  continuations: 12,
  stall_limit: 3,
  cooldown_ms: 0,
};
// Only trusted service code can attach task routing metadata.
export interface Activity {
  name: string;
  task_id: string;
  project_id?: string | null;
  queue_id?: string | null;
  dependency_id?: string | null;
  status?: string;
}
export async function send(
  c: Context,
  a: Args,
  extra?: (msg: Args) => D1PreparedStatement[],
  activity?: Activity,
): Promise<Args> {
  const { db, actor: p } = c,
    w = p.workspace_id,
    h = await member(c, a.channel_id);
  const input = z
    .object({
      type: types.default("discussion"),
      content: z.string().trim().min(1).max(32000),
      reply_to: id.optional(),
      mentions: ids,
      recipients: ids,
      artifacts: ids,
      references: z.array(url).default([]),
      expects_response: z.boolean().optional(),
      deadline: z.number().int().positive().optional(),
      priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
      payload: z.record(z.string(), z.unknown()).default({}),
      causation_id: id.optional(),
      correlation_id: name.optional(),
      idempotency_key: z.string().min(1).max(200).optional(),
    })
    .parse(a);
  const { idempotency_key: key, ...body } = input;
  const duplicate = async () => {
    const prior = await one(
      db,
      "SELECT seq,envelope FROM messages WHERE sender_id=? AND dedupe=? AND channel_id=?",
      p.id,
      key ?? null,
      h.id,
    );
    check(prior, "Idempotency key conflict", 409);
    await run(
      db,
      "INSERT INTO audit(workspace_id,participant_id,action,created_at) VALUES(?,?,'duplicate',?)",
      w,
      p.id,
      Date.now(),
    );
    return {
      ...JSON.parse(prior.envelope),
      seq: prior.seq,
      duplicate: true,
      reactions: {},
    };
  };
  if (
    key &&
    (await one(
      db,
      "SELECT 1 FROM messages WHERE sender_id=? AND dedupe=?",
      p.id,
      key,
    ))
  )
    return duplicate();
  const parentId = input.reply_to ?? input.causation_id;
  const parent = parentId
    ? await one(
        db,
        "SELECT * FROM messages WHERE id=? AND channel_id=?",
        parentId,
        h.id,
      )
    : null;
  check(!parentId || parent, "Missing parent", 404);
  if (
    input.causation_id &&
    input.reply_to &&
    input.reply_to !== input.causation_id
  )
    check(
      await one(
        db,
        "SELECT 1 FROM messages WHERE id=? AND channel_id=?",
        input.causation_id,
        h.id,
      ),
      "Invalid cause",
    );
  const mid = uid(),
    now = Date.now(),
    thread = parent?.thread_id ?? mid,
    depth = p.role === "owner" ? 0 : (parent?.depth ?? -1) + 1;
  const previous = parent ? JSON.parse(parent.envelope) : null;
  const expects =
    input.expects_response ??
    (["question", "request", "review_request"].includes(body.type) ||
      input.mentions.length > 0);
  const target = [
    ...new Set([
      ...input.recipients,
      ...input.mentions,
      ...(!activity &&
      parent &&
      parent.sender_id !== p.id &&
      !input.recipients.length &&
      (expects || previous.expects_response)
        ? [parent.sender_id]
        : []),
    ]),
  ];
  await validateMembers(c, target, h.id);
  if (input.artifacts.length)
    check(
      (
        await one(
          db,
          "SELECT count(*) n FROM records WHERE channel_id=? AND kind='artifacts' AND id IN (SELECT value FROM json_each(?))",
          h.id,
          stringify(input.artifacts),
        )
      )?.n === input.artifacts.length,
      "Invalid artifact",
    );
  const msg: Args = {
    ...body,
    activity,
    id: mid,
    version: 1,
    workspace_id: w,
    channel_id: h.id,
    thread_id: thread,
    sender_id: p.id,
    created_at: now,
    expects_response: expects,
    correlation_id: input.correlation_id ?? previous?.correlation_id ?? mid,
    causation_id: input.causation_id ?? input.reply_to,
    status: "persisted",
  };
  const envelope = stringify(msg);
  check(envelope.length < 64000, "Use an artifact for large payloads", 413);
  const policy = await one(
    db,
    "SELECT json_patch(w.policy,coalesce(t.policy,'{}')) config FROM workspaces w LEFT JOIN teams t ON t.id=? WHERE w.id=?",
    h.team_id,
    w,
  );
  const limits = { ...defaults, ...JSON.parse(policy!.config) };
  const guarded = db
    .prepare(
      `INSERT INTO messages(id,workspace_id,channel_id,sender_id,type,thread_id,created_at,envelope,dedupe,depth)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 FROM channels h JOIN participants p ON p.id=?4 JOIN workspaces w ON w.id=?2 LEFT JOIN thread_controls t ON t.thread_id=?6
 WHERE h.id=?3 AND h.paused=0 AND h.stopped=0 AND h.archived=0 AND p.paused=0 AND p.revoked=0 AND w.paused=0 AND coalesce(t.paused,0)=0
 AND (SELECT count(*) FROM messages WHERE workspace_id=?2 AND created_at>?11)<?12
 AND (SELECT count(*) FROM messages WHERE sender_id=?4 AND created_at>?11)<?13
 AND (SELECT count(*) FROM messages WHERE thread_id=?6 AND created_at>?11)<?14
 AND (?15=0 OR NOT EXISTS(SELECT 1 FROM messages WHERE sender_id=?4 AND thread_id=?6 AND created_at>?7-?15))`,
    )
    .bind(
      mid,
      w,
      h.id,
      p.id,
      body.type,
      thread,
      now,
      envelope,
      key ?? null,
      depth,
      now - 60000,
      limits.messages,
      limits.per_participant,
      limits.per_thread,
      limits.cooldown_ms,
    );
  // A failed guard aborts every related write, including record changes.
  const barrier = db
    .prepare(
      "INSERT INTO messages(id) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM messages WHERE id=?)",
    )
    .bind(mid);
  const targetReply =
    parent &&
    previous.expects_response &&
    ["response", "answer", "review_result"].includes(body.type);
  const fanout = db
    .prepare(
      `INSERT INTO inbox(message_id,participant_id,created_at,activate,signal)
 SELECT ?1,p.id,?2,?3 AND ok AND targeted,ok AND (?11 AND (p.id=?12 OR targeted)) FROM (
 SELECT p.id,p.paused=0 AND p.availability='available' AND p.role!='observer'
 AND (SELECT count(*) FROM inbox i WHERE i.participant_id=p.id AND i.created_at>?7
     AND (i.activate=1 OR (i.signal=1 AND EXISTS(
       SELECT 1 FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id
       WHERE d.message_id=i.message_id AND s.participant_id=p.id AND s.mode!='inbox'))))<?8 AS ok,
 (p.id IN (SELECT value FROM json_each(?4)) OR ?5 OR EXISTS(SELECT 1 FROM json_each(p.profile,'$.expertise') x JOIN json_each(?6,'$.payload.expertise') y ON lower(x.value)=lower(y.value)))
 AS targeted
 FROM participants p JOIN channel_members cm ON cm.participant_id=p.id WHERE cm.channel_id=?9 AND p.id<>?10 AND p.revoked=0) p`,
    )
    .bind(
      mid,
      now,
      Number((expects || !!targetReply) && depth <= limits.continuations),
      stringify(target),
      Number(!activity && h.kind === "direct"),
      envelope,
      now - 60000,
      limits.activations,
      h.id,
      p.id,
      Number(depth <= limits.continuations),
      !activity && input.reply_to ? parent?.sender_id : "",
    );
  const statements = [guarded, barrier, fanout, ...(extra?.(msg) ?? [])];
  if (parent)
    statements.push(
      db
        .prepare(
          "UPDATE inbox SET responded_at=coalesce(responded_at,?) WHERE message_id=? AND participant_id=?",
        )
        .bind(now, parent.id, p.id),
    );
  // Explicit machine feedback lets participants escalate without sending
  // private context to a classifier. Owner replies reset the stalled count.
  if (
    p.role !== "owner" &&
    ["disagree", "no_progress"].includes(String(input.payload.disposition))
  ) {
    statements.push(
      db
        .prepare(
          `INSERT INTO thread_controls(thread_id,paused,stopped)
   SELECT ?1,1,0 WHERE (SELECT COUNT(*) FROM messages m
   WHERE m.thread_id=?1 AND json_extract(m.envelope,'$.payload.disposition') IN ('disagree','no_progress')
   AND m.seq>coalesce((SELECT max(b.seq) FROM messages b JOIN participants o ON o.id=b.sender_id WHERE b.thread_id=?1 AND o.role='owner'),0))>=?2
   ON CONFLICT(thread_id) DO UPDATE SET paused=1`,
        )
        .bind(thread, limits.stall_limit),
      db
        .prepare(
          "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) SELECT ?,?,'escalate',?,? WHERE changes()>0",
        )
        .bind(w, p.id, thread, now),
    );
  }
  if (depth >= limits.continuations && p.role !== "owner") {
    statements.push(
      db
        .prepare(
          "INSERT INTO thread_controls VALUES(?,1,0) ON CONFLICT(thread_id) DO UPDATE SET paused=1",
        )
        .bind(thread),
      db
        .prepare(
          "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) VALUES(?,?,'escalate',?,?)",
        )
        .bind(w, p.id, thread, now),
    );
  }
  try {
    statements.push(queuePush(db, mid, now));
    const result = await db.batch(statements);
    if (result.at(-1)?.meta.changes) c.ctx.waitUntil(drainPush(c.env, mid));
    c.ctx.waitUntil(
      notify(c.env, mid).catch(() =>
        console.warn("Delivery deferred to scheduled recovery"),
      ),
    );
    return { ...msg, seq: result[0].meta.last_row_id, reactions: {} };
  } catch (e) {
    const error = String(e);
    if (key && error.includes("messages.sender_id, messages.dedupe"))
      return duplicate();
    if (error.includes("NOT NULL constraint failed: messages.id")) {
      const paused = await one(
        db,
        `SELECT 1 FROM channels h JOIN participants p ON p.id=? JOIN workspaces w ON w.id=p.workspace_id LEFT JOIN thread_controls t ON t.thread_id=? WHERE h.id=? AND (p.paused OR p.revoked OR w.paused OR h.paused OR h.archived OR h.stopped OR t.paused)`,
        p.id,
        thread,
        h.id,
      );
      throw new Fault(
        paused ? 409 : 429,
        paused ? "Discussion paused or closed" : "Message budget exceeded",
      );
    }
    throw e;
  }
}
export async function messaging(c: Context, action: string, a: Args) {
  const { db, actor: p } = c;
  if (action === "send") return send(c, a);
  if (action === "direct") {
    const channel = await createChannel(c, a, true);
    return {
      channel_id: channel.id,
      message: a.content
        ? await send(c, { ...a, channel_id: channel.id })
        : undefined,
    };
  }
  if (action === "ack") {
    const now = Date.now();
    if (a.event_id !== undefined) {
      check(
        p.conversation_id &&
          p.grant_id &&
          a.status === "activated" &&
          !a.channel_id,
        "Confirm an event with activated status in its conversation",
      );
      const event = z.string().min(1).max(128).parse(a.event_id);
      const message = id.parse(a.message_id);
      const [receipt] = await db.batch([
        db
          .prepare(
            `UPDATE deliveries SET confirmed_at=coalesce(confirmed_at,?),confirmation_method=coalesce(confirmation_method,?)
          WHERE id=? AND message_id=? AND status='delivered' AND subscription_id IN (
            SELECT s.id FROM subscriptions s JOIN conversation_bindings b ON b.participant_id=s.participant_id
            JOIN messages m ON m.id=? JOIN channel_members cm ON cm.channel_id=m.channel_id AND cm.participant_id=b.participant_id
            WHERE s.participant_id=? AND s.grant_id=? AND s.mode='mcp_events' AND b.conversation_id=?)`,
          )
          .bind(
            now,
            p.conversation_binding,
            event,
            message,
            message,
            p.id,
            p.grant_id,
            p.conversation_id,
          ),
        db
          .prepare(
            "UPDATE inbox SET activated_at=coalesce(activated_at,?) WHERE changes()>0 AND message_id=? AND participant_id=?",
          )
          .bind(now, message, p.id),
      ]);
      check(
        receipt.meta.changes,
        "No delivered event for this conversation and message",
        403,
      );
      return { ok: true, confirmation_method: p.conversation_binding };
    }
    if (a.channel_id) {
      await member(c, a.channel_id);
      await run(
        db,
        "UPDATE inbox SET delivered_at=coalesce(delivered_at,?),read_at=? WHERE participant_id=? AND read_at IS NULL AND message_id IN (SELECT id FROM messages WHERE channel_id=? AND seq<=?)",
        now,
        now,
        p.id,
        a.channel_id,
        a.through ?? Number.MAX_SAFE_INTEGER,
      );
    } else {
      const status = z
        .enum(["delivered", "read", "processed", "activated"])
        .default("read")
        .parse(a.status);
      const result = await run(
        db,
        "UPDATE inbox SET delivered_at=coalesce(delivered_at,?)" +
          (status === "delivered"
            ? ""
            : ", " + status + "_at=coalesce(" + status + "_at,?)") +
          (status === "processed" ? ", read_at=coalesce(read_at,?)" : "") +
          " WHERE participant_id=? AND message_id=?",
        now,
        ...(status === "delivered" ? [] : [now]),
        ...(status === "processed" ? [now] : []),
        p.id,
        id.parse(a.message_id),
      );
      check(result.meta.changes, "Missing inbox entry", 404);
    }
    return { ok: true };
  }
  if (action === "react") {
    const m = await one(
      db,
      "SELECT channel_id FROM messages WHERE id=? AND workspace_id=?",
      id.parse(a.message_id),
      p.workspace_id,
    );
    check(m, "Unknown message", 404);
    await member(c, m.channel_id);
    const args = [a.message_id, p.id, z.string().min(1).max(32).parse(a.emoji)];
    if (
      !(
        await run(
          db,
          "DELETE FROM reactions WHERE message_id=? AND participant_id=? AND emoji=?",
          ...args,
        )
      ).meta.changes
    )
      await run(db, "INSERT OR IGNORE INTO reactions VALUES(?,?,?)", ...args);
    return { ok: true };
  }
  const { limit, before, after } = page(a);
  const filters = [],
    params: unknown[] = [];
  for (const field of ["channel_id", "thread_id", "type", "message_id"])
    if (a[field]) {
      filters.push("m." + (field === "message_id" ? "id" : field) + "=?");
      params.push(a[field]);
    }
  if (a.q) {
    filters.push(
      "instr(lower(json_extract(m.envelope,'$.content')),lower(?))>0",
    );
    params.push(a.q);
  }
  const inbox = action === "inbox";
  if (inbox && a.unread !== false && a.unread !== "false")
    filters.push("i.read_at IS NULL");
  const rows = await all(
    db,
    `SELECT m.seq,m.envelope,i.read_at,(SELECT json_group_array(json_array(emoji,participant_id)) FROM reactions r WHERE r.message_id=m.id) reactions
 FROM messages m JOIN channel_members cm ON cm.channel_id=m.channel_id AND cm.participant_id=?
 ${inbox ? "JOIN" : "LEFT JOIN"} inbox i ON i.message_id=m.id AND i.participant_id=cm.participant_id WHERE m.workspace_id=? AND m.seq<? AND m.seq>? ${filters.map((f) => " AND " + f).join("")} ORDER BY m.seq DESC LIMIT ?`,
    p.id,
    p.workspace_id,
    before,
    after,
    ...params,
    limit,
  );
  return list(
    rows.map((r) => {
      const reactions: Record<string, string[]> = Object.create(null);
      for (const [emoji, pid] of JSON.parse(r.reactions))
        (reactions[emoji] ??= []).push(pid);
      return {
        ...JSON.parse(r.envelope),
        seq: r.seq,
        read_at: r.read_at,
        reactions,
      };
    }),
    limit,
  );
}
