import { page, list } from "./access";
import { type Args, type Context, all, check, Fault, one } from "./shared";
import { subscribe, unsubscribe } from "./delivery/subscriptions";
import { EndpointError } from "./delivery/webhook";
import { realtime } from "./delivery/room";

export { Room } from "./delivery/room";
export { mcpEvent } from "./delivery/subscriptions";
export { deliverQueue, recover, notify } from "./delivery/outbox";

export async function deliveryAction(c: Context, action: string, a: Args) {
  const { env, db, actor } = c;
  const { limit, before, after } = page(a);
  check(actor.scopes.includes("read"), "Read scope required", 403);
  if (action === "subscribe" || action === "unsubscribe") {
    check(actor.scopes.includes("write"), "Write scope required", 403);
    if (action === "unsubscribe") return unsubscribe(db, actor, a.id);
    try {
      return await subscribe(env, actor, a);
    } catch (err) {
      if (err instanceof EndpointError) throw new Fault(400, err.data.reason);
      throw err;
    }
  }
  if (action === "realtime") return realtime(c, a.mode);
  if (action === "subscriptions") {
    const rows = await all(
      db,
      `SELECT rowid seq,id,mode,event_name,verified_at,filters,expires_at,batch_minutes,quiet_start,quiet_end,
      (expires_at IS NULL OR expires_at>?) AND (mode='inbox' OR mode=?) active
      FROM subscriptions WHERE participant_id=? AND disabled=0 AND rowid<? AND rowid>? ORDER BY rowid DESC LIMIT ?`,
      Date.now(),
      actor.activation ?? "manual",
      actor.id,
      before,
      after,
      limit,
    );
    return list(
      rows.map((r) => ({
        ...r,
        filters: JSON.parse(r.filters),
        active: !!r.active,
      })),
      limit,
    );
  }
  if (action === "events")
    return list(
      await all(
        db,
        `SELECT d.seq,d.id,s.event_name,d.subscription_id,d.message_id,d.created_at,d.status
    FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id JOIN messages m ON d.message_id=m.id
    JOIN channel_members cm ON cm.channel_id=m.channel_id AND cm.participant_id=s.participant_id
    WHERE s.participant_id=? AND s.disabled=0 AND m.workspace_id=? AND (? IS NULL OR s.id=?)
    AND d.seq<? AND d.seq>? ORDER BY d.seq DESC LIMIT ?`,
        actor.id,
        actor.workspace_id,
        a.subscription_id ?? null,
        a.subscription_id ?? null,
        before,
        after,
        limit,
      ),
      limit,
    );
  check(action === "diagnostics", "Unknown action", 404);
  const scope = `FROM inbox i JOIN messages m ON m.id=i.message_id
    JOIN channel_members cm ON cm.channel_id=m.channel_id AND cm.participant_id=?1
    WHERE m.workspace_id=?2 AND (?3=1 OR i.participant_id=?1) AND (?4 IS NULL OR m.id=?4)`;
  const args = [
    actor.id,
    actor.workspace_id,
    Number(actor.role === "owner"),
    a.message_id ?? null,
  ];
  const rows = await all(
    db,
    `SELECT i.rowid seq,i.*,
    (SELECT json_group_array(json_object('id',d.id,'mode',s.mode,'event_name',s.event_name,'status',d.status,'attempts',d.attempts,
      'next_at',d.next_at,'error',d.error,'delivered_at',d.delivered_at,'confirmed_at',d.confirmed_at,'confirmation_method',d.confirmation_method))
    FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id WHERE s.participant_id=i.participant_id AND d.message_id=i.message_id) deliveries
    ${scope} AND i.rowid<?5 AND i.rowid>?6 ORDER BY i.rowid DESC LIMIT ?7`,
    ...args,
    before,
    after,
    limit,
  );
  const counts = await one(
    db,
    `SELECT count(*) FILTER(WHERE status='pending') pending,count(*) FILTER(WHERE status='dead') dead,
    count(*) FILTER(WHERE status='delivered') delivered FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id
    JOIN messages m ON m.id=d.message_id JOIN channel_members cm ON cm.channel_id=m.channel_id AND cm.participant_id=?1
    WHERE m.workspace_id=?2 AND (?3=1 OR s.participant_id=?1) AND (?4 IS NULL OR m.id=?4)`,
    ...args,
  );
  return {
    ...list(
      rows.map((r) => ({
        ...r,
        activate: !!r.activate,
        deliveries: JSON.parse(r.deliveries),
      })),
      limit,
    ),
    counts,
  };
}
