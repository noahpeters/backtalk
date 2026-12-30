import {
  all,
  one,
  check,
  Fault,
  uid,
  type Args,
  type Context,
} from "../shared";
import { list, page, member, resource, validateMembers } from "../access";
import { send, type Activity } from "../messages";
const json = JSON.stringify;
const arrays = [
  "criteria",
  "dependencies",
  "capabilities",
  "artifacts",
  "references",
  "repositories",
];
const columns = [
  "id",
  "workspace_id",
  "project_id",
  "queue_id",
  "creator_id",
  "assignee_id",
  "channel_id",
  "thread_id",
  "parent_id",
  "title",
  "status",
  "priority",
  "position",
  "description",
  "due_at",
  "require_review",
  "paused",
  "revision",
  "created_at",
  "updated_at",
  "completed_at",
  "result",
  "execution_id",
  "lease_until",
  "failures",
  "notified_at",
  "attempts",
  "offered_to",
  "offer_until",
  ...arrays,
];
const keys = columns.map((k) => '"' + k + '"');
export const closed = (t: Args) =>
  ["completed", "cancelled"].includes(t.status);
export const admin = (c: Context) =>
  c.actor.role === "owner" && c.actor.scopes.includes("admin");
function parse(row: Args) {
  for (const field of arrays) row[field] = JSON.parse(row[field]);
  row.require_review = !!row.require_review;
  row.paused = !!row.paused;
  return row;
}
export async function task(c: Context, id: string) {
  const result = await one(
    c.db,
    "SELECT t.* FROM tasks t JOIN channel_members m ON m.channel_id=t.channel_id WHERE t.id=? AND t.workspace_id=? AND m.participant_id=?",
    id,
    c.actor.workspace_id,
    c.actor.id,
  );
  check(result, "Task unavailable", 404);
  return parse(result);
}
export async function details(c: Context, id: string, a: Args) {
  const { before, after, limit } = page(a);
  const t = await task(c, id);
  const [dependency_status, history, reviews, subtasks, executions] =
    await Promise.all([
      all(
        c.db,
        "SELECT id,title,status FROM tasks WHERE channel_id=? AND id IN (SELECT value FROM json_each(?))",
        t.channel_id,
        json(t.dependencies),
      ),
      all(
        c.db,
        "SELECT task_id,revision,actor_id,action,detail,created_at" +
          (a.include_snapshots ? ",snapshot" : "") +
          " FROM task_history WHERE task_id=? AND revision<? AND revision>? ORDER BY revision DESC LIMIT ?",
        id,
        before,
        after,
        limit,
      ),
      all(
        c.db,
        "SELECT * FROM task_reviews WHERE task_id=? ORDER BY revision DESC",
        id,
      ),
      all(
        c.db,
        "SELECT id,title,status FROM tasks WHERE parent_id=? AND channel_id=?",
        id,
        t.channel_id,
      ),
      all(
        c.db,
        "SELECT * FROM task_executions WHERE task_id=? ORDER BY created_at DESC",
        id,
      ),
    ]);
  return {
    ...t,
    dependency_status,
    history_before: history.length === limit ? history.at(-1)?.revision : null,
    history: history.map((r) =>
      r.snapshot ? { ...r, snapshot: JSON.parse(r.snapshot) } : r,
    ),
    reviews: reviews.map((r) => ({ ...r, verified: JSON.parse(r.verified) })),
    subtasks,
    executions,
  };
}
export async function search(c: Context, a: Args) {
  const { limit, before, after } = page(a);
  const conditions = [],
    values: unknown[] = [];
  for (const k of [
    "queue_id",
    "assignee_id",
    "channel_id",
    "project_id",
    "parent_id",
    "status",
  ])
    if (a[k]) {
      conditions.push("t." + k + "=?");
      values.push(a[k]);
    }
  if (a.q) {
    conditions.push("instr(lower(t.title||' '||t.description),lower(?))>0");
    values.push(a.q);
  }
  if (a.available) {
    check(c.actor.scopes.includes("claim"), "Claim scope required", 403);
    conditions.push(
      "EXISTS(SELECT 1 FROM eligible_tasks e WHERE e.task_id=t.id AND e.participant_id=m.participant_id)",
    );
  }
  const rows = await all(
    c.db,
    `SELECT t.rowid seq,t.* FROM tasks t JOIN channel_members m ON m.channel_id=t.channel_id WHERE m.participant_id=? AND t.workspace_id=? AND t.rowid<? AND t.rowid>? ${conditions.map((v) => " AND " + v).join("")} ORDER BY t.rowid DESC LIMIT ?`,
    c.actor.id,
    c.actor.workspace_id,
    before,
    after,
    ...values,
    limit,
  );
  return list(rows.map(parse), limit);
}

export async function validate(c: Context, t: Args) {
  const h = await member(c, t.channel_id);
  if (t.queue_id) {
    const q = await queue(c, t.queue_id);
    check(!q.completed, "Queue closed", 409);
    t.project_id ??= q.project_id;
    check(q.project_id === t.project_id, "Queue project mismatch");
  }
  t.project_id ??= h.project_id;
  if (t.project_id) await resource(c, "projects", t.project_id);
  check(
    !h.project_id || h.project_id === t.project_id,
    "Channel project mismatch",
  );
  if (t.assignee_id) await validateMembers(c, [t.assignee_id], t.channel_id);
  const linked = [
    ...new Set([...t.dependencies, ...(t.parent_id ? [t.parent_id] : [])]),
  ];
  if (linked.length)
    check(
      (
        await one(
          c.db,
          "SELECT count(*) n FROM tasks WHERE channel_id=? AND id IN (SELECT value FROM json_each(?))",
          t.channel_id,
          json(linked),
        )
      )?.n === linked.length,
      "Missing or inaccessible related task",
    );
  if (t.artifacts.length)
    check(
      (
        await one(
          c.db,
          "SELECT count(*) n FROM records WHERE kind='artifacts' AND channel_id=? AND id IN (SELECT value FROM json_each(?))",
          t.channel_id,
          json(t.artifacts),
        )
      )?.n === t.artifacts.length,
      "Missing artifact",
    );
  if (t.thread_id)
    check(
      await one(
        c.db,
        "SELECT 1 FROM messages WHERE channel_id=? AND thread_id=id AND id=?",
        t.channel_id,
        t.thread_id,
      ),
      "Unknown thread",
    );
}
export async function queue(c: Context, id: string) {
  const q = await one(
    c.db,
    "SELECT * FROM task_queues WHERE id=? AND workspace_id=?",
    id,
    c.actor.workspace_id,
  );
  check(q, "Queue unavailable", 404);
  return q;
}

// Failing this constraint rolls back the entire D1 batch, including the message
// and inbox fanout. Re-evaluate capacity and lease validity inside the write.
export const guard = (c: Context, query: string, ...args: unknown[]) =>
  c.db
    .prepare(
      "INSERT INTO task_history(task_id) SELECT NULL WHERE NOT EXISTS (" +
        query +
        ")",
    )
    .bind(...args);

// These names come only from validated state changes. Never derive them from
// participant content, arbitrary status messages or client-supplied payloads.
type TaskSignal =
  | "task.available"
  | "task.assigned"
  | "task.blocked"
  | "task.completed"
  | "review.requested"
  | "review.result";

type Event = {
  signal?: TaskSignal;
  dependencyId?: string;
  action: string;
  detail?: string;
  checks?: D1PreparedStatement[];
  extra?: D1PreparedStatement[];
  silent?: boolean;
  recipients?: string[];
  type?: string;
  key?: string;
};
async function targets(c: Context, t: Args, event: Event) {
  // A creator or submitter can lose access during a long-running task.
  // Preserve the transition even if nobody can currently receive the event.
  const ids = event.recipients ?? [];
  if (event.signal === "task.completed") ids.push(t.creator_id);
  if (event.signal === "task.blocked" || event.signal === "review.result") {
    ids.push(t.creator_id);
    if (t.assignee_id) ids.push(t.assignee_id);
  }
  if (!ids.length) return [];
  const members = await all(
    c.db,
    `SELECT p.id FROM participants p
    JOIN channel_members m ON m.participant_id=p.id AND m.channel_id=?
    WHERE p.workspace_id=? AND p.revoked=0 AND p.id<>?
    AND p.id IN (SELECT value FROM json_each(?))`,
    t.channel_id,
    c.actor.workspace_id,
    c.actor.id,
    json(ids),
  );
  return members.map((p) => p.id);
}
export async function save(c: Context, t: Args, event: Event) {
  const { db, actor } = c,
    now = Date.now(),
    prior = t.revision;
  t.revision = prior + 1;
  t.updated_at = now;
  const statements = (msg?: Args) => {
    t.thread_id ??= msg?.thread_id;
    const values = columns.map((k) =>
      arrays.includes(k)
        ? json(t[k])
        : typeof t[k] === "boolean"
          ? Number(t[k])
          : (t[k] ?? null),
    );
    const update = prior
      ? db
          .prepare(
            "UPDATE tasks SET " +
              keys.map((k) => k + "=?").join(",") +
              " WHERE id=? AND revision=?",
          )
          .bind(...values, t.id, prior)
      : db
          .prepare(
            "INSERT INTO tasks(" +
              keys.join(",") +
              ") VALUES(" +
              columns.map(() => "?").join(",") +
              ")",
          )
          .bind(...values);
    const checks = event.checks ?? [];
    if (prior)
      checks.push(
        guard(c, "SELECT 1 FROM tasks WHERE id=? AND revision=?", t.id, prior),
      );
    const history = db
      .prepare("INSERT INTO task_history VALUES(?,?,?,?,?,?,?)")
      .bind(
        t.id,
        t.revision,
        actor.id,
        event.action,
        event.detail ?? "",
        now,
        json(t),
      );
    const link = msg
      ? [
          db
            .prepare(
              `INSERT INTO push_tasks
      SELECT ?,?,CASE WHEN ? IS NOT (SELECT json_extract(snapshot,'$.assignee_id') FROM task_history WHERE task_id=? AND revision=?) THEN ? END`,
            )
            .bind(
              msg.id,
              t.id,
              t.assignee_id ?? null,
              t.id,
              prior,
              t.assignee_id ?? null,
            ),
        ]
      : [];
    return [...checks, update, history, ...link, ...(event.extra ?? [])];
  };
  try {
    if (event.silent) await db.batch(statements());
    else {
      const recipients = await targets(c, t, event);
      const activity: Activity | undefined = event.signal
        ? {
            name: event.signal,
            task_id: t.id,
            project_id: t.project_id,
            queue_id: t.queue_id,
            status: t.status,
            ...(event.dependencyId
              ? { dependency_id: event.dependencyId }
              : {}),
          }
        : undefined;
      const result = await send(
        c,
        {
          channel_id: t.channel_id,
          reply_to: t.thread_id ?? undefined,
          type: event.type ?? "status",
          recipients,
          expects_response:
            recipients.length > 0 &&
            (event.type === "request" ||
              event.type === "review_request" ||
              event.signal === "task.blocked"),
          content:
            event.action +
            " · " +
            t.title +
            (event.detail ? "\n" + event.detail : ""),
          payload: {
            task_id: t.id,
            revision: t.revision,
            status: t.status,
            execution_id: t.execution_id ?? null,
          },
          idempotency_key: event.key,
        },
        statements,
        activity,
      );
      if (result.duplicate) return task(c, result.payload.task_id);
    }
  } catch (e) {
    if (String(e).includes("task_history.task_id"))
      throw new Fault(409, "Task state changed or dispatch is paused");
    if (String(e).includes("Task relationship cycle"))
      throw new Fault(409, "Task relationship cycle");
    throw e;
  }
  return task(c, t.id);
}
export async function create(c: Context, a: Args) {
  const { idempotency_key, ...fields } = a;
  const fallback =
    a.channel_id ??
    (a.parent_id
      ? (await task(c, a.parent_id)).channel_id
      : (
          await one(
            c.db,
            "SELECT id FROM channels WHERE workspace_id=? AND name='general' AND private=0 ORDER BY rowid LIMIT 1",
            c.actor.workspace_id,
          )
        )?.id);
  check(fallback, "Choose a channel");
  const t: Args = {
    status: "backlog",
    priority: "normal",
    position: 0,
    description: "",
    require_review: false,
    paused: false,
    criteria: [],
    capabilities: [],
    dependencies: [],
    artifacts: [],
    references: [],
    repositories: [],
    ...fields,
    id: uid(),
    revision: 0,
    creator_id: c.actor.id,
    workspace_id: c.actor.workspace_id,
    created_at: Date.now(),
    channel_id: fallback,
  };
  await validate(c, t);
  const checks = t.queue_id
    ? [
        guard(
          c,
          "SELECT 1 FROM task_queues WHERE id=? AND completed=0",
          t.queue_id,
        ),
      ]
    : [];
  if (!admin(c)) {
    // Enforce both a creator's unresolved backlog and a lifetime ceiling on the
    // whole follow-up tree, including nested tasks created by different agents.
    checks.push(
      guard(
        c,
        `SELECT 1 FROM workspaces w WHERE w.id=? AND
 (SELECT count(*) FROM tasks WHERE creator_id=? AND status NOT IN ('completed','cancelled'))<coalesce(json_extract(w.policy,'$.backlog_limit'),100)`,
        c.actor.workspace_id,
        c.actor.id,
      ),
    );
    if (t.parent_id)
      checks.push(
        guard(
          c,
          `WITH RECURSIVE ancestors(id,parent_id) AS (
 SELECT id,parent_id FROM tasks WHERE id=? UNION SELECT t.id,t.parent_id FROM tasks t JOIN ancestors a ON t.id=a.parent_id
 ), tree(id) AS (SELECT id FROM ancestors WHERE parent_id IS NULL UNION SELECT t.id FROM tasks t JOIN tree x ON t.parent_id=x.id)
 SELECT 1 FROM workspaces w WHERE w.id=? AND (SELECT count(*) FROM tree)<=coalesce(json_extract(w.policy,'$.followup_limit'),25)`,
          t.parent_id,
          c.actor.workspace_id,
        ),
      );
  }
  return save(c, t, {
    action: "created",
    key: idempotency_key ? "task:" + idempotency_key : undefined,
    checks,
  });
}
