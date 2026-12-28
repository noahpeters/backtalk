import { one, check, uid, Fault, type Context, type Args } from "../shared";
import { save, guard, queue, task, validate, closed, admin } from "./storage";

export const order = `CASE WHEN q.ordering='manual' THEN t.position ELSE CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END END,t.position,t.created_at,t.rowid`;
const activeQueue = `SELECT 1 FROM tasks t LEFT JOIN task_projects tp ON tp.project_id=t.project_id LEFT JOIN task_queues q ON q.id=t.queue_id WHERE t.id=? AND t.paused=0 AND coalesce(tp.paused,0)=0 AND coalesce(q.paused,0)=0 AND coalesce(q.completed,0)=0
 AND EXISTS(SELECT 1 FROM channels ch WHERE ch.id=t.channel_id AND ch.paused=0 AND ch.stopped=0 AND ch.archived=0)
 AND NOT EXISTS(SELECT 1 FROM thread_controls x WHERE x.thread_id=t.thread_id AND (x.paused OR x.stopped))`;

export async function claim(c: Context, a: Args): Promise<Args> {
  const { db, actor: p } = c;
  check(a.id || a.queue_id, "Specify a task or queue");
  check(p.scopes.includes("claim"), "Claim scope required", 403);
  if (a.queue_id) await queue(c, a.queue_id);
  // A racing worker may have claimed the first item since our selection.
  for (let retry = 0; retry < 4; retry++) {
    const row = await one(
      db,
      `SELECT e.task_id,q.lease_ms FROM eligible_tasks e JOIN tasks t ON t.id=e.task_id LEFT JOIN task_queues q ON q.id=e.queue_id
 WHERE e.participant_id=? AND e.workspace_id=? AND (? IS NULL OR e.queue_id=?) AND (? IS NULL OR e.task_id=?) ORDER BY ${order} LIMIT 1`,
      p.id,
      p.workspace_id,
      a.queue_id ?? null,
      a.queue_id ?? null,
      a.id ?? null,
      a.id ?? null,
    );
    if (!row) {
      check(!a.id, "Task unavailable or participant ineligible", 409);
      return { empty: true };
    }
    const t = await task(c, row.task_id);
    const now = Date.now(),
      execution = uid(),
      max = row.lease_ms ?? 900000;
    const until = now + Math.min(max, a.lease_ms ?? max);
    Object.assign(t, {
      assignee_id: p.id,
      status: "in_progress",
      offered_to: null,
      offer_until: null,
      execution_id: execution,
      lease_until: until,
    });
    try {
      return await save(c, t, {
        action: "claimed",
        checks: [
          guard(
            c,
            "SELECT 1 FROM eligible_tasks WHERE task_id=? AND participant_id=?",
            t.id,
            p.id,
          ),
        ],
        extra: [
          db
            .prepare(
              "INSERT INTO task_executions(id,task_id,participant_id,status,lease_until,created_at,updated_at) VALUES(?,?,?,'claimed',?,?,?)",
            )
            .bind(execution, t.id, p.id, until, now, now),
          db
            .prepare("UPDATE task_queues SET starts=starts+1 WHERE id=?")
            .bind(t.queue_id),
        ],
      });
    } catch (e) {
      if (a.id || !(e instanceof Fault) || e.status !== 409) throw e;
    }
  }
  throw new Fault(409, "Dispatch busy, retry");
}

export async function edit(c: Context, a: Args) {
  const t = await task(c, a.id);
  check(!closed(t), "Task is closed", 409);
  const manager = admin(c) || c.actor.id === t.creator_id;
  if (t.paused && !admin(c)) {
    // Only the participant who paused it, or a human administrator, can resume it.
    const last = await one(
      c.db,
      "SELECT actor_id FROM task_history WHERE task_id=? AND revision=?",
      t.id,
      t.revision,
    );
    check(
      last?.actor_id === c.actor.id && a.paused === false,
      "Task held by another participant",
      403,
    );
  }
  if (t.queue_id && !admin(c)) {
    const hold = await one(
      c.db,
      `SELECT 1 FROM task_queues WHERE id=? AND paused=2`,
      t.queue_id,
    );
    check(!hold, "Queue held by administrator", 403);
  }

  check(
    manager || c.actor.id === t.assignee_id,
    "Creator or assignee required",
    403,
  );
  const { reason, id: _id, ...patch } = a;
  const newlyBlocked = a.status === "blocked" && t.status !== "blocked";
  const transfer =
    "assignee_id" in patch && patch.assignee_id !== t.assignee_id;
  check(
    manager ||
      Object.keys(patch).every((k) =>
        ["status", "assignee_id", "artifacts", "references", "paused"].includes(
          k,
        ),
      ),
    "Creator required to change requirements",
    403,
  );
  check(
    manager || patch.status !== "cancelled",
    "Creator required to cancel",
    403,
  );
  check(
    t.status !== "in_review" ||
      (manager &&
        (a.status === "cancelled" ||
          Object.keys(patch).every((k) => k === "paused"))),
    "Review pending",
    409,
  );
  const extra = [];
  if (t.execution_id && (patch.status || transfer || patch.paused === true)) {
    extra.push(
      c.db
        .prepare(
          "UPDATE task_executions SET status='cancelled',updated_at=? WHERE id=?",
        )
        .bind(Date.now(), t.execution_id),
    );
    Object.assign(t, {
      execution_id: null,
      lease_until: null,
      status: "ready",
    });
  }
  check(
    !t.execution_id ||
      Object.keys(patch).every((k) => ["artifacts", "references"].includes(k)),
    "Release execution before changing requirements",
    409,
  );
  const q = t.queue_id ? await queue(c, t.queue_id) : null;
  if (transfer || (patch.status === "ready" && t.status === "blocked")) {
    t.attempts++;
    if (t.attempts > (q?.retries ?? 2) + 1) {
      check(
        admin(c),
        "Reassignment limit reached, owner intervention required",
        409,
      );
      t.attempts = 0;
      t.failures = 0;
    }
  }
  if (patch.status === "ready" && t.failures > (q?.retries ?? 2)) {
    check(admin(c), "Repeated failure requires owner intervention", 409);
    t.failures = 0;
  }
  Object.assign(t, patch, {
    notified_at: null,
    offered_to: null,
    offer_until: null,
  });
  await validate(c, t);
  return save(c, t, {
    action: transfer
      ? "reassigned"
      : (a.status ?? (a.paused ? "paused" : "updated")),
    signal: newlyBlocked ? "task.blocked" : undefined,
    detail: reason,
    extra,
    silent:
      (a.paused !== undefined && (!newlyBlocked || t.paused)) ||
      a.status === "cancelled",
    checks: t.queue_id
      ? [
          guard(
            c,
            "SELECT 1 FROM task_queues WHERE id=? AND completed=0",
            t.queue_id,
          ),
        ]
      : [],
  });
}

async function reviewer(c: Context, t: Args) {
  const r = await one(
    c.db,
    "SELECT participant_id id FROM qualified_reviewers WHERE task_id=? ORDER BY participant_id=? DESC,last_active DESC LIMIT 1",
    t.id,
    t.creator_id,
  );
  return r ? [r.id] : [];
}

export async function execution(c: Context, a: Args, expired = false) {
  const { db, actor: p } = c;
  const row = await one(
    db,
    "SELECT id FROM tasks WHERE workspace_id=? AND execution_id=?",
    p.workspace_id,
    a.execution_id,
  );
  check(row, "Inactive execution", 409);
  const t = await task(c, row.id),
    now = Date.now();
  check(
    t.execution_id === a.execution_id && t.status === "in_progress",
    "Execution replaced",
    409,
  );
  check(
    expired || (p.id === t.assignee_id && p.scopes.includes("claim")),
    "Execution owner required",
    403,
  );
  check(
    expired ? t.lease_until <= now : t.lease_until > now,
    "Lease expired or renewed",
    409,
  );
  const q = t.queue_id ? await queue(c, t.queue_id) : null;
  const action = expired ? "expired" : a.action;
  const running = ["start", "heartbeat", "progress"].includes(action);
  let status = "running",
    recipients: string[] = [],
    type = "status",
    detail = a.detail;
  const checks = expired
    ? []
    : [
        guard(c, activeQueue, t.id),
        guard(
          c,
          "SELECT 1 FROM tasks WHERE execution_id=? AND lease_until>unixepoch('subsec')*1000",
          a.execution_id,
        ),
      ];
  if (running) {
    const max = q?.lease_ms ?? 900000;
    t.lease_until = now + Math.min(a.lease_ms ?? max, max);
  } else {
    t.execution_id = null;
    t.lease_until = null;
    t.notified_at = null;
    if (action === "submit") {
      check(a.result?.trim(), "A result is required");
      t.result = a.result;
      detail = a.result;
      status = "submitted";
      if (t.require_review || q?.require_review) {
        t.status = "in_review";
        type = "review_request";
        recipients = await reviewer(c, t);
      } else {
        t.status = "completed";
        t.completed_at = now;
        status = "completed";
      }
    } else {
      status =
        action === "release"
          ? "released"
          : action === "fail"
            ? "failed"
            : "expired";
      if (action === "fail")
        check(detail?.trim(), "A failure reason is required");
      t.failures++;
      t.assignee_id = null;
      t.status = t.failures > (q?.retries ?? 2) ? "blocked" : "ready";
      if (t.status === "blocked") {
        type = "request";
        recipients = await escalation(c, t);
        detail =
          "Retry limit reached. Owner intervention required. " + (detail ?? "");
      }
    }
  }
  const extra = [
    db
      .prepare(
        "UPDATE task_executions SET status=?,lease_until=coalesce(?,lease_until),progress=coalesce(?,progress),result=?,updated_at=? WHERE id=?",
      )
      .bind(
        status,
        t.lease_until,
        a.detail ?? null,
        a.result ?? null,
        now,
        a.execution_id,
      ),
  ];
  if (t.status === "blocked")
    extra.push(
      db
        .prepare(
          "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) VALUES(?,?,'task.escalate',?,?)",
        )
        .bind(p.workspace_id, p.id, t.id, now),
    );
  return save(c, t, {
    action,
    signal:
      t.status === "completed"
        ? "task.completed"
        : t.status === "in_review"
          ? "review.requested"
          : t.status === "blocked"
            ? "task.blocked"
            : undefined,
    type,
    detail,
    recipients,
    checks,
    extra,
    silent: action === "heartbeat" || (expired && t.status !== "blocked"),
  });
}

export async function review(c: Context, a: Args) {
  const t = await task(c, a.id);
  check(t.status === "in_review", "No review pending", 409);
  check(
    await one(
      c.db,
      "SELECT 1 FROM qualified_reviewers WHERE task_id=? AND participant_id=?",
      t.id,
      c.actor.id,
    ),
    "Independent qualified reviewer required",
    403,
  );
  const verified = a.verified ?? [];
  if (a.action === "approve") {
    check(
      t.criteria.every((v: string) => verified.includes(v)),
      "Verify each acceptance criterion",
    );
    t.status = "completed";
    t.completed_at = Date.now();
  } else if (a.action === "revise") {
    t.attempts++;
    const q = t.queue_id ? await queue(c, t.queue_id) : null;
    t.status = t.attempts > (q?.retries ?? 2) + 1 ? "blocked" : "ready";
    t.notified_at = null;
  } else t.status = "blocked";
  const extra = [
    c.db
      .prepare("INSERT INTO task_reviews VALUES(?,?,?,?,?,?,?,?)")
      .bind(
        uid(),
        t.id,
        t.revision,
        c.actor.id,
        a.action,
        a.findings,
        JSON.stringify(verified),
        Date.now(),
      ),
  ];
  return save(c, t, {
    action: a.action,
    detail: a.findings,
    signal: "review.result",
    type: "review_result",
    extra,
    checks: [guard(c, activeQueue, t.id)],
  });
}

export async function escalation(c: Context, t: Args) {
  // Do not notify a revoked creator or reveal private tasks to an administrator
  // without channel access. The workspace audit still records the intervention.
  const receiver = await one(
    c.db,
    `SELECT p.id FROM channel_members m JOIN participants p ON p.id=m.participant_id
   WHERE m.channel_id=? AND p.revoked=0 AND (p.role='owner' OR p.id=?) ORDER BY p.role='owner' DESC LIMIT 1`,
    t.channel_id,
    t.creator_id,
  );
  return receiver ? [receiver.id] : [];
}
