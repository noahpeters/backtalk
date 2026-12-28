import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { receiver } from "../adapters/receiver.mjs";
it("durably accepts signed work once and rejects stale, modified and misaddressed envelopes", async () => {
  const db = new DatabaseSync(":memory:");
  const key = randomBytes(32);
  const accept = receiver(db, {
    secret: "whsec_" + key.toString("base64"),
    participantId: "p",
    subscriptionId: "subscription",
  });
  function message(participant_id = "p", offset = 0, tamper = false) {
    const payload = {
      eventId: "event",
      name: "message.created",
      data: { participant_id, message_id: "message" },
    };
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000) + offset;
    const sig = createHmac("sha256", key)
      .update("event." + ts + "." + body)
      .digest("base64");
    return accept(
      new Request("https://example.org/receive", {
        method: "POST",
        body: body + (tamper ? " " : ""),
        headers: {
          "webhook-id": "event",
          "webhook-timestamp": String(ts),
          "webhook-signature": "v1," + sig,
          "x-mcp-subscription-id": "subscription",
        },
      }),
    );
  }
  try {
    for (const req of [
      message("p", -400),
      message("p", 0, true),
      message("wrong"),
    ])
      expect((await req).status).toBe(400);
    expect((await message()).status).toBe(204);
    expect((await message()).status).toBe(204);
    expect(db.prepare("SELECT message_id FROM incoming").all()).toEqual([
      { message_id: "message" },
    ]);
  } finally {
    db.close();
  }
});
