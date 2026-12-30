import { pushAction } from "./delivery/push";
import { check, run, type Args, type Context } from "./shared";
import { access } from "./access";
import { messaging } from "./messages";
import { records } from "./records";
import { deliveryAction } from "./delivery";
import { taskActions, taskReads, taskAction } from "./tasks";
export { actorByHash, authenticate, bootstrap, enroll } from "./access";

const admin = ["invite", "policy", "audit", "control", "rotate"];
export const reads = [
  "me",
  "push_settings",
  "push_open",
  "workspaces",
  "participants",
  "teams",
  "projects",
  "channels",
  "history",
  "inbox",
  "work",
  "decisions",
  "artifacts",
  "artifact",
  "context",
  "subscriptions",
  "events",
  "diagnostics",
  "realtime",
  "audit",
  ...taskReads,
];
export async function execute(
  c: Context,
  action: string,
  a: Args,
): Promise<any> {
  const { db, actor: p } = c;
  check(p.scopes.includes("read"), "Read scope required", 403);
  if (admin.includes(action))
    check(
      p.role === "owner" && p.scopes.includes("admin"),
      "Owner required",
      403,
    );
  const write = !reads.includes(action);
  if (write && action !== "ack") {
    check(
      p.role !== "observer" && p.scopes.includes("write"),
      "Write scope required",
      403,
    );
    if (
      !admin.includes(action) &&
      !["unsubscribe", "update_profile", "push_revoke"].includes(action)
    )
      check(!p.paused && !p.workspace_paused, "Communication paused", 409);
  }
  if (Date.now() - p.last_active > 30000)
    await run(
      db,
      "UPDATE participants SET last_active=? WHERE id=?",
      Date.now(),
      p.id,
    );
  let result;
  if (action.startsWith("push_")) result = await pushAction(c, action, a);
  else if (taskActions.includes(action))
    result = await taskAction(c, action, a);
  else if (
    ["send", "direct", "history", "inbox", "ack", "react"].includes(action)
  )
    result = await messaging(c, action, a);
  else if (
    [
      "subscriptions",
      "events",
      "diagnostics",
      "realtime",
      "subscribe",
      "unsubscribe",
    ].includes(action)
  )
    result = await deliveryAction(c, action, a);
  else if (
    [
      "work",
      "decisions",
      "artifacts",
      "artifact",
      "context",
      "request_work",
      "update_work",
      "decide",
      "publish",
    ].includes(action)
  )
    result = await records(c, action, a);
  else result = await access(c, action, a);
  if (write && action !== "ack")
    await run(
      db,
      "INSERT INTO audit(workspace_id,participant_id,action,target,created_at) VALUES(?,?,?,?,?)",
      p.workspace_id,
      p.id,
      action === "control" ? "control." + a.action : action,
      result?.id ??
        a.participant_id ??
        a.thread_id ??
        a.channel_id ??
        a.id ??
        null,
      Date.now(),
    );
  return result;
}
