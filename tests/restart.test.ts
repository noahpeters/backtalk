import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixture } from "./util";
import { bootstrap, authenticate, enroll, execute } from "../src/core";
import { mcpEvent, recover, deliverQueue } from "../src/delivery";
import type { Args } from "../src/shared";

it("reopens the D1 store in a new runtime, delivers an interrupted message and renews at the same cursor", async () => {
  const storage = mkdtempSync(join(tmpdir(), "backtalk-events-"));
  let f = await fixture(storage);
  const secret = f.env.DELIVERY_SECRET;
  const params = {
    name: "message.direct",
    arguments: {},
    delivery: {
      mode: "webhook",
      url: "https://receiver.example/event",
      secret: "whsec_" + btoa(crypto.randomUUID()),
    },
  };
  const delivered: Args[] = [];
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      expect(String(url)).toBe(params.delivery.url);
      const body = JSON.parse(String(init!.body));
      if (body.challenge) return Response.json({ challenge: body.challenge });
      delivered.push(body);
      return new Response(null, { status: 204 });
    });
  try {
    f.env.WEBHOOK_HOSTS = "receiver.example";
    const root = await bootstrap(f.env, {
      secret: f.env.BOOTSTRAP_SECRET,
      workspace: "Restart",
      name: "First",
    });
    const c = {
      ...f,
      actor: await authenticate(f.env, root.token),
      request: new Request("https://example.test"),
    };
    const invitation = await execute(c, "invite", {});
    const second = await enroll(f.env, {
      invite: invitation.invite,
      name: "Second",
    });
    const recipient = await authenticate(f.env, second.token);
    const sub = (await mcpEvent(
      f.env,
      recipient,
      "events/subscribe",
      params,
    )) as Args;
    const { message } = await execute(c, "direct", {
      recipients: [recipient.id],
      content: "Interrupted",
    });
    await f.dispose();
    f = await fixture(storage, true);
    f.env.WEBHOOK_HOSTS = "receiver.example";
    f.env.DELIVERY_SECRET = secret;
    const ids: string[] = [];
    f.env.EVENTS = {
      send: async ({ id }: { id: string }) => {
        ids.push(id);
      },
    } as unknown as Queue;
    const restored = await authenticate(f.env, second.token);
    expect(restored.id).toBe(recipient.id);
    await recover(f.env);
    expect(ids).toHaveLength(1);
    await deliverQueue(
      {
        messages: ids.map((id) => ({
          body: { id },
          ack: vi.fn(),
          retry: vi.fn(),
        })),
      } as unknown as MessageBatch<{ id: string }>,
      f.env,
    );
    expect(delivered).toMatchObject([
      { eventId: ids[0], name: params.name, data: { message_id: message.id } },
    ]);
    const renewed = await mcpEvent(f.env, restored, "events/subscribe", {
      ...params,
      cursor: sub.cursor,
    });
    expect(renewed).toMatchObject({
      id: sub.id,
      cursor: delivered[0].cursor,
      truncated: false,
    });
    expect(ids).toHaveLength(1);
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    mock.mockRestore();
    await f.dispose();
    rmSync(storage, { recursive: true, force: true });
  }
}, 60000);
