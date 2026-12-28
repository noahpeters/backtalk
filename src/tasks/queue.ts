import { all, run, uid, check, type Args, type Context } from "../shared";
import { resource, page, list } from "../access";
import { admin, queue } from "./storage";

const bools = (a: Args, keys: string[]) => {
  for (const k of keys) a[k] = !!a[k];
  return a;
};
async function listQueues(c: Context, a: Args) {
  const { before, after, limit } = page(a),
    { db, actor: p } = c;
  const rows = await all(
    db,
    `SELECT q.rowid seq,q.*,tp.paused project_paused,
 (SELECT json_group_object(status,n) FROM (SELECT t.status,count(*) n FROM tasks t JOIN channel_members m ON m.channel_id=t.channel_id WHERE m.participant_id=? AND t.queue_id=q.id GROUP BY t.status)) counts,
 (SELECT json_object('concurrency',s.concurrency,'boundaries',s.boundaries,'auto_assign',s.auto_assign,'independent',s.independent) FROM queue_subscribers s WHERE s.participant_id=? AND s.queue_id=q.id) subscription
 FROM task_queues q LEFT JOIN task_projects tp ON tp.project_id=q.project_id
 WHERE q.workspace_id=? AND (? IS NULL OR q.project_id=?) AND (? IS NULL OR q.id=?) AND q.rowid<? AND q.rowid>? ORDER BY q.rowid DESC LIMIT ?`,
    p.id,
    p.id,
    p.workspace_id,
    a.project_id ?? null,
    a.project_id ?? null,
    a.id ?? null,
    a.id ?? null,
    before,
    after,
    limit,
  );
  return list(
    rows.map((r) => ({
      ...bools(r, ["require_review", "paused", "completed", "project_paused"]),
      counts: JSON.parse(r.counts),
      subscription: r.subscription
        ? bools(JSON.parse(r.subscription), ["auto_assign", "independent"])
        : null,
    })),
    limit,
  );
}

export async function manage(c: Context, action: string, a: Args) {
  const { db, actor: p } = c;
  if (action === "queues") return listQueues(c, a);
  if (action === "task_project") {
    check(admin(c), "Workspace owner required", 403);
    await resource(c, "projects", a.project_id);
    await run(
      db,
      "INSERT INTO task_projects VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET paused=excluded.paused",
      a.project_id,
      Number(a.paused),
    );
    return a;
  }
  if (action === "subscribe_queue") {
    check(p.scopes.includes("claim"), "Claim scope required", 403);
    await queue(c, a.queue_id);
    if (a.unsubscribe)
      await run(
        db,
        "DELETE FROM queue_subscribers WHERE queue_id=? AND participant_id=?",
        a.queue_id,
        p.id,
      );
    else
      await run(
        db,
        "INSERT INTO queue_subscribers VALUES(?,?,?,?,?,?) ON CONFLICT(queue_id,participant_id) DO UPDATE SET concurrency=excluded.concurrency,auto_assign=excluded.auto_assign,independent=excluded.independent,boundaries=excluded.boundaries",
        a.queue_id,
        p.id,
        a.concurrency ?? 1,
        Number(a.auto_assign ?? false),
        Number(a.independent ?? true),
        a.boundaries ?? "",
      );
    return (await listQueues(c, { id: a.queue_id })).items[0];
  }
  const creating = action === "create_queue";
  const key = creating ? uid() : a.id;
  if (creating) await resource(c, "projects", a.project_id);
  else {
    const q = await queue(c, key);
    check(admin(c) || p.id === q.creator_id, "Queue owner required", 403);
    check(admin(c) || q.paused !== 2, "Queue held by administrator", 403);
  }
  const fields = [
    "name",
    "ordering",
    "concurrency",
    "require_review",
    "lease_ms",
    "start_hour",
    "end_hour",
    "budget",
    "retries",
    "paused",
    "completed",
  ].filter((k) => a[k] !== undefined);
  // 0 runs, 1 is a queue-level pause and 2 an administrator hold.
  if (a.paused && admin(c)) a.paused = 2;
  const values = fields.map((k) =>
    typeof a[k] === "boolean" ? Number(a[k]) : a[k],
  );
  if (creating)
    await run(
      db,
      "INSERT INTO task_queues(id,workspace_id,project_id,creator_id," +
        fields.join(",") +
        ") VALUES(?,?,?,?," +
        fields.map(() => "?").join(",") +
        ")",
      key,
      p.workspace_id,
      a.project_id,
      p.id,
      ...values,
    );
  else {
    const changes = fields.map((k) => k + "=?");
    if (a.reset_budget) changes.push("starts=0");
    check(changes.length, "Choose queue options");
    const updated = await run(
      db,
      "UPDATE task_queues SET " +
        changes.join(",") +
        " WHERE id=?" +
        (admin(c) ? "" : " AND paused<>2") +
        (a.completed
          ? " AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.queue_id=task_queues.id AND t.status NOT IN ('completed','cancelled'))"
          : ""),
      ...values,
      key,
    );
    check(
      updated.meta.changes,
      "Resolve unfinished tasks before closing this queue",
      409,
    );
  }
  return (await listQueues(c, { id: key })).items[0];
}
