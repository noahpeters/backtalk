import { z } from "zod";
import {
  all,
  one,
  run,
  check,
  uid,
  Fault,
  type Args,
  type Context,
  type Env,
} from "./shared";
import { taskSpecs } from "./tasks/fields";
import { details, search, create, save, guard, task } from "./tasks/storage";
import {
  claim,
  edit,
  execution,
  review,
  order,
  escalation,
} from "./tasks/execution";
import { manage } from "./tasks/queue";
export { taskActions, taskReads } from "./tasks/fields";

// Never send background messages as the human who added a task. The service
// has no credentials. It can only post inside the associated task discussion.
async function service(
  env: Env,
  ctx: ExecutionContext,
  w: string,
  h: string,
): Promise<Context> {
  const db = env.DB;
  let service = await one(
    db,
    "SELECT participant_id FROM task_services WHERE workspace_id=?",
    w,
  );
  if (!service) {
    const key = uid();
    await db.batch([
      db
        .prepare(
          "INSERT INTO participants(id,workspace_id,name,type,platform,role) SELECT ?,?,'Backtalk queue','service','Backtalk','member' WHERE NOT EXISTS(SELECT 1 FROM task_services WHERE workspace_id=?)",
        )
        .bind(key, w, w),
      db
        .prepare(
          "INSERT OR IGNORE INTO task_services SELECT workspace_id,id FROM participants WHERE id=?",
        )
        .bind(key),
    ]);
    service = await one(
      db,
      "SELECT participant_id FROM task_services WHERE workspace_id=?",
      w,
    );
  }
  const id = service!.participant_id;
  await run(db, "INSERT OR IGNORE INTO channel_members VALUES(?,?)", h, id);
  return {
    db,
    env,
    ctx,
    actor: { id, workspace_id: w, role: "member", scopes: ["write"] },
    request: new Request("https://queue.invalid/"),
  };
}

// Derive the final dependency unlock from committed history so a deferred
// offer (capacity, schedule, worker restart) keeps its cause. History rowid
// orders transactions even when wall clocks or millisecond timestamps tie.
// A re-offer or revision must not replay an earlier dependency event.
async function unlock(db: D1Database, t: Args): Promise<string | undefined> {
  if (!t.dependencies.length) return;
  const done = await one(
    db,
    `SELECT finish.task_id FROM tasks d
    JOIN task_history finish ON finish.task_id=d.id AND finish.revision=d.revision
    JOIN task_history waiting ON waiting.rowid=(
      SELECT max(h.rowid) FROM task_history h WHERE h.task_id=?1 AND h.rowid<finish.rowid)
    WHERE d.id IN (SELECT value FROM json_each(?2)) AND d.status='completed' AND d.channel_id=?3
      AND json_extract(waiting.snapshot,'$.status')='ready'
      AND d.id IN (SELECT value FROM json_each(waiting.snapshot,'$.dependencies'))
      AND NOT EXISTS (SELECT 1 FROM json_each(waiting.snapshot,'$.dependencies') dep
        WHERE NOT EXISTS (SELECT 1 FROM task_history h WHERE h.task_id=dep.value
          AND h.rowid<=finish.rowid AND json_extract(h.snapshot,'$.status')='completed'))
      AND NOT EXISTS (SELECT 1 FROM task_history h WHERE h.task_id=?1
        AND h.rowid>finish.rowid AND h.action IN ('available','assigned','claimed'))
    ORDER BY finish.rowid DESC LIMIT 1`,
    t.id,
    JSON.stringify(t.dependencies),
    t.channel_id,
  );
  return done?.task_id;
}
async function dispatch(env: Env, ctx: ExecutionContext, workspace?: string) {
  // Do not notify every queue member. Offer work to a single qualified,
  // opted-in candidate. Their actual execution still requires an atomic claim.
  const candidate = await one(
    env.DB,
    `SELECT e.*,t.revision,q.lease_ms FROM task_candidates e JOIN tasks t ON t.id=e.task_id LEFT JOIN task_queues q ON q.id=e.queue_id
 WHERE (? IS NULL OR e.workspace_id=?) AND (e.subscribed OR t.assignee_id=e.participant_id) AND t.notified_at IS NULL
 ORDER BY ${order},e.participant_id IS t.offered_to ASC,e.auto_assign DESC,e.last_active DESC LIMIT 1`,
    workspace ?? null,
    workspace ?? null,
  );
  if (!candidate) return;
  const c = await service(
    env,
    ctx,
    candidate.workspace_id,
    candidate.channel_id,
  );
  const t = await task(c, candidate.task_id);
  if (t.revision !== candidate.revision) return;
  t.notified_at = Date.now();
  if (!t.assignee_id) {
    t.offered_to = candidate.participant_id;
    t.offer_until = Date.now() + (candidate.lease_ms ?? 900000);
    if (candidate.auto_assign) t.assignee_id = candidate.participant_id;
  } else t.offer_until = Date.now() + (candidate.lease_ms ?? 900000);
  await save(c, t, {
    action: t.assignee_id ? "assigned" : "available",
    signal: t.assignee_id ? "task.assigned" : "task.available",
    dependencyId: await unlock(c.db, t),
    type: "request",
    recipients: [candidate.participant_id],
    checks: [
      guard(
        c,
        "SELECT 1 FROM task_candidates WHERE task_id=? AND participant_id=? AND (subscribed OR participant_id=?)",
        t.id,
        candidate.participant_id,
        t.assignee_id,
      ),
    ],
  });
}
async function background(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (e) {
    if (!(e instanceof Fault && e.status === 409))
      console.warn({
        event: "task_recovery_deferred",
        type: e instanceof Error ? e.name : "unknown",
      });
  }
}
export async function recoverTasks(env: Env, ctx: ExecutionContext) {
  const unclaimed = await all(
    env.DB,
    `SELECT t.* FROM tasks t LEFT JOIN participants p ON p.id=t.assignee_id
 LEFT JOIN task_queues q ON q.id=t.queue_id LEFT JOIN task_projects tp ON tp.project_id=t.project_id
 WHERE t.status='ready' AND t.paused=0 AND coalesce(q.paused,0)=0 AND coalesce(tp.paused,0)=0
 AND (t.offer_until<=? OR (t.assignee_id IS NOT NULL AND (p.revoked OR p.availability='unavailable'
 OR (t.updated_at+coalesce(q.lease_ms,900000)<=? AND NOT EXISTS(SELECT 1 FROM task_candidates e WHERE e.task_id=t.id AND e.participant_id=p.id)
 AND NOT EXISTS(SELECT 1 FROM json_each(t.dependencies) d JOIN tasks dep ON dep.id=d.value WHERE dep.status<>'completed')))))
 ORDER BY t.offer_until LIMIT 1`,
    Date.now(),
    Date.now(),
  );
  for (const row of unclaimed)
    await background(async () => {
      const c = await service(env, ctx, row.workspace_id, row.channel_id);
      const t = await task(c, row.id);
      if (t.revision !== row.revision) return;
      const q = await one(
        env.DB,
        "SELECT retries FROM task_queues WHERE id=?",
        t.queue_id,
      );
      t.attempts++;
      t.offered_to = t.assignee_id ?? t.offered_to;
      t.assignee_id = null;
      t.notified_at = null;
      t.offer_until = null;
      if (t.attempts > (q?.retries ?? 2)) t.status = "blocked";
      const blocked = t.status === "blocked";
      await save(c, t, {
        action: "offer expired",
        signal: blocked ? "task.blocked" : undefined,
        silent: !blocked,
        type: "request",
        detail: blocked ? "Unanswered offers require owner intervention." : "",
        recipients: blocked ? await escalation(c, t) : [],
        extra: blocked
          ? [
              env.DB.prepare(
                "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) VALUES(?,?,'task.escalate',?,?)",
              ).bind(t.workspace_id, c.actor.id, t.id, Date.now()),
            ]
          : [],
      });
    });
  const stale = await all(
    env.DB,
    "SELECT workspace_id,channel_id,execution_id FROM tasks WHERE status='in_progress' AND lease_until<=? ORDER BY lease_until LIMIT 2",
    Date.now(),
  );
  for (const row of stale)
    await background(async () => {
      const c = await service(env, ctx, row.workspace_id, row.channel_id);
      await execution(
        c,
        { execution_id: row.execution_id, detail: "Execution lease expired" },
        true,
      );
    });
  await background(() => dispatch(env, ctx));
}
export async function taskAction(
  c: Context,
  action: string,
  input: Args,
): Promise<Args> {
  check(Object.hasOwn(taskSpecs, action), "Unknown task action", 404);
  const spec = taskSpecs[action as keyof typeof taskSpecs];
  const args: Args = z
    .strictObject(spec[1])
    .parse(
      action === "tasks" && typeof input.available === "string"
        ? { ...input, available: z.stringbool().parse(input.available) }
        : input,
    );
  let result: Args;
  switch (action) {
    case "tasks":
      return search(c, args);
    case "task":
      return details(c, args.id, args);
    case "create_task":
      result = await create(c, args);
      break;
    case "update_task":
      result = await edit(c, args);
      break;
    case "claim_task":
      return claim(c, args);
    case "execution":
      result = await execution(c, args);
      break;
    case "review_task":
      result = await review(c, args);
      break;
    default:
      result = await manage(c, action, args);
  }
  if (
    !["queues", "create_queue"].includes(action) &&
    !["start", "heartbeat", "progress"].includes(args.action)
  ) {
    await background(() => dispatch(c.env, c.ctx, c.actor.workspace_id));
    if (result?.thread_id) return task(c, result.id);
  }
  return result;
}
