import { z } from "zod";
import {
  all,
  one,
  check,
  hash,
  uid,
  run,
  type Actor,
  type Env,
  type Args,
  type Context,
} from "./shared";
export const id = z.string().uuid();
export const name = z.string().trim().min(1).max(120);
export const ids = z
  .array(id)
  .default([])
  .transform((v) => [...new Set(v)]);
export const stringify = JSON.stringify;
export const scopes = (role: string) =>
  role === "owner"
    ? ["read", "write", "claim", "admin"]
    : role === "observer"
      ? ["read"]
      : role === "communicator"
        ? ["read", "write"]
        : ["read", "write", "claim"];
const types = z.enum([
  "human",
  "chatgpt_conversation",
  "chatgpt_dot",
  "muse_agent",
  "codex_agent",
  "metis_agent",
  "external_agent",
  "service",
]);
export const profile = z
  .object({
    description: z.string().max(2000),
    capabilities: z.array(name),
    responsibilities: z.array(name),
    expertise: z.array(name),
    delivery: z.array(name),
    avatar: z
      .string()
      .regex(/^https:\/\//)
      .max(1024)
      .nullable(),
    external_id: z.string().max(300).nullable(),
  })
  .partial();
const defaults = {
  description: "",
  capabilities: [],
  responsibilities: [],
  expertise: [],
  delivery: ["inbox"],
  avatar: null,
  external_id: null,
};
export const page = (a: Args) => ({
  before: z.coerce
    .number()
    .int()
    .positive()
    .default(Number.MAX_SAFE_INTEGER)
    .parse(a.before),
  after: z.coerce.number().int().nonnegative().default(0).parse(a.after),
  limit: z.coerce.number().int().min(1).max(100).default(50).parse(a.limit),
});
export const list = (items: Args[], limit: number) => ({
  items,
  next: items.length === limit ? items.at(-1)?.seq : undefined,
});
export async function actorByHash(env: Env, tokenHash: string) {
  const row = await one(
    env.DB,
    "SELECT p.*,EXISTS(SELECT 1 FROM conversation_accounts a WHERE a.participant_id=p.id) conversation_account,c.expires_at credential_expires_at,w.name workspace_name,w.paused workspace_paused,c.scopes,c.token_hash FROM credentials c JOIN participants p ON p.id=c.participant_id JOIN workspaces w ON w.id=p.workspace_id WHERE token_hash=? AND expires_at>? AND c.revoked=0 AND p.revoked=0",
    tokenHash,
    Date.now(),
  );
  check(row, "Invalid or expired credential", 401);
  return { ...row, scopes: JSON.parse(row.scopes) } as Actor;
}
export async function authenticate(env: Env, token: string) {
  return actorByHash(env, await hash(token));
}
async function credential(db: D1Database, pid: string, role: string) {
  const token = "bt_" + uid() + uid();
  return {
    token,
    statement: db
      .prepare(
        "INSERT INTO credentials(token_hash,participant_id,scopes,expires_at) VALUES(?,?,?,?)",
      )
      .bind(
        await hash(token),
        pid,
        stringify(scopes(role)),
        Date.now() + 90 * 86400000,
      ),
  };
}
function present(row: Args, self = false) {
  const {
    profile,
    token_hash: _hash,
    grant_id: _grant,
    family: _family,
    revoked: _revoked,
    ...p
  } = row;
  const details = { ...defaults, ...JSON.parse(profile) };
  if (!self) delete details.external_id;
  return {
    ...details,
    ...p,
    paused: !!p.paused,
    conversation_account: !!p.conversation_account,
    conversation_child: !!p.conversation_child,
    workspace_paused: !!p.workspace_paused,
    connected: Date.now() - p.last_active < 90000,
    projects: JSON.parse(p.projects ?? "[]"),
    teams: JSON.parse(p.teams ?? "[]"),
    scopes: p.scopes ?? scopes(p.role),
  } as Actor;
}
async function create(env: Env, a: Args, bootstrap: boolean) {
  const db = env.DB,
    now = Date.now(),
    pid = uid(),
    invite = bootstrap ? null : await hash(z.string().min(30).parse(a.invite));
  const inv = invite
    ? await one(
        db,
        "SELECT * FROM invitations WHERE token_hash=? AND used_by IS NULL AND expires_at>?",
        invite,
        now,
      )
    : null;
  check(bootstrap || inv, "Expired or consumed invitation", 403);
  const w = inv?.workspace_id ?? uid(),
    role = inv?.role ?? "owner",
    cid = uid();
  const { token, statement } = await credential(db, pid, role);
  const batch = [];
  if (bootstrap)
    batch.push(
      db
        .prepare("INSERT INTO workspaces(id,name) VALUES(?,?)")
        .bind(w, name.parse(a.workspace)),
    );
  batch.push(
    db
      .prepare(
        "INSERT INTO participants(id,workspace_id,name,type,platform,role,last_active,profile) VALUES(?,?,?,?,?,?,?,?)",
      )
      .bind(
        pid,
        w,
        name.parse(a.name),
        bootstrap ? "human" : types.parse(a.type ?? "external_agent"),
        name.parse(a.platform ?? (bootstrap ? "Browser" : "External")),
        role,
        now,
        stringify(profile.parse(a)),
      ),
    statement,
  );
  if (bootstrap)
    batch.push(
      db
        .prepare(
          "INSERT INTO channels(id,workspace_id,name,kind,owner_id) VALUES(?,?,'general','channel',?)",
        )
        .bind(cid, w, pid),
    );
  else
    batch.push(
      db
        .prepare(
          "UPDATE invitations SET used_by=CASE WHEN used_by IS NULL THEN ? ELSE 'invalid' END WHERE token_hash=?",
        )
        .bind(pid, invite),
    );
  batch.push(
    db
      .prepare(
        "INSERT INTO channel_members SELECT id,? FROM channels WHERE workspace_id=? AND ((name='general' AND private=0) OR id=?) AND archived=0",
      )
      .bind(pid, w, inv?.channel_id ?? null),
  );
  if (inv?.conversation_account)
    batch.push(
      db
        .prepare(
          "INSERT INTO conversation_accounts(participant_id,channel_id,project_id) VALUES(?,?,?)",
        )
        .bind(pid, inv.channel_id, inv.project_id),
    );
  if (inv?.project_id)
    batch.push(
      db
        .prepare("INSERT INTO associations VALUES(?,?,'projects')")
        .bind(pid, inv.project_id),
    );
  batch.push(
    db
      .prepare(
        "INSERT INTO audit(workspace_id,participant_id,action,created_at) VALUES(?,?,'enroll',?)",
      )
      .bind(w, pid, now),
  );
  try {
    await db.batch(batch);
  } catch (error) {
    if (invite && String(error).includes("FOREIGN KEY constraint failed"))
      check(false, "Invitation unavailable", 403);
    throw error;
  }
  return { token, participant: present(await authenticate(env, token), true) };
}
export async function bootstrap(env: Env, a: Args) {
  check(
    env.BOOTSTRAP_SECRET &&
      typeof a.secret === "string" &&
      (await hash(env.BOOTSTRAP_SECRET)) === (await hash(a.secret)),
    "Invalid bootstrap secret",
    403,
  );
  return create(env, a, true);
}
export const enroll = (env: Env, a: Args) => create(env, a, false);
export async function resource(
  c: Context,
  table: "projects" | "teams" | "participants" | "channels",
  key: unknown,
) {
  const r = await one(
    c.db,
    "SELECT * FROM " + table + " WHERE id=? AND workspace_id=?",
    id.parse(key),
    c.actor.workspace_id,
  );
  check(r && !r.revoked, "Resource unavailable", 404);
  return r;
}
export async function member(c: Context, key: unknown) {
  const r = await one(
    c.db,
    "SELECT ch.* FROM channels ch JOIN channel_members cm ON cm.channel_id=ch.id WHERE ch.id=? AND ch.workspace_id=? AND cm.participant_id=?",
    id.parse(key),
    c.actor.workspace_id,
    c.actor.id,
  );
  check(r, "Channel unavailable", 404);
  return r;
}
export async function validateMembers(
  c: Context,
  people: string[],
  channel?: string,
) {
  if (!people.length) return;
  const result = await one(
    c.db,
    "SELECT count(*) n FROM participants WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id=? AND revoked=0" +
      (channel
        ? " AND id IN (SELECT participant_id FROM channel_members WHERE channel_id=?)"
        : ""),
    stringify(people),
    c.actor.workspace_id,
    ...(channel ? [channel] : []),
  );
  check(
    result?.n === new Set(people).size,
    "Unknown participant or non-member",
    404,
  );
}
export async function channels(c: Context, a: Args) {
  const { db, actor: p } = c,
    { before, after, limit } = page(a);
  const rows = await all(
    db,
    `SELECT h.rowid seq,h.*,
 EXISTS(SELECT 1 FROM channel_members WHERE channel_id=h.id AND participant_id=?1) joined,
 (SELECT json_group_array(participant_id) FROM channel_members WHERE channel_id=h.id) members,
 (SELECT count(*) FROM inbox i JOIN messages m ON m.id=i.message_id WHERE m.channel_id=h.id AND i.participant_id=?1 AND i.read_at IS NULL) unread
 FROM channels h WHERE workspace_id=?2 AND (private=0 OR joined) AND (?3 IS NULL OR project_id=?3) AND (?4 IS NULL OR h.id=?4) AND h.rowid<?5 AND h.rowid>?6 ORDER BY h.rowid DESC LIMIT ?7`,
    p.id,
    p.workspace_id,
    a.project_id ?? null,
    a.id ?? null,
    before,
    after,
    limit,
  );
  return list(
    rows.map(({ pair: _pair, ...h }) => ({
      ...h,
      members: JSON.parse(h.members),
      joined: !!h.joined,
      private: !!h.private,
      paused: !!h.paused,
      archived: !!h.archived,
      stopped: !!h.stopped,
    })),
    limit,
  );
}
export async function createChannel(c: Context, a: Args, dm = false) {
  const { db, actor: p } = c,
    people = [...new Set([p.id, ...ids.parse(dm ? a.recipients : a.members)])];
  check(!dm || people.length > 1, "Add a recipient");
  await validateMembers(c, people);
  if (!dm && a.project_id) await resource(c, "projects", a.project_id);
  if (!dm && a.team_id) await resource(c, "teams", a.team_id);
  const pair = dm ? people.sort().join(",") : null,
    cid = uid();
  const result = await db.batch([
    db
      .prepare(
        "INSERT INTO channels(id,workspace_id,name,kind,project_id,team_id,private,owner_id,pair) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(pair) DO NOTHING",
      )
      .bind(
        cid,
        p.workspace_id,
        dm ? "Direct message" : name.parse(a.name),
        dm ? (people.length > 2 ? "group" : "direct") : "channel",
        dm ? null : (a.project_id ?? null),
        dm ? null : (a.team_id ?? null),
        Number(dm || z.boolean().default(false).parse(a.private)),
        p.id,
        pair,
      ),
    db
      .prepare(
        "INSERT INTO channel_members SELECT ?,value FROM json_each(?) WHERE EXISTS (SELECT 1 FROM channels WHERE id=?)",
      )
      .bind(cid, stringify(people), cid),
  ]);
  const key = result[0].meta.changes
    ? cid
    : (await one(db, "SELECT id FROM channels WHERE pair=?", pair))?.id;
  return (await channels(c, { id: key })).items[0];
}
export async function access(
  c: Context,
  action: string,
  a: Args,
): Promise<any> {
  const { db, actor: p } = c,
    w = p.workspace_id,
    { limit, before, after } = page(a);
  switch (action) {
    case "workspaces":
      return {
        items: [
          { id: w, name: p.workspace_name, paused: !!p.workspace_paused },
        ],
      };
    case "me":
    case "participants": {
      const self = action === "me";
      const rows = await all(
        db,
        `SELECT p.rowid seq,p.*,
 EXISTS(SELECT 1 FROM conversation_accounts ca WHERE ca.participant_id=p.id) conversation_account,
 EXISTS(SELECT 1 FROM conversation_bindings cb WHERE cb.participant_id=p.id) conversation_child,
 (SELECT json_group_array(id) FROM associations WHERE participant_id=p.id AND kind='projects') projects,
 (SELECT json_group_array(id) FROM associations WHERE participant_id=p.id AND kind='teams') teams
 FROM participants p WHERE p.workspace_id=? AND p.revoked=0 AND (? IS NULL OR p.id=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM associations WHERE participant_id=p.id AND id=?))
 AND instr(lower(p.name||' '||p.role||' '||p.platform||' '||p.type||' '||json_remove(p.profile,'$.external_id')),lower(?))>0 AND p.rowid<? AND p.rowid>? ORDER BY p.rowid DESC LIMIT ?`,
        w,
        self ? p.id : null,
        p.id,
        a.project_id ?? null,
        a.project_id ?? null,
        self ? "" : (a.q ?? ""),
        before,
        after,
        limit,
      );
      if (self)
        return present(
          {
            ...rows[0],
            workspace_name: p.workspace_name,
            credential_expires_at: p.credential_expires_at,
            workspace_paused: p.workspace_paused,
            scopes: p.scopes,
          },
          true,
        );
      return list(
        rows.map((r) => present(r)),
        limit,
      );
    }
    case "update_profile": {
      const updated = z
        .object({
          name,
          activation: z.enum(["manual", "mcp_events", "webhook"]),
          availability: z.enum(["available", "unavailable", "away"]),
        })
        .partial()
        .parse(a);
      await run(
        db,
        "UPDATE participants SET name=coalesce(?,name),activation=coalesce(?,activation),availability=coalesce(?,availability),profile=json_patch(profile,?) WHERE id=?",
        updated.name ?? null,
        updated.activation ?? null,
        updated.availability ?? null,
        stringify(profile.parse(a)),
        p.id,
      );
      return access(c, "me", {});
    }
    case "rotate": {
      const target = await resource(c, "participants", a.participant_id),
        { token, statement } = await credential(db, target.id, target.role);
      check(
        await one(
          db,
          "SELECT 1 FROM credentials WHERE participant_id=?",
          target.id,
        ),
        "Cannot issue service credentials",
        403,
      );
      check(
        !(await one(
          db,
          "SELECT 1 FROM conversation_bindings WHERE participant_id=?",
          target.id,
        )),
        "Manage this conversation through its account",
        403,
      );
      await db.batch([
        db
          .prepare("UPDATE credentials SET revoked=1 WHERE participant_id=?")
          .bind(target.id),
        statement,
      ]);
      return { token };
    }
    case "invite": {
      const invite = uid() + uid(),
        expires_at = Date.now() + 86400000;
      if (a.channel_id)
        check(
          (await member(c, a.channel_id)).kind === "channel",
          "Cannot invite to DM",
        );
      if (a.project_id) await resource(c, "projects", a.project_id);
      const shared = z.boolean().default(false).parse(a.conversation_account);
      check(
        !shared || a.role !== "observer",
        "Conversation accounts need write permission",
      );
      await run(
        db,
        "INSERT INTO invitations(token_hash,workspace_id,role,channel_id,project_id,expires_at,conversation_account) VALUES(?,?,?,?,?,?,?)",
        await hash(invite),
        w,
        z
          .enum(["member", "communicator", "observer"])
          .default("member")
          .parse(a.role),
        a.channel_id ?? null,
        a.project_id ?? null,
        expires_at,
        Number(shared),
      );
      return { invite, expires_at };
    }
    case "teams":
    case "projects":
      return list(
        await all(
          db,
          "SELECT rowid seq,id,name,description " +
            (action === "projects"
              ? ",coalesce((SELECT paused FROM task_projects WHERE project_id=projects.id),0) paused"
              : "") +
            " FROM " +
            action +
            " WHERE workspace_id=? AND rowid<? AND rowid>? ORDER BY rowid DESC LIMIT ?",
          w,
          before,
          after,
          limit,
        ),
        limit,
      );
    case "create_team":
    case "create_project": {
      const table = action === "create_team" ? "teams" : "projects",
        key = uid(),
        people = [...new Set([p.id, ...ids.parse(a.members)])];
      await validateMembers(c, people);
      await db.batch([
        db
          .prepare(
            "INSERT INTO " +
              table +
              "(id,workspace_id,name,description) VALUES(?,?,?,?)",
          )
          .bind(
            key,
            w,
            name.parse(a.name),
            z
              .string()
              .max(2000)
              .parse(a.description ?? ""),
          ),
        db
          .prepare(
            "INSERT INTO associations SELECT value,?,? FROM json_each(?)",
          )
          .bind(key, table, stringify(people)),
      ]);
      return { id: key };
    }
    case "join_team":
    case "join_project": {
      const table = action === "join_team" ? "teams" : "projects";
      await resource(c, table, a.id);
      await run(
        db,
        "INSERT OR IGNORE INTO associations VALUES(?,?,?)",
        p.id,
        a.id,
        table,
      );
      break;
    }
    case "channels":
      return channels(c, a);
    case "create_channel":
      return createChannel(c, a);
    case "join_channel":
    case "add_member": {
      const h = await resource(c, "channels", a.channel_id);
      check(
        h.kind === "channel" && !h.archived && !h.stopped,
        "Closed channel",
        403,
      );
      if (action === "add_member") {
        check(
          h.owner_id === p.id || p.role === "owner",
          "Channel manager required",
          403,
        );
        await member(c, h.id);
        await resource(c, "participants", a.participant_id);
      } else check(!h.private, "Private channel", 403);
      await run(
        db,
        "INSERT OR IGNORE INTO channel_members VALUES(?,?)",
        h.id,
        action === "join_channel" ? p.id : a.participant_id,
      );
      break;
    }
    case "control": {
      const op = z
          .enum([
            "pause",
            "resume",
            "stop",
            "archive",
            "revoke",
            "enable_conversations",
          ])
          .parse(a.action),
        pause = Number(op !== "resume");
      check(
        [a.channel_id, a.thread_id, a.participant_id].filter(Boolean).length <=
          1,
        "Choose one target",
      );
      check(
        op !== "enable_conversations" || a.participant_id,
        "Choose an account",
      );
      if (a.participant_id) {
        const target = await resource(c, "participants", a.participant_id);
        check(
          await one(
            db,
            "SELECT 1 FROM credentials WHERE participant_id=?",
            target.id,
          ),
          "Use task controls for the queue service",
          403,
        );
        if (op === "enable_conversations") {
          check(
            ["member", "communicator"].includes(target.role) &&
              !(await one(
                db,
                "SELECT 1 FROM conversation_bindings WHERE participant_id=?",
                target.id,
              )),
            "Only standalone members and communicators may host conversations",
            403,
          );
          // Conversion never transfers prior DM or private room memberships.
          await db.batch([
            db
              .prepare(
                "INSERT OR IGNORE INTO conversation_accounts(participant_id) VALUES(?)",
              )
              .bind(target.id),
            db
              .prepare(
                "UPDATE subscriptions SET disabled=1,stopped=1,callback=NULL,verified_key=NULL WHERE participant_id=? AND mode='mcp_events'",
              )
              .bind(target.id),
            db
              .prepare(
                "UPDATE deliveries SET status='cancelled',next_at=NULL,lease=NULL,error='account_converted' WHERE status='pending' AND subscription_id IN (SELECT id FROM subscriptions WHERE participant_id=? AND mode='mcp_events')",
              )
              .bind(target.id),
            db
              .prepare(
                "UPDATE participants SET activation='manual' WHERE id=? AND activation='mcp_events'",
              )
              .bind(target.id),
          ]);
          break;
        }
        check(
          target.id !== p.id && ["pause", "resume", "revoke"].includes(op),
          "Invalid participant operation",
        );
        await run(
          db,
          "UPDATE participants SET paused=?,revoked=max(revoked,?) WHERE id=?",
          pause,
          Number(op === "revoke"),
          target.id,
        );
      } else if (a.channel_id) {
        await resource(c, "channels", a.channel_id);
        check(op !== "revoke", "Invalid operation");
        await run(
          db,
          "UPDATE channels SET paused=?,archived=max(archived,?),stopped=max(stopped,?) WHERE id=? AND stopped=0 AND archived=0",
          pause,
          Number(op === "archive"),
          Number(op === "stop"),
          a.channel_id,
        );
      } else if (a.thread_id) {
        check(
          ["pause", "resume", "stop"].includes(op) &&
            (await one(
              db,
              "SELECT 1 FROM messages WHERE workspace_id=? AND id=? AND thread_id=id",
              w,
              a.thread_id,
            )),
          "Invalid thread",
        );
        await run(
          db,
          "INSERT INTO thread_controls VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET paused=excluded.paused,stopped=excluded.stopped WHERE stopped=0",
          a.thread_id,
          pause,
          Number(op === "stop"),
        );
      } else {
        check(["pause", "resume"].includes(op), "Invalid workspace operation");
        await run(db, "UPDATE workspaces SET paused=? WHERE id=?", pause, w);
      }
      break;
    }
    case "policy": {
      const positive = z.number().int().positive(),
        policy = z
          .object({
            messages: positive,
            activations: positive,
            registrations: positive,
            per_participant: positive,
            per_thread: positive,
            continuations: positive,
            stall_limit: positive,
            backlog_limit: positive,
            followup_limit: positive,
            cooldown_ms: z.number().int().nonnegative(),
          })
          .partial()
          .parse(a);
      if (a.team_id) await resource(c, "teams", a.team_id);
      const table = a.team_id ? "teams" : "workspaces";
      return JSON.parse(
        (await one(
          db,
          "UPDATE " +
            table +
            " SET policy=json_patch(policy,?) WHERE id=? RETURNING policy",
          stringify(policy),
          a.team_id ?? w,
        ))!.policy,
      );
    }
    case "audit":
      return list(
        await all(
          db,
          "SELECT * FROM audit WHERE workspace_id=? AND seq<? AND seq>? ORDER BY seq DESC LIMIT ?",
          w,
          before,
          after,
          limit,
        ),
        limit,
      );
    default:
      check(false, "Unknown action", 404);
  }
  return { ok: true };
}
