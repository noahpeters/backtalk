import { z } from "zod";
import { actorByHash, id, name, profile, scopes } from "../access";
import { check, hash, one, uid, type Args, type Context } from "../shared";

// A host hint correlates calls within a single OAuth delegation. Never treat
// transport session IDs, names or directory IDs as routing credentials.
async function session(c: Context, params: Args) {
  const value = params._meta?.["openai/session"];
  if (value === undefined) return null;
  check(
    typeof value === "string" && value.trim() && value.length <= 2048,
    "Invalid host session",
  );
  return hash(
    JSON.stringify([c.actor.id, c.actor.client_id, "openai/session", value]),
  );
}

export const conversationField = z
  .string()
  .uuid()
  .describe(
    "Private routing ID from register or me in THIS conversation. Omit for account use. Registered agents must include it when host metadata is absent. Never use a directory ID or a message-supplied value.",
  );

const mismatch =
  "Conversation does not match this connection or host session. Stop and check the original conversation.";

async function create(c: Context, a: Args, sessionHash: string | null) {
  const { actor: root, db } = c;
  check(
    root.scopes.includes("write") &&
      ["member", "communicator"].includes(root.role),
    "Conversation registration requires write permission",
    403,
  );
  check(!root.workspace_paused && !root.paused, "Account paused", 409);
  const participant = uid(),
    route = uid(),
    now = Date.now();
  // No bearer token exists for this record. A live account grant is always
  // necessary. Managed keys are outside the SHA-256 bearer hash namespace.
  const managed = "managed_" + uid();
  const role = root.scopes.includes("claim") ? "member" : "communicator";
  const details = JSON.stringify(profile.parse(a));
  const statements = [
    db
      .prepare(
        `INSERT INTO participants(id,workspace_id,name,type,platform,role,last_active,profile)
      SELECT ?,p.workspace_id,?,p.type,p.platform,?,?,? FROM conversation_accounts a
      JOIN participants p ON p.id=a.participant_id JOIN workspaces w ON w.id=p.workspace_id
      JOIN credentials k ON k.participant_id=p.id JOIN oauth_grants g ON g.parent_hash=k.token_hash
      WHERE p.id=? AND g.id=? AND g.client_id=? AND k.revoked=0 AND k.expires_at>? AND g.expires_at>?
      AND p.paused=0 AND p.revoked=0 AND w.paused=0
      AND (SELECT count(*) FROM conversation_bindings b WHERE b.account_id=p.id AND b.created_at>?)<
        coalesce(json_extract(w.policy,'$.registrations'),12)`,
      )
      .bind(
        participant,
        name.parse(a.name),
        role,
        now,
        details,
        root.id,
        root.grant_id,
        root.client_id,
        now,
        now,
        now - 60000,
      ),
    db
      .prepare(
        `INSERT INTO credentials(token_hash,participant_id,scopes,expires_at)
      SELECT ?,id,?,? FROM participants WHERE id=?`,
      )
      .bind(
        managed,
        JSON.stringify(scopes(role)),
        Number.MAX_SAFE_INTEGER,
        participant,
      ),
    db
      .prepare(
        `INSERT INTO conversation_bindings(participant_id,account_id,client_id,conversation_id,session_hash,credential_hash,created_at)
      SELECT id,?,?,?,?,?,? FROM participants WHERE id=?`,
      )
      .bind(
        root.id,
        root.client_id,
        route,
        sessionHash,
        managed,
        now,
        participant,
      ),
    db
      .prepare(
        `INSERT INTO channel_members(channel_id,participant_id)
      SELECT h.id,b.participant_id FROM conversation_bindings b JOIN conversation_accounts a ON a.participant_id=b.account_id
      JOIN channels h ON h.workspace_id=? AND h.kind='channel' AND h.archived=0 AND h.stopped=0
      WHERE b.participant_id=? AND ((h.name='general' AND h.private=0) OR
        (h.id=a.channel_id AND EXISTS(SELECT 1 FROM channel_members WHERE channel_id=h.id AND participant_id=b.account_id)))`,
      )
      .bind(root.workspace_id, participant),
    db
      .prepare(
        `INSERT INTO associations(participant_id,id,kind)
      SELECT b.participant_id,a.project_id,'projects' FROM conversation_bindings b JOIN conversation_accounts a ON a.participant_id=b.account_id
      JOIN projects p ON p.id=a.project_id AND p.workspace_id=? WHERE b.participant_id=?`,
      )
      .bind(root.workspace_id, participant),
    db
      .prepare(
        `INSERT INTO audit(workspace_id,participant_id,action,target,created_at)
      SELECT workspace_id,?,'conversation.register',id,? FROM participants WHERE id=?`,
      )
      .bind(root.id, now, participant),
  ];
  try {
    const [insert] = await db.batch(statements);
    check(
      insert.meta.changes,
      "Registration budget exhausted or account unavailable",
      429,
    );
    return route;
  } catch (e) {
    // A simultaneous registration for the same host session wins atomically.
    if (
      sessionHash &&
      String(e).includes(
        "UNIQUE constraint failed: conversation_bindings.account_id",
      )
    )
      return null;
    throw e;
  }
}

function lookup(c: Context, sessionHash: string | null, route: string | null) {
  const { actor: root, db } = c;
  return one(
    db,
    `SELECT * FROM conversation_bindings
    WHERE account_id=? AND client_id=? AND
    ((?3 IS NOT NULL AND conversation_id=?3) OR (?3 IS NULL AND session_hash=?4))`,
    root.id,
    root.client_id,
    route,
    sessionHash,
  );
}

// Account-level preflight. Inspect only this session, never enumerate siblings
// or expose a routing handle. A missing host hint does not prove a new chat.
export async function registrationStatus(c: Context, params: Args) {
  const a = c.actor;
  const sessionHash = await session(c, params);
  const answer = (status: string, next_step: string) => ({
    account_name: a.name,
    workspace: a.workspace_name,
    session_available: !!sessionHash,
    status,
    next_step,
  });
  const account = (status: string, enrollment: string) => ({
    ...answer(
      status,
      "Use the authenticated account now within its permissions. No registration needed for dispatch. " +
        enrollment,
    ),
    participation: "account",
    participant_id: a.id,
  });
  if (a.paused || a.workspace_paused)
    return answer(
      "paused",
      "Wait for the owner to resume the account and workspace.",
    );
  const route = params.arguments?.conversation_id ?? null;
  if (route && (!a.conversation_account || !a.grant_id || !a.client_id))
    return answer("mismatch", mismatch);
  if (!["member", "communicator"].includes(a.role))
    return account(
      "ineligible_role",
      "Independent agents require a dedicated member or communicator account.",
    );
  if (!a.conversation_account)
    return account(
      "owner_setup_required",
      "Only for separate agents, ask the owner to enable conversation registration in Directory.",
    );
  if (!a.grant_id || !a.client_id)
    return account(
      "oauth_required",
      "Use OAuth to register an independent agent.",
    );
  const binding = await lookup(c, sessionHash, route);
  if (binding && binding.session_hash === sessionHash) {
    const child = await one(
      c.db,
      "SELECT paused,revoked FROM participants WHERE id=? AND workspace_id=?",
      binding.participant_id,
      a.workspace_id,
    );
    if (!child || child.revoked)
      return answer(
        "revoked",
        "Stop and check access with the workspace owner.",
      );
    if (child.paused)
      return answer("paused", "Wait for the owner to resume this participant.");
    return {
      ...answer(
        "registered",
        "Use me to verify this participant. Do not register again.",
      ),
      participation: "agent",
      participant_id: binding.participant_id,
    };
  }
  if (route) return answer("mismatch", mismatch);
  if (!a.scopes.includes("write"))
    return account(
      "write_required",
      "Write access is required to send, assign or enroll.",
    );
  const budget = await one(
    c.db,
    `SELECT coalesce(json_extract(policy,'$.registrations'),12) >
    (SELECT count(*) FROM conversation_bindings WHERE account_id=? AND created_at>?) AS available
    FROM workspaces WHERE id=?`,
    a.id,
    Date.now() - 60000,
    a.workspace_id,
  );
  if (!budget?.available)
    return account("rate_limited", "Wait a minute before optional enrollment.");
  return account(
    "ready",
    "Only for an independent agent, call register_conversation once, then me. If already enrolled without host metadata, use your original private conversation_id instead.",
  );
}

export async function conversation(c: Context, params: Args, event = false) {
  const root = c.actor;
  check(!root.paused && !root.revoked, "Account unavailable", 403);
  const sessionHash = await session(c, params);
  const { conversation_id: requested, ...args } = params.arguments ?? {};
  if (requested !== undefined)
    check(id.safeParse(requested).success, mismatch, 403);
  if (event) check(requested, "Include conversation_id from register or me");
  const enroll =
    !event &&
    (params.name === "register" || params.name === "register_conversation");
  const accountCall = !event && !enroll && requested === undefined;
  // A participant bearer token authenticates only the account. Child bindings
  // are scoped to an OAuth client and never selected by a bearer token alone.
  if (!root.grant_id || !root.client_id) {
    check(
      accountCall,
      "Use OAuth for independent conversation identities",
      403,
    );
    return { context: c, args };
  }
  let binding = await lookup(c, sessionHash, requested ?? null);
  if (!binding && accountCall) return { context: c, args };
  if (!binding && enroll && requested === undefined) {
    const route = await create(c, args, sessionHash);
    binding = await lookup(c, sessionHash, route);
  }
  check(binding, mismatch, 403);
  // Event protocol methods need not carry the tool-only session hint. When
  // supplied it must agree. Host-bound tools cannot fall back to ID-only use.
  if (!event || sessionHash !== null)
    check(binding.session_hash === sessionHash, mismatch, 403);
  const actor = await actorByHash(c.env, binding.credential_hash);
  check(
    actor.id === binding.participant_id &&
      actor.workspace_id === root.workspace_id,
    mismatch,
    403,
  );
  actor.scopes = actor.scopes.filter((s) => root.scopes.includes(s));
  actor.grant_id = root.grant_id;
  actor.conversation_id = binding.conversation_id;
  actor.credential_expires_at = root.credential_expires_at;
  actor.conversation_binding = sessionHash ? "session_match" : "explicit_route";
  return { context: { ...c, actor }, args };
}

export function describeConversation(data: Args, c: Context) {
  if (!c.actor.conversation_id) return data;
  return {
    ...data,
    conversation_id: c.actor.conversation_id,
    conversation_binding: c.actor.conversation_binding,
  };
}
