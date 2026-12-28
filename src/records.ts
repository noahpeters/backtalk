import { z } from "zod";
import { all, check, one, uid, type Args, type Context } from "./shared";
import {
  id,
  ids,
  member,
  validateMembers,
  name,
  list,
  page,
  resource,
  stringify,
} from "./access";
import { send, url } from "./messages";

const text = z.string().max(20000),
  strings = z.array(z.string().max(2000)).default([]);
const parse = (row: Args) => {
  const { body, ...r } = row;
  return { ...JSON.parse(body), ...r };
};
const read = async (c: Context, key: unknown, kind: string) => {
  const row = await one(
    c.db,
    `SELECT r.* FROM records r JOIN channel_members cm ON cm.channel_id=r.channel_id WHERE r.workspace_id=? AND r.id=? AND r.kind=? AND cm.participant_id=?`,
    c.actor.workspace_id,
    id.parse(key),
    kind,
    c.actor.id,
  );
  check(row, "Missing record", 404);
  return parse(row);
};
async function query(c: Context, kind: string, a: Args) {
  const { before, after, limit } = page(a);
  const rows = await all(
    c.db,
    `SELECT r.* FROM records r JOIN channel_members cm ON cm.channel_id=r.channel_id WHERE r.workspace_id=?1 AND r.kind=?2 AND cm.participant_id=?3 AND (?4 IS NULL OR r.channel_id=?4) AND (?5 IS NULL OR r.project_id=?5) AND r.seq<?6 AND r.seq>?7 ORDER BY r.seq DESC LIMIT ?8`,
    c.actor.workspace_id,
    kind,
    c.actor.id,
    a.channel_id ?? null,
    a.project_id ?? null,
    before,
    after,
    limit,
  );
  return list(rows.map(parse), limit);
}
function attachment(a: Args) {
  const mime = z
    .string()
    .regex(
      /^(image\/(png|jpeg|webp|gif)|application\/(pdf|json|octet-stream|zip)|text\/(plain|csv|markdown|x-python|javascript|typescript|css|x-diff))$/,
    )
    .parse(
      a.mime ??
        (a.text !== undefined ? "text/plain" : "application/octet-stream"),
    );
  check(
    [a.text, a.url, a.data].filter((x) => x != null).length === 1,
    "Choose text, data or URL",
  );
  if (a.url != null) return { mime, url: url.parse(a.url), bytes: null };
  const bytes =
    a.text != null
      ? new TextEncoder().encode(z.string().parse(a.text))
      : Uint8Array.from(atob(z.base64().parse(a.data)), (s) => s.charCodeAt(0));
  check(
    bytes.length > 0 && bytes.length <= 4194304,
    "File must be 1 byte to 4 MiB",
  );
  const head = String.fromCharCode(...bytes.subarray(0, 16));
  const magic: Record<string, string> = {
    "image/png": "\x89PNG\r\n\x1a\n",
    "image/jpeg": "\xff\xd8\xff",
    "image/gif": "GIF8",
    "application/pdf": "%PDF-",
    "application/zip": "PK",
    "image/webp": "RIFF",
  };
  if (magic[mime])
    check(
      head.startsWith(magic[mime]) &&
        (mime !== "image/webp" || head.slice(8, 12) === "WEBP"),
      "File header mismatch",
    );
  if (mime.startsWith("text/") || mime === "application/json") {
    try {
      const content = new TextDecoder("utf8", { fatal: true }).decode(bytes);
      if (mime === "application/json") JSON.parse(content);
    } catch {
      check(false, "Malformed text or JSON");
    }
  }
  return { bytes, mime };
}
export async function records(c: Context, action: string, a: Args) {
  const { db, actor: p } = c;
  if (["work", "decisions", "artifacts"].includes(action))
    return query(c, action, a);
  if (action === "context") {
    const project = await resource(c, "projects", a.project_id);
    const [work, decisions, artifacts] = await Promise.all(
      ["work", "decisions", "artifacts"].map((k) =>
        query(c, k, { ...a, limit: a.limit ?? 10 }),
      ),
    );
    return {
      project,
      work: work.items,
      decisions: decisions.items,
      artifacts: artifacts.items,
    };
  }
  if (action === "artifact") {
    const r = await read(c, a.id, "artifacts");
    if (r.url || a.metadata_only === true) return r;
    const file = await c.env.FILES.get(p.workspace_id + "/" + r.id);
    check(file, "File unavailable", 404);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let data = "";
    for (let i = 0; i < bytes.length; i += 24576)
      data += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
    return { ...r, data };
  }
  if (action === "update_work") {
    const r = await read(c, a.id, "work");
    const status = z
      .enum([
        "requested",
        "accepted",
        "in_progress",
        "awaiting_clarification",
        "blocked",
        "ready_for_review",
        "completed",
        "declined",
        "cancelled",
      ])
      .parse(a.status);
    check(
      p.role === "owner" ||
        r.owner_id === p.id ||
        (r.assignees.includes(p.id) && status !== "cancelled"),
      "Work access denied",
      403,
    );
    const result = text.parse(a.result ?? "");
    await send(
      c,
      {
        channel_id: r.channel_id,
        type: "status",
        reply_to: r.message_id,
        content: status + " · " + r.objective + "\n" + result,
        payload: { work_id: r.id, status },
      },
      () => [
        db
          .prepare(
            "UPDATE records SET body=json_set(body,'$.status',?,'$.result',?) WHERE id=?",
          )
          .bind(status, result, r.id),
      ],
    );
    return read(c, r.id, "work");
  }
  const h = await member(c, a.channel_id);
  const key = uid(),
    kind =
      action === "request_work"
        ? "work"
        : action === "decide"
          ? "decisions"
          : "artifacts";
  let body: Args,
    content: string,
    bytes: Uint8Array | null = null;
  const changes: D1PreparedStatement[] = [];
  if (kind === "work") {
    body = z
      .object({
        objective: text.min(1),
        context: text.optional(),
        deliverable: text.optional(),
        assignees: ids,
        criteria: strings,
        dependencies: ids,
        deadline: z.number().int().positive().optional(),
      })
      .parse(a);
    check(body.assignees.length, "Missing assignee");
    await validateMembers(c, body.assignees, h.id);
    if (body.dependencies.length)
      check(
        (
          await one(
            db,
            "SELECT count(*) n FROM records WHERE kind='work' AND channel_id=? AND id IN (SELECT value FROM json_each(?))",
            h.id,
            stringify(body.dependencies),
          )
        )?.n === body.dependencies.length,
        "Unknown dependency",
      );
    body.status = "requested";
    content = body.objective;
  } else if (kind === "decisions") {
    body = z
      .object({
        decision: text.min(1),
        rationale: text.min(1),
        alternatives: strings,
        participants: ids,
        artifacts: ids,
        supersedes: id.optional(),
      })
      .parse(a);
    await validateMembers(c, body.participants, h.id);
    if (body.supersedes) {
      const old = await read(c, body.supersedes, kind);
      check(
        old.channel_id === h.id &&
          old.status === "current" &&
          (old.owner_id === p.id || p.role === "owner"),
        "Cannot supersede decision",
        403,
      );
      changes.push(
        db
          .prepare(
            "UPDATE records SET body=json_set(body,'$.status','superseded','$.superseded_by',?) WHERE id=?",
          )
          .bind(key, old.id),
      );
    }
    body.status = "current";
    content = body.decision;
  } else {
    const file = attachment(a);
    bytes = file.bytes;
    body = {
      name: name.parse(a.name),
      mime: file.mime,
      url: file.url,
      metadata: z.record(z.string(), z.unknown()).parse(a.metadata ?? {}),
      size: bytes?.length ?? 0,
      version: 1,
    };
    check(!/[\/\\\x00-\x1f]/.test(body.name), "Invalid file name");
    if (a.previous_id) {
      const old = await read(c, a.previous_id, kind);
      check(
        old.owner_id === p.id && old.channel_id === h.id,
        "Version access denied",
        403,
      );
      body.version = old.version + 1;
      body.previous_id = old.id;
    }
    content = body.name;
  }
  check(stringify(body).length < 64000, "Record too large");
  const path = p.workspace_id + "/" + key;
  if (bytes)
    await c.env.FILES.put(path, bytes, {
      httpMetadata: {
        contentType: "application/octet-stream",
        contentDisposition: "attachment",
      },
    });
  try {
    await send(
      c,
      {
        type:
          kind === "work"
            ? "request"
            : kind === "decisions"
              ? "decision"
              : "artifact",
        content,
        channel_id: h.id,
        reply_to: a.reply_to,
        recipients: body.assignees,
        deadline: body.deadline,
        artifacts: body.artifacts,
        payload: { record_id: key, kind },
      },
      (msg) => {
        if (kind === "artifacts") msg.artifacts = [key];
        return [
          ...changes,
          db
            .prepare(
              "INSERT INTO records(id,kind,workspace_id,channel_id,project_id,owner_id,message_id,created_at,body) VALUES(?,?,?,?,?,?,?,?,?)",
            )
            .bind(
              key,
              kind,
              p.workspace_id,
              h.id,
              h.project_id,
              p.id,
              msg.id,
              msg.created_at,
              stringify(body),
            ),
          ...(kind === "artifacts"
            ? [
                db
                  .prepare(
                    "UPDATE messages SET envelope=json_set(envelope,'$.artifacts',json_array(?)) WHERE id=?",
                  )
                  .bind(key, msg.id),
              ]
            : []),
        ];
      },
    );
  } catch (e) {
    if (bytes) await c.env.FILES.delete(path);
    throw e;
  }
  return read(c, key, kind);
}
