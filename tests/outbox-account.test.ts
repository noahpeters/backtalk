import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { fixture } from "./util";
import { deliverQueue, recover } from "../src/delivery/outbox";
import { seal } from "../src/delivery/webhook";
import { one, run, uid, type Args } from "../src/shared";

let f: Awaited<ReturnType<typeof fixture>>;
const posted = new Map<string, Args>();
const workspace = uid(),
  other = uid(),
  channel = uid(),
  sender = uid();
const client = uid(),
  wrongClient = uid();

beforeAll(async () => {
  f = await fixture();
  const db = f.db;
  f.env.WEBHOOK_HOSTS = "receiver.example";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    posted.set(body.data.message_id, body.data);
    return new Response(null, { status: 204 });
  });
  await db.batch([
    db
      .prepare("INSERT INTO workspaces(id,name) VALUES(?,'One'),(?,'Two')")
      .bind(workspace, other),
    db
      .prepare("INSERT INTO oauth_clients VALUES(?,'[]'),(?,'[]')")
      .bind(client, wrongClient),
    db
      .prepare(
        "INSERT INTO channels(id,workspace_id,name,kind) VALUES(?,?,'general','channel')",
      )
      .bind(channel, workspace),
    db
      .prepare(
        "INSERT INTO participants(id,workspace_id,name,type,platform,role) VALUES(?,?,'Sender','human','Browser','owner')",
      )
      .bind(sender, workspace),
  ]);
}, 30000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await f.dispose();
});

// Synthetic rows isolate the authorization decision after enqueue. No
// participant credential is issued and no external callback is contacted.
async function seed(kind: "child" | "oauth" | "bearer" = "child") {
  const { db } = f,
    now = Date.now(),
    until = now + 3600000;
  const root = uid(),
    child = uid(),
    sub = uid(),
    grant = uid(),
    msg = uid(),
    conversation = uid();
  const rootKey = uid(),
    childKey = kind === "child" ? "managed_" + uid() : uid(),
    alternate = uid();
  const callback = await seal(f.env, sub, {
    url: "https://receiver.example/event",
    secret: "whsec_" + btoa(uid()),
  });
  const scopes = JSON.stringify(["read", "write", "claim"]);
  const sql = (q: string, ...args: unknown[]) => db.prepare(q).bind(...args);
  await db.batch([
    sql(
      "INSERT INTO participants(id,workspace_id,name,type,platform,role,availability,activation) VALUES(?,?,'Account','service','MCP','member','unavailable','manual'),(?,?,'Participant','chatgpt_conversation','MCP','member','available','mcp_events')",
      root,
      workspace,
      child,
      workspace,
    ),
    sql("INSERT INTO channel_members VALUES(?,?)", channel, child),
    sql(
      "INSERT INTO credentials(token_hash,participant_id,expires_at,scopes) VALUES(?,?,?,?),(?,?,?,?),(?,?,?,?)",
      rootKey,
      root,
      until,
      scopes,
      childKey,
      child,
      until,
      scopes,
      alternate,
      child,
      until,
      scopes,
    ),
    sql(
      "INSERT INTO oauth_grants(id,parent_hash,client_id,resource,scopes,redirect_uri,challenge,access_hash,expires_at) VALUES(?,?,?,'https://worker.example/mcp','read write claim','https://client.example','',?,?)",
      grant,
      kind === "child" ? rootKey : childKey,
      client,
      uid(),
      until,
    ),
    sql("INSERT INTO conversation_accounts(participant_id) VALUES(?)", root),
    ...(kind === "child"
      ? [
          sql(
            "INSERT INTO conversation_bindings(participant_id,account_id,client_id,conversation_id,credential_hash,created_at) VALUES(?,?,?,?,?,?)",
            child,
            root,
            client,
            conversation,
            childKey,
            now,
          ),
        ]
      : []),
    sql(
      "INSERT INTO subscriptions(id,participant_id,mode,filters,callback,created_at,batch_minutes,token_hash,grant_id) VALUES(?,?,'mcp_events','{}',?,?,0,?,?)",
      sub,
      child,
      callback,
      now,
      kind === "oauth" ? null : childKey,
      kind === "bearer" ? null : grant,
    ),
    sql(
      "INSERT INTO messages(id,workspace_id,channel_id,sender_id,type,thread_id,created_at,envelope) VALUES(?,?,?,?,'request',?,?,'{}')",
      msg,
      workspace,
      channel,
      sender,
      msg,
      now,
    ),
    sql(
      "INSERT INTO inbox(message_id,participant_id,created_at,activate) VALUES(?,?,?,1)",
      msg,
      child,
      now,
    ),
  ]);
  const row = () =>
    one(
      db,
      "SELECT id,status,error FROM deliveries WHERE subscription_id=?",
      sub,
    );
  const deliver = async () => {
    const id = (await row())!.id;
    const retry = vi.fn(),
      ack = vi.fn();
    await deliverQueue(
      { messages: [{ body: { id }, ack, retry }] } as unknown as MessageBatch<{
        id: string;
      }>,
      f.env,
    );
    expect(retry).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledOnce();
    return row();
  };
  return {
    root,
    child,
    sub,
    grant,
    msg,
    conversation,
    rootKey,
    childKey,
    alternate,
    deliver,
  };
}

it("defers a paused account, then routes to the valid bound conversation without revealing account details", async () => {
  const s = await seed();
  await run(f.db, "UPDATE participants SET paused=1 WHERE id=?", s.root);
  await recover(f.env);
  expect(await s.deliver()).toMatchObject({
    status: "pending",
    error: "paused",
  });
  expect(posted.has(s.msg)).toBe(false);
  await run(f.db, "UPDATE participants SET paused=0 WHERE id=?", s.root);
  await run(
    f.db,
    "UPDATE deliveries SET next_at=0 WHERE subscription_id=?",
    s.sub,
  );
  expect(await s.deliver()).toMatchObject({ status: "delivered" });
  expect(posted.get(s.msg)).toEqual({
    message_id: s.msg,
    channel_id: channel,
    thread_id: s.msg,
    sender_id: sender,
    participant_id: s.child,
    conversation_id: s.conversation,
    type: "request",
  });
}, 30000);

it.each(["oauth", "bearer"] as const)(
  "preserves standalone %s subscriptions without a conversation ID",
  async (kind) => {
    const s = await seed(kind);
    await recover(f.env);
    expect(await s.deliver()).toMatchObject({ status: "delivered" });
    expect(posted.get(s.msg)).not.toHaveProperty("conversation_id");
  },
  30000,
);

it("keeps independent REST webhook delivery separate when enabling conversation registration", async () => {
  const s = await seed("bearer");
  await run(
    f.db,
    "UPDATE participants SET activation='webhook' WHERE id=?",
    s.child,
  );
  await run(f.db, "UPDATE subscriptions SET mode='webhook' WHERE id=?", s.sub);
  await run(
    f.db,
    "INSERT INTO conversation_accounts(participant_id) VALUES(?)",
    s.child,
  );
  await recover(f.env);
  expect(await s.deliver()).toMatchObject({ status: "delivered" });
  expect(posted.get(s.msg)).not.toHaveProperty("conversation_id");
}, 30000);

it("stops an earlier standalone subscription after conversion to an account", async () => {
  const s = await seed("oauth");
  await run(
    f.db,
    "INSERT INTO conversation_accounts(participant_id) VALUES(?)",
    s.child,
  );
  expect(await s.deliver()).toMatchObject({
    status: "cancelled",
    error: "access_revoked",
  });
  expect(posted.has(s.msg)).toBe(false);
}, 30000);

type Seed = Awaited<ReturnType<typeof seed>>;
const failures: [string, (s: Seed) => [string, ...unknown[]]][] = [
  [
    "ordinary webhook",
    (s) => ["UPDATE subscriptions SET mode='webhook' WHERE id=?", s.sub],
  ],
  [
    "expired root credential",
    (s) => [
      "UPDATE credentials SET expires_at=0 WHERE token_hash=?",
      s.rootKey,
    ],
  ],
  ["removed grant", (s) => ["DELETE FROM oauth_grants WHERE id=?", s.grant]],
  [
    "expired grant",
    (s) => ["UPDATE oauth_grants SET expires_at=0 WHERE id=?", s.grant],
  ],
  [
    "revoked account",
    (s) => ["UPDATE participants SET revoked=1 WHERE id=?", s.root],
  ],
  [
    "revoked conversation",
    (s) => ["UPDATE participants SET revoked=1 WHERE id=?", s.child],
  ],
  [
    "rotated root credential",
    (s) => ["UPDATE credentials SET revoked=1 WHERE token_hash=?", s.rootKey],
  ],
  [
    "expired conversation credential",
    (s) => [
      "UPDATE credentials SET expires_at=0 WHERE token_hash=?",
      s.childKey,
    ],
  ],
  [
    "rotated conversation binding",
    (s) => [
      "UPDATE conversation_bindings SET credential_hash=? WHERE participant_id=?",
      s.alternate,
      s.child,
    ],
  ],
  [
    "unbound conversation",
    (s) => [
      "DELETE FROM conversation_bindings WHERE participant_id=?",
      s.child,
    ],
  ],
  [
    "missing grant reference",
    (s) => ["UPDATE subscriptions SET grant_id=NULL WHERE id=?", s.sub],
  ],
  [
    "mismatched client",
    (s) => [
      "UPDATE oauth_grants SET client_id=? WHERE id=?",
      wrongClient,
      s.grant,
    ],
  ],
  [
    "wrong parent",
    (s) => [
      "UPDATE oauth_grants SET parent_hash=? WHERE id=?",
      s.alternate,
      s.grant,
    ],
  ],
  [
    "cross-workspace parent",
    (s) => ["UPDATE participants SET workspace_id=? WHERE id=?", other, s.root],
  ],
  [
    "lost parent read scope",
    (s) => [
      "UPDATE credentials SET scopes=? WHERE token_hash=?",
      '["write"]',
      s.rootKey,
    ],
  ],
  [
    "lost child write scope",
    (s) => [
      "UPDATE credentials SET scopes=? WHERE token_hash=?",
      '["read"]',
      s.childKey,
    ],
  ],
  [
    "read-only grant",
    (s) => ["UPDATE oauth_grants SET scopes='read' WHERE id=?", s.grant],
  ],
  [
    "lost claim scope",
    (s) => ["UPDATE oauth_grants SET scopes='read write' WHERE id=?", s.grant],
  ],
];
it.each(failures)(
  "denies a queued callback and cleans up its subscription after %s",
  async (reason, mutation) => {
    const s = await seed();
    if (reason === "lost claim scope")
      await run(
        f.db,
        "UPDATE subscriptions SET event_name='task.assigned' WHERE id=?",
        s.sub,
      );
    const [sql, ...args] = mutation(s);
    await run(f.db, sql, ...args);
    expect(await s.deliver()).toMatchObject({
      status: "cancelled",
      error: "access_revoked",
    });
    expect(posted.has(s.msg)).toBe(false);
    await recover(f.env);
    expect(
      await one(
        f.db,
        "SELECT disabled,callback IS NULL AS erased FROM subscriptions WHERE id=?",
        s.sub,
      ),
    ).toEqual({ disabled: 1, erased: 1 });
  },
  30000,
);
