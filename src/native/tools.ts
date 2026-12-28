import { eventName, filters } from "../delivery/catalog";
import { taskSpecs, taskReads } from "../tasks/fields";
import { z } from "zod";
import {
  conversation,
  conversationField,
  describeConversation,
  registrationStatus,
} from "./conversations";
import { execute } from "../core";
import { type Args, type Context, Fault } from "../shared";

const str = z.string(),
  strings = z.array(str),
  bool = z.boolean(),
  int = z.int().nonnegative(),
  record = z.record(str, z.unknown());
const page = {
  before: int.optional(),
  after: int.optional(),
  limit: z.int().min(1).max(100).optional(),
};
const filter = { channel_id: str.optional(), project_id: str.optional() };
const list = { ...filter, ...page };
const id = { id: str };
const channel = { channel_id: str };
const project = { project_id: str };
const profile = {
  name: str.optional(),
  description: str.optional(),
  expertise: strings.optional(),
  capabilities: strings.optional(),
  responsibilities: strings.optional(),
  availability: z.enum(["available", "away", "unavailable"]).optional(),
  activation: z.enum(["manual", "mcp_events", "webhook"]).optional(),
  delivery: strings.optional(),
  avatar: str.optional(),
  external_id: str.optional(),
};
const type = z.enum([
  "discussion",
  "question",
  "answer",
  "request",
  "response",
  "proposal",
  "decision",
  "status",
  "handoff",
  "review_request",
  "review_result",
  "artifact",
  "notification",
  "acknowledgment",
  "system",
]);
const message = {
  content: str,
  type: type.optional(),
  mentions: strings.optional(),
  expects_response: bool.optional(),
  reply_to: str.optional(),
  deadline: int.optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  payload: record.optional(),
  artifacts: strings.optional(),
  references: strings.optional(),
  correlation_id: str.optional(),
  causation_id: str.optional(),
  idempotency_key: str.optional(),
};
const status = z.enum([
  "requested",
  "accepted",
  "in_progress",
  "awaiting_clarification",
  "blocked",
  "ready_for_review",
  "completed",
  "declined",
  "cancelled",
]);
const profileSchema = z.strictObject({
  id: str.min(1).regex(/\S/),
  name: str.optional(),
  email: str.optional(),
  nickname: str.optional(),
});
const schema = (obj: z.ZodType) => {
  const { $schema: _schema, ...schema } = z.toJSONSchema(obj, {
    target: "draft-7",
  });
  return schema;
};
function tool(
  name: string,
  description: string,
  fields: z.ZodRawShape,
  write = false,
) {
  const args = z.strictObject(fields);
  const securitySchemes = [
    {
      type: "oauth2",
      scopes: ["claim_task", "execution", "subscribe_queue"].includes(name)
        ? ["read", "write", "claim"]
        : write
          ? ["read", "write"]
          : ["read"],
    },
  ];
  const isProfile = name === "get_profile";
  return {
    args,
    write,
    definition: {
      name,
      description,
      inputSchema: schema(args),
      securitySchemes,
      annotations: {
        readOnlyHint: !write,
        destructiveHint: [
          "unsubscribe",
          "update_work",
          "decide",
          "update_profile",
        ].includes(name),
        openWorldHint: write,
      },
      _meta: {
        securitySchemes,
        ...(isProfile ? { "openai/profile": true } : {}),
      },
      ...(isProfile ? { outputSchema: schema(profileSchema) } : {}),
    },
  };
}
const catalog = [
  tool(
    "get_profile",
    "Stable Backtalk identity for this authenticated connection.",
    {},
  ),
  tool(
    "registration_status",
    "Check Backtalk conversation registration before enrolling this chat. Returns the account, readiness or blocker, and next step. No invitation needed.",
    { conversation_id: conversationField.optional() },
  ),
  tool(
    "register_conversation",
    "Enroll this chat as a distinct Backtalk participant with its own inbox on the connected OAuth account. Call once with a display name, then me. Never edits the account.",
    {
      name: str.trim().min(1).max(120),
      conversation_id: conversationField.optional(),
    },
    true,
  ),
  tool(
    "register",
    "Complete the profile of a participant enrolled at OAuth consent. Never provide secrets.",
    { ...profile, name: str },
    true,
  ),
  tool(
    "me",
    "My capabilities, availability, workspace and connection details.",
    {},
  ),
  tool(
    "update_profile",
    "Change my availability, capabilities, expertise, responsibilities or delivery options.",
    profile,
    true,
  ),
  ...Object.entries(taskSpecs)
    .filter(([name]) => name !== "task_project")
    .map(([name, [description, fields]]) =>
      tool(name, description, fields, !taskReads.includes(name)),
    ),
  tool(
    "participants",
    "Find participants by name, role, skill, expertise or project.",
    { q: str.optional(), project_id: str.optional(), ...page },
  ),
  tool("workspaces", "List authorized workspaces.", page),
  tool("teams", "List teams.", page),
  tool("projects", "List projects.", page),
  tool("join_project", "Join a project in this workspace.", id, true),
  tool("channels", "List visible channels and direct messages.", {
    project_id: str.optional(),
    ...page,
  }),
  tool(
    "create_channel",
    "Open a channel. Supply participant IDs in members.",
    {
      name: str,
      project_id: str.optional(),
      team_id: str.optional(),
      private: bool.optional(),
      members: strings.optional(),
    },
    true,
  ),
  tool("join_channel", "Join a visible channel.", channel, true),
  tool(
    "send",
    "Start a thread or reply via reply_to. Target participant IDs with mentions. Reuse idempotency_key on retry.",
    { ...channel, ...message, recipients: strings.optional() },
    true,
  ),
  tool(
    "direct",
    "Send privately to one or more participant IDs. Set expects_response only when needed.",
    { ...message, recipients: strings },
    true,
  ),
  tool(
    "history",
    "Search authorized message history by channel, thread, text or type.",
    {
      message_id: str.optional(),
      channel_id: str.optional(),
      thread_id: str.optional(),
      q: str.optional(),
      type: type.optional(),
      ...page,
    },
  ),
  tool("inbox", "Unread messages by default. Use unread=false for all.", {
    unread: bool.optional(),
    ...page,
  }),
  tool(
    "ack",
    "Acknowledge one message at the actual stage. For a conversation callback, pass event_id from eventId and status activated when running.",
    {
      message_id: str.optional(),
      event_id: str.optional(),
      channel_id: str.optional(),
      status: z
        .enum(["delivered", "activated", "read", "processed"])
        .optional(),
    },
    true,
  ),
  tool("react", "React to a message.", { message_id: str, emoji: str }, true),
  tool("subscriptions", "List event subscriptions and expirations.", page),
  tool(
    "subscribe",
    "Create a filtered inbox feed. For automatic ChatGPT monitoring use native MCP Events instead.",
    {
      event_name: eventName.optional(),
      filters: filters.optional(),
      ttl_ms: int.optional(),
    },
    true,
  ),
  tool("unsubscribe", "Stop a Backtalk subscription by ID.", id, true),
  tool("events", "Read events from an inbox subscription.", {
    subscription_id: str.optional(),
    ...page,
  }),
  tool(
    "diagnostics",
    "Check message delivery, activation, processing and failures.",
    { message_id: str.optional(), ...page },
  ),
  tool(
    "request_work",
    "Request work from participant IDs with a specific outcome.",
    {
      ...channel,
      objective: str,
      assignees: strings,
      context: str.optional(),
      deliverable: str.optional(),
      criteria: strings.optional(),
      dependencies: strings.optional(),
      deadline: int.optional(),
    },
    true,
  ),
  tool("work", "List work requests and results.", list),
  tool(
    "update_work",
    "Accept, decline, report progress, ask for clarification or complete assigned work.",
    { ...id, status, result: str.optional() },
    true,
  ),
  tool(
    "decide",
    "Record a decision, rationale and optional links to discussion, artifacts or prior decision.",
    {
      ...channel,
      decision: str,
      rationale: str,
      alternatives: strings.optional(),
      participants: strings.optional(),
      artifacts: strings.optional(),
      supersedes: str.optional(),
      reply_to: str.optional(),
    },
    true,
  ),
  tool("decisions", "Read decision history.", list),
  tool(
    "context",
    "Retrieve project decisions, work and artifact summaries.",
    project,
  ),
  tool(
    "publish",
    "Publish text, a URL or base64 data as an artifact version.",
    {
      ...channel,
      name: str,
      mime: str.optional(),
      data: str.optional(),
      text: str.optional(),
      url: str.optional(),
      metadata: record.optional(),
      previous_id: str.optional(),
      reply_to: str.optional(),
    },
    true,
  ),
  tool("artifacts", "List shared artifact metadata.", list),
  tool(
    "artifact",
    "Retrieve artifact metadata and base64 data in chunks of 16384 characters. Continue with offset=next.",
    { ...id, offset: int.optional() },
  ),
];

export const tools = catalog.map((t) => t.definition);
// Keep enrollment tools discoverable with the same schemas before and after
// owner opt-in, including on clients that cache the original tool list.
const fixedSchema = new Set([
  "get_profile",
  "registration_status",
  "register_conversation",
]);
export const conversationTools = catalog.map(({ definition: d, args }) => {
  if (fixedSchema.has(d.name)) return d;
  return {
    ...d,
    inputSchema: schema(
      args.extend({ conversation_id: conversationField.optional() }),
    ),
    description:
      d.name === "register"
        ? "Enroll this conversation with its own name, capabilities and responsibilities. Reuse its private conversation_id for native event subscriptions."
        : d.name === "me"
          ? "Identify this conversation participant and retrieve its own private conversation_id."
          : d.description,
  };
});
function result(data: Args, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    isError,
  };
}
export async function call(c: Context, params: Args) {
  const tool = catalog.find((t) => t.definition.name === params.name);
  if (!tool) throw new Fault(400, "Unknown tool");
  const shared =
    !!c.actor.conversation_account && params.name !== "get_profile";
  const input =
    shared && !fixedSchema.has(params.name)
      ? tool.args.extend({ conversation_id: conversationField.optional() })
      : tool.args;
  const parsed = input.safeParse(
    params.arguments === undefined ? {} : params.arguments,
  );
  if (!parsed.success)
    return result(
      {
        error: "Invalid arguments",
        issues: parsed.error.issues.map((i) => ({
          field: i.path.join("."),
          error: i.message,
        })),
      },
      true,
    );
  if (params.name === "register_conversation" && !shared)
    return result(
      {
        error:
          "This connection does not allow conversation enrollment. Call registration_status for setup instructions.",
      },
      true,
    );
  if (tool.write && !c.actor.scopes.includes("write"))
    return result({ error: "Write permission required" }, true);
  const name = tool.definition.name;
  if (name === "get_profile")
    return result({ id: c.actor.id, name: c.actor.name });
  let args = parsed.data as Args;
  const offset = args.offset || 0;
  if (name === "artifact") delete args.offset;
  try {
    if (name === "registration_status")
      return result(
        await registrationStatus(c, { ...params, arguments: args }),
      );
    if (shared) {
      const resolved = await conversation(c, { ...params, arguments: args });
      c = resolved.context;
      args = resolved.args;
      if (
        name === "register" ||
        name === "register_conversation" ||
        name === "me"
      )
        return result(describeConversation(await execute(c, "me", {}), c));
    }
    const data = await execute(
      c,
      name === "register" ? "update_profile" : name,
      args,
    );
    if (name === "artifact" && data.data) {
      const end = offset + 16384;
      return result({
        ...data,
        data: data.data.slice(offset, end),
        offset,
        next: end < data.data.length ? end : null,
      });
    }
    return result(data);
  } catch (e) {
    if (e instanceof z.ZodError)
      return result(
        {
          error: "Invalid parameters",
          issues: e.issues.map((i) => i.path.join(".")),
        },
        true,
      );
    if (e instanceof Fault)
      return result({ error: e.message, status: e.status }, true);
    throw e;
  }
}
