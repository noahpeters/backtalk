// Node 24. Open a separate database per trusted service, outside the public
// asset tree. Acknowledge only after the local inbox transaction commits.
import { createHmac, timingSafeEqual } from "node:crypto";
export function receiver(db, { secret, participantId, subscriptionId, eventName = "message.created" }) {
  if (!secret?.startsWith("whsec_") || !participantId)
    throw Error("Configure a signing key and participant");
  const key = Buffer.from(secret.slice(6), "base64");
  if (key.length < 24) throw Error("Short signing key");
  db.exec(`CREATE TABLE IF NOT EXISTS incoming(
  event_id TEXT PRIMARY KEY, participant_id TEXT NOT NULL, message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL, processed_at INTEGER,
  UNIQUE(participant_id,message_id))`);
  const store = db.prepare(
    "INSERT OR IGNORE INTO incoming(event_id,participant_id,message_id,received_at) VALUES(?,?,?,?)",
  );
  return async function accept(req) {
    const deny = () => new Response(null, { status: 400 });
    const h = (name) => req.headers.get(name) || "";
    const id = h("webhook-id"),
      time = h("webhook-timestamp");
    if (
      req.method !== "POST" ||
      !id ||
      !/^\d+$/.test(time) ||
      Math.abs(Number(time) - Date.now() / 1000) > 300
    )
      return deny();
    if (Number(h("content-length")) > 262144 || !req.body) return deny();
    const mac = createHmac("sha256", key).update(id + "." + time + ".");
    let size = 0;
    const chunks = [];
    for await (const chunk of req.body) {
      size += chunk.byteLength;
      if (size > 262144) return deny();
      mac.update(chunk);
      chunks.push(chunk);
    }
    const digest = mac.digest();
    const valid = h("webhook-signature")
      .split(" ")
      .some((sig) => {
        if (!sig.startsWith("v1,")) return false;
        const supplied = Buffer.from(sig.slice(3), "base64");
        return (
          supplied.length === digest.length && timingSafeEqual(supplied, digest)
        );
      });
    if (!valid) return deny();
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return deny();
    }
    if (
      data?.type === "verification" &&
      typeof data.challenge === "string" &&
      id.startsWith("verify_")
    )
      return Response.json({ challenge: data.challenge });
    if (
      !subscriptionId ||
      h("x-mcp-subscription-id") !== subscriptionId ||
      id !== data?.eventId
    )
      return deny();
    const events =
      data.name === "messages.created" ? data.data?.messages : [data];
    if (
      !Array.isArray(events) ||
      !events.length ||
      !events.every(
        (e) =>
          e?.name === eventName &&
          typeof e.eventId === "string" &&
          e.data?.participant_id === participantId &&
          typeof e.data.message_id === "string",
      )
    )
      return deny();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const e of events)
        store.run(e.eventId, participantId, e.data.message_id, Date.now());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return new Response(null, { status: 204 });
  };
}
