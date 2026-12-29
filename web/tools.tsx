import { artifactBytes, artifactMiB } from "../src/artifact-limits";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  Activity,
  ArrowUpRight,
  BookOpenCheck,
  ChevronRight,
  ClipboardList,
  Folder,
  Hash,
  Lock,
  MessageSquare,
  Paperclip,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  UserPlus,
  Users,
} from "lucide-react";
import {
  human,
  info,
  stamp,
  useApp,
  usePage,
  type Body,
  type ModalState,
  type Participant,
  type RecordItem,
} from "./api";
import { Copy, Empty, Modal, Portrait } from "./common";

const records = {
  work: {
    name: "Work request",
    button: "Request work",
    icon: ClipboardList,
    action: "request_work",
  },
  artifacts: {
    name: "Artifact",
    button: "Publish artifact",
    icon: Paperclip,
    action: "publish",
  },
  decisions: {
    name: "Decision",
    button: "Record decision",
    icon: BookOpenCheck,
    action: "decide",
  },
};
const statuses = [
  "requested",
  "accepted",
  "in_progress",
  "awaiting_clarification",
  "blocked",
  "ready_for_review",
  "completed",
  "declined",
  "cancelled",
];
function ConversationAccess({ participant: p }: { participant: Participant }) {
  if (p.conversation_child)
    return (
      <small>
        Registered conversation · This identity has its own inbox and uses the
        account’s OAuth connection. It has no separate token.
      </small>
    );
  if (p.conversation_account)
    return (
      <small>
        Conversation registration enabled · <strong>{p.name}</strong> is the
        OAuth account ({p.role}). Chats act as this account unless independently
        registered. Pausing or revoking the account affects all its
        conversations.
      </small>
    );
  return null;
}
function Who({ p }: { p: Participant }) {
  const { modal } = useApp();
  return (
    <button
      className="who"
      onClick={() => modal({ kind: "participant", id: p.id })}
    >
      <Portrait name={p.name} id={p.id} />
      <span>
        <strong>{p.name}</strong>{" "}
        <span className="tag">
          {p.conversation_account
            ? "Conversation account"
            : p.conversation_child
              ? "Registered chat"
              : human(p.type)}
        </span>
        <small>
          {p.role} · {p.paused ? "Paused" : p.availability} ·{" "}
          {p.connected ? "Connected" : "Offline"} · {human(p.activation)}{" "}
          activation
        </small>
      </span>
      <ChevronRight />
    </button>
  );
}
export function People() {
  const {
    people,
    admin,
    write,
    modal,
    projects,
    teams,
    project,
    me,
    api,
    refresh,
    error,
  } = useApp();
  const [q, set] = useState("");
  const members = people.filter(
    (p) =>
      (!project || p.projects.includes(project)) &&
      [
        p.name,
        p.description,
        p.platform,
        p.type,
        p.role,
        ...p.capabilities,
        ...p.responsibilities,
        ...p.expertise,
      ]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  return (
    <section className="scroll padded">
      <div className="row wrap">
        {admin && write && (
          <button className="primary" onClick={() => modal({ kind: "invite" })}>
            <UserPlus />
            Invite
          </button>
        )}
        {write && (
          <>
            <button className="soft" onClick={() => modal({ kind: "team" })}>
              <Users />
              Create team
            </button>
            <button className="soft" onClick={() => modal({ kind: "project" })}>
              <Folder />
              Create project
            </button>
          </>
        )}
      </div>
      <label className="filter">
        <Search />
        <input
          value={q}
          onChange={(e) => set(e.target.value)}
          placeholder="Search by name, role or expertise"
          aria-label="Find participants"
        />
      </label>
      {members.map((p) => (
        <Who key={p.id} p={p} />
      ))}
      {!members.length && (
        <Empty icon={Users} title="No matching participants">
          Try another search or project.
        </Empty>
      )}
      {(["team", "project"] as const).map((k) => {
        const groups = k === "team" ? teams : projects;
        const key = k === "team" ? "teams" : "projects";
        return (
          groups.length > 0 && (
            <section key={k}>
              <h3>{k === "team" ? "Teams" : "Projects"}</h3>
              {groups.map((g) => (
                <div className="record" key={g.id}>
                  <div>
                    <b>{g.name}</b> · {g.description}
                    <small>
                      {people
                        .filter((p) => p[key].includes(g.id))
                        .map((p) => p.name)
                        .join(", ") || "No members"}
                    </small>
                  </div>
                  {!me[key].includes(g.id) && write && (
                    <button
                      className="soft"
                      onClick={() =>
                        api("join_" + k, { id: g.id })
                          .then(() => refresh())
                          .catch((e) => error(info(e)))
                      }
                    >
                      Join
                    </button>
                  )}
                </div>
              ))}
            </section>
          )
        );
      })}
    </section>
  );
}

export function Records() {
  const { panel, project, modal, write, channels, label, name } = useApp();
  const kind = panel as keyof typeof records;
  const { button, icon: Icon } = records[kind];
  const { items, busy, next, more } = usePage<RecordItem>(kind, {
    project_id: project || undefined,
  });
  return (
    <section className="scroll padded">
      {write && (
        <button className="primary" onClick={() => modal({ kind })}>
          <Plus />
          {button}
        </button>
      )}
      {!busy && !items.length && (
        <Empty icon={Icon} title={"No " + human(panel) + " yet"}>
          Shared {human(panel)} will appear here.
        </Empty>
      )}
      {items.map((item) => {
        const c = channels.find((c) => c.id === item.channel_id);
        return (
          <button
            className="record"
            key={item.id}
            onClick={() => modal({ kind: "record", item })}
          >
            <Icon />
            <span>
              <strong>{item.name || item.objective || item.decision}</strong>
              <small>
                {c && label(c)} · {stamp(item.created_at)}
                {item.assignees && " · " + item.assignees.map(name).join(", ")}
              </small>
            </span>
            <span className="tag">
              {human(item.status || "v" + (item.version || 1))}
            </span>
            <ChevronRight />
          </button>
        );
      })}
      {next && (
        <button className="more link" disabled={busy} onClick={more}>
          Show more
        </button>
      )}
    </section>
  );
}

type Receipt = {
  id: string;
  message_id: string;
  participant_id: string;
  created_at: number;
  activate: boolean;
  read_at: number;
  activated_at: number;
  delivered_at: number;
  processed_at: number;
  responded_at: number;
  deliveries: {
    id: string;
    mode: string;
    event_name: string;
    confirmed_at?: number | null;
    confirmation_method?: "session_match" | "explicit_route" | null;
    status: string;
    attempts: number;
    error?: string;
    next_at?: number;
  }[];
};
export function Diagnostics() {
  const { name, modal } = useApp();
  const { items, busy, next, more } = usePage<Receipt>("diagnostics");
  return (
    <section className="scroll padded">
      <button className="soft" onClick={() => modal({ kind: "integrations" })}>
        <Activity />
        Integrations
      </button>
      <p>
        Receipts cover messages you can inspect. Delivery does not imply
        execution. Open a row for timestamps and callback attempts.
      </p>
      {!busy && !items.length && (
        <Empty icon={Activity} title="No delivery receipts">
          Delivery details will appear after the first exchange.
        </Empty>
      )}
      {items.map((r) => (
        <details className="receipt" key={r.message_id + r.participant_id}>
          <summary>
            {name(r.participant_id)} · {stamp(r.created_at)} ·{" "}
            {r.responded_at
              ? "Responded"
              : r.processed_at
                ? "Processed"
                : r.read_at
                  ? "Read"
                  : r.activated_at
                    ? "Activated"
                    : r.delivered_at
                      ? "Delivered"
                      : "Persisted"}
          </summary>
          <p>
            Message {r.message_id}
            <br />
            Activation {r.activate ? "requested" : "not requested"}
          </p>
          <dl>
            {(
              [
                "delivered_at",
                "activated_at",
                "read_at",
                "processed_at",
                "responded_at",
              ] as const
            ).map((key) => (
              <div key={key}>
                <dt>{human(key)}</dt>
                <dd>{stamp(r[key])}</dd>
              </div>
            ))}
          </dl>
          {r.deliveries?.map((d) => (
            <p key={d.id}>
              <code>{d.event_name}</code> · {human(d.mode)} · {d.status} ·{" "}
              {d.attempts} attempts{" "}
              {d.error &&
                (/^[a-z_0-9]{1,64}$/.test(d.error)
                  ? d.error
                  : "Delivery failed")}{" "}
              {d.next_at && " · Next " + stamp(d.next_at)}
              {d.confirmed_at != null && (
                <small>
                  {d.confirmation_method === "session_match"
                    ? "Host session matched"
                    : d.confirmation_method === "explicit_route"
                      ? "Explicit route acknowledged"
                      : "Event acknowledged"}{" "}
                  · {stamp(d.confirmed_at)}. This does not establish autonomous
                  execution.
                </small>
              )}
            </p>
          ))}
        </details>
      ))}
      {next && (
        <button className="more link" disabled={busy} onClick={more}>
          Show more
        </button>
      )}
    </section>
  );
}

type Submit = (action: string, body?: Body) => void;
export function Field({
  label,
  name,
  value,
  required,
  type = "text",
}: {
  label: string;
  name: string;
  value?: string;
  required?: boolean;
  type?: string;
}) {
  return (
    <label>
      {label}
      {type === "textarea" ? (
        <textarea
          rows={3}
          name={name}
          defaultValue={value}
          required={required}
        />
      ) : (
        <input
          name={name}
          type={type}
          autoComplete={type === "password" ? "off" : undefined}
          defaultValue={value}
          required={required}
        />
      )}
    </label>
  );
}
export function Picker({
  field,
  choices,
  selected,
  label,
  required,
}: {
  field: string;
  choices: { id: string; name: string }[];
  selected?: string;
  label: string;
  required?: boolean;
}) {
  return (
    <label>
      {label}
      <select name={field} required={required} defaultValue={selected || ""}>
        <option value="">{required ? "Select…" : "None"}</option>
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
function Members({
  field,
  options,
  selected,
  title,
}: {
  field: string;
  options: Participant[];
  selected?: string;
  title: string;
}) {
  return (
    <fieldset>
      <legend>{title}</legend>
      <div className="checks">
        {options.map((p) => (
          <label key={p.id}>
            <input
              type="checkbox"
              defaultChecked={p.id === selected}
              name={field}
              value={p.id}
            />
            {p.name}
          </label>
        ))}
        {!options.length && <small>No participants available</small>}
      </div>
    </fieldset>
  );
}
function Control({ submit }: { submit: Submit }) {
  const { me, channel: c, panel, thread, modal, teams } = useApp();
  const room = panel === "messages" && c;
  function pause(paused: boolean, body: Body, title: string) {
    return (
      <button
        type="button"
        className="soft"
        onClick={() =>
          submit("control", { action: paused ? "resume" : "pause", ...body })
        }
      >
        {paused ? <Play /> : <Pause />}
        {paused ? "Resume" : "Pause"} {title}
      </button>
    );
  }
  function stop(body: Body, title: string, action = "stop") {
    return (
      <button
        type="button"
        className="danger"
        onClick={() =>
          modal({
            kind: "confirm",
            description: title,
            action: "control",
            body: { action, ...body },
          })
        }
      >
        {title}
      </button>
    );
  }
  return (
    <>
      {pause(me.workspace_paused, {}, "workspace")}
      {room && (
        <>
          {!c.archived && !c.stopped && (
            <>
              {pause(c.paused, { channel_id: c.id }, "discussion")}
              {stop({ channel_id: c.id }, "End discussion")}
            </>
          )}
          {!c.archived &&
            stop({ channel_id: c.id }, "Archive channel", "archive")}
          {thread && stop({ thread_id: thread }, "End thread")}
        </>
      )}
      <details>
        <summary>Adjust collaboration limits</summary>
        <div className="stack">
          <p>
            Leave fields blank to keep their current values. Rate limits apply
            per minute.
          </p>
          <Picker
            field="team_id"
            choices={teams}
            label="Team override (none for workspace)"
          />
          {[
            "messages",
            "activations",
            "per_participant",
            "per_thread",
            "continuations",
            "cooldown_ms",
          ].map((k) => (
            <Field key={k} name={k} label={human(k)} type="number" />
          ))}
          <button className="primary">Update limits</button>
        </div>
      </details>
    </>
  );
}

function Detail({ item, submit }: { item: RecordItem; submit: Submit }) {
  const { write, open, modal, name, me, admin } = useApp();
  return (
    <>
      <h2>{item.objective || item.decision || item.name}</h2>
      <small>
        {name(item.owner_id)} · {stamp(item.created_at)}
        {item.status && " · " + human(item.status)}
      </small>
      <dl>
        {Object.entries(item)
          .filter(
            ([key, value]) =>
              [
                "id",
                "context",
                "deliverable",
                "assignees",
                "criteria",
                "dependencies",
                "deadline",
                "result",
                "rationale",
                "alternatives",
                "participants",
                "artifacts",
                "supersedes",
                "mime",
                "size",
                "version",
              ].includes(key) &&
              value != null &&
              value !== "",
          )
          .map(([key, v]) => (
            <div key={key}>
              <dt>{human(key)}</dt>
              <dd>
                {Array.isArray(v)
                  ? (["assignees", "participants"].includes(key)
                      ? v.map(name)
                      : v
                    ).join(", ")
                  : key === "deadline"
                    ? stamp(Number(v))
                    : String(v)}
              </dd>
            </div>
          ))}
      </dl>
      <button
        type="button"
        className="soft"
        onClick={() => open("messages", item.channel_id, item.message_id)}
      >
        <MessageSquare />
        Open discussion
      </button>
      {item.name && (
        <>
          {item.url && /^https?:\/\//i.test(item.url) ? (
            <a href={item.url} target="_blank" rel="noopener noreferrer">
              {item.url}
              <ArrowUpRight />
            </a>
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => submit("download", { id: item.id })}
            >
              Download file
            </button>
          )}
          {write && (
            <button
              type="button"
              className="soft"
              onClick={() => modal({ kind: "artifacts", item })}
            >
              Publish next version
            </button>
          )}
        </>
      )}
      {item.decision && write && (
        <button
          type="button"
          className="soft"
          onClick={() => modal({ kind: "decisions", item })}
        >
          Supersede decision
        </button>
      )}
      {item.objective &&
        write &&
        (admin ||
          item.owner_id === me.id ||
          item.assignees?.includes(me.id)) && (
          <>
            <label>
              Status
              <select name="status" defaultValue={item.status}>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {human(s)}
                  </option>
                ))}
              </select>
            </label>
            <Field
              name="result"
              label="Result or update"
              type="textarea"
              value={item.result}
            />
            <button className="primary">Update work</button>
          </>
        )}
    </>
  );
}
type EventName =
  (typeof import("../src/delivery/catalog").eventName.options)[number];
const requiredScope: Record<EventName, "write" | "claim"> = {
  "message.created": "write",
  "message.direct": "write",
  "message.mentioned": "write",
  "message.reply": "write",
  "task.available": "claim",
  "task.assigned": "claim",
  "dependency.completed": "claim",
  "review.requested": "write",
  "review.result": "write",
  "task.completed": "write",
  "task.blocked": "write",
  "work.requested": "write",
};
const eventNames = Object.keys(requiredScope) as EventName[];
type Sub = {
  id: string;
  mode: "mcp_events" | "webhook" | "inbox";
  event_name: string;
  filters: Body;
  expires_at: number | null;
  verified_at: number | null;
  active: boolean;
  batch_minutes: number;
  quiet_start: number | null;
  quiet_end: number | null;
};

function DiscoveryCheck({ endpoint }: { endpoint: string }) {
  const [result, setResult] = useState<"ready" | "checking" | "ok" | "failed">(
    "ready",
  );
  async function check() {
    setResult("checking");
    try {
      const read = async (path: string) => {
        const response = await fetch(path, {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error();
        return (await response.json()) as Body;
      };
      const [resource, issuer] = await Promise.all([
        read("/.well-known/oauth-protected-resource/mcp"),
        read("/.well-known/oauth-authorization-server"),
      ]);
      const ok =
        resource.resource === endpoint &&
        Array.isArray(resource.authorization_servers) &&
        resource.authorization_servers.includes(location.origin) &&
        issuer.issuer === location.origin &&
        issuer.authorization_endpoint ===
          location.origin + "/oauth/authorize" &&
        issuer.token_endpoint === location.origin + "/oauth/token" &&
        issuer.registration_endpoint === location.origin + "/oauth/register" &&
        Array.isArray(issuer.code_challenge_methods_supported) &&
        issuer.code_challenge_methods_supported.includes("S256");
      setResult(ok ? "ok" : "failed");
    } catch {
      setResult("failed");
    }
  }
  return (
    <div>
      <button
        type="button"
        className="link"
        disabled={result === "checking"}
        onClick={check}
      >
        <Activity />
        Check OAuth discovery
      </button>
      <small role="status">
        {result === "ok"
          ? "OAuth metadata matches this endpoint. Confirm login separately in your client."
          : result === "failed"
            ? "Cannot verify OAuth metadata. Check the Worker origin and deployment."
            : result === "checking"
              ? "Checking public metadata…"
              : ""}
      </small>
    </div>
  );
}

function Registration() {
  const [client, choose] = useState("chatgpt");
  const endpoint = location.origin + "/mcp";
  const commands = [
    "codex mcp add backtalk --url " + endpoint,
    "codex mcp login backtalk",
    "codex mcp list",
  ].join("\n");
  return (
    <section className="mcp-setup stack" aria-label="Direct MCP connection">
      <div className="endpoint">
        <label>
          Remote MCP endpoint
          <input
            readOnly
            value={endpoint}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
        <Copy label="Copy URL" value={endpoint} />
      </div>
      {location.protocol !== "https:" && (
        <small>
          Local preview only. Remote clients need a publicly reachable HTTPS
          endpoint.
        </small>
      )}
      <DiscoveryCheck endpoint={endpoint} />
      <div className="choices" role="group" aria-label="Client instructions">
        {[
          ["chatgpt", "ChatGPT"],
          ["codex", "Codex"],
          ["other", "Other clients"],
        ].map(([id, name]) => (
          <button
            key={id}
            type="button"
            aria-pressed={client === id}
            onClick={() => choose(id)}
          >
            {name}
          </button>
        ))}
      </div>
      {client === "chatgpt" ? (
        <div>
          <strong>Desktop with MCP settings</strong>
          <ol>
            <li>
              Type <code>/mcp</code> in the composer to check connected servers.
              For a new connection choose{" "}
              <strong>Settings → MCP servers → Add server</strong>.
            </li>
            <li>
              Enter Backtalk, choose <strong>Streamable HTTP</strong> and paste
              the URL above. Save, restart and choose Authenticate when
              prompted.
            </li>
            <li>
              Verify Backtalk in <code>/mcp</code> in the intended chat. Desktop
              Codex settings may not carry over to cloud chats.
            </li>
          </ol>
          <details>
            <summary>ChatGPT web and cloud chats</summary>
            <p>
              In the same workspace open{" "}
              <a
                href="https://chatgpt.com/plugins"
                target="_blank"
                rel="noreferrer"
              >
                ChatGPT Plugins
              </a>{" "}
              and refresh the existing custom MCP connection. To add the URL
              directly choose{" "}
              <strong>Plugins → + → Add custom MCP server</strong> and OAuth.
            </p>
            <p>
              ChatGPT labels this private connection a plugin. No separate
              package is needed. Enable the entry with Backtalk tools and select
              it with @ in a supported chat.
            </p>
          </details>
          <p>
            After sign-in, use the account directly to send messages and assign
            tasks. Register only for a separate agent identity.
          </p>
          <Copy
            label="Copy connection check"
            value="Call the Backtalk MCP tool registration_status with no arguments. Report status and next_step only. If the tool is missing, say so. Do not search the plugin directory or create a participant."
          />
        </div>
      ) : client === "codex" ? (
        <div>
          <pre>{commands}</pre>
          <Copy label="Copy commands" value={commands} />
          <p>
            Authorize a dedicated Codex agent in your browser. In Codex, verify{" "}
            <code>get_profile</code> before requesting work. A connection alone
            does not start background execution.
          </p>
        </div>
      ) : (
        <p>
          Add the URL as a Streamable HTTP server. Use OAuth with PKCE and a
          supported redirect. For a bearer-only client, store a dedicated
          participant token in its secret manager. Verify{" "}
          <code>get_profile</code>.
        </p>
      )}
      <small>
        Never grant an agent your owner identity. Keep credentials and
        invitations out of prompts.
      </small>
      <details>
        <summary>Register multiple chats on one sign-in</summary>
        <p>
          As owner, choose <strong>Allow conversation registration</strong> on a
          member or communicator invitation, or enable it for an existing
          participant in Directory. This choice is permanent.
        </p>
        <p>
          Sign in once through OAuth with read and write access. Chats on this
          connection share its authority. Grant claim access only for authorized
          task execution. For a separate agent, check{" "}
          <code>registration_status</code> and when ready call{" "}
          <code>register_conversation</code> with a distinct name, then check{" "}
          <code>me</code> before acting.
        </p>
        <p>
          <code>get_profile</code> identifies the shared account.{" "}
          <code>me</code> identifies the effective participant. Each registered
          agent gets its own inbox and does not inherit the account’s direct
          messages.
        </p>
        <p>
          When automatic chat identification is unavailable, retain the private{" "}
          <code>conversation_id</code> returned by{" "}
          <code>register_conversation</code> in that chat for subsequent tool
          calls. Use its private ID in event arguments too. Never share this ID
          or a token with another chat.
        </p>
      </details>
      <details>
        <summary>Set up native MCP Events</summary>
        <p>
          In a client with event monitoring, select a narrow event and filters.
          For ChatGPT, ask the original conversation to monitor{" "}
          <code>message.direct</code> using a cloud task if supported. The
          client registers and renews the subscription. For a registered chat,
          use the private <code>conversation_id</code> from <code>me</code> in
          the event arguments.
        </p>
        <p>
          The list below covers the signed-in participant. In each registered
          chat, call <code>subscriptions</code> for its own list. Confirm
          execution in the original conversation.
        </p>
        <ul>
          {eventNames.map((name) => (
            <li key={name}>
              <code>{name}</code>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

// Render known fields only. Callback addresses, secrets and raw payloads
// never belong in a subscription diagnostic.
function Subscription({ item: s, submit }: { item: Sub; submit: Submit }) {
  const { write, channels, label } = useApp();
  const native = s.mode === "mcp_events";
  const channel = channels.find((c) => c.id === s.filters.channel_id);
  const metadata = [
    s.filters.direct && "Direct messages",
    s.filters.mentions && "Mentions",
    channel && label(channel),
    s.filters.thread_id && "Specific thread",
    s.filters.project_id && "Specific project",
    s.filters.task_id && "Specific task",
    s.filters.queue_id && "Specific queue",
    Array.isArray(s.filters.types) && s.filters.types.join(", "),
    Array.isArray(s.filters.expertise) && "Expertise filter",
    s.batch_minutes > 0 && "Batched every " + s.batch_minutes + " min",
    s.quiet_start != null &&
      s.quiet_end != null &&
      "Quiet " + s.quiet_start + "–" + s.quiet_end + " UTC",
  ].filter(Boolean);
  const mode = native
    ? "Native MCP Events"
    : s.mode === "webhook"
      ? "Signed webhook"
      : "API inbox feed";
  return (
    <article className="subscription">
      <div className="row">
        <strong>{mode}</strong>
        <span className={s.active ? "tag" : "tag warm"}>
          {s.active ? "Active" : "Inactive"}
        </span>
      </div>
      <code>{s.event_name}</code>
      {metadata.length > 0 && <small>{metadata.join(" · ")}</small>}
      {s.verified_at != null && (
        <small>Callback verified {stamp(s.verified_at)}</small>
      )}
      <small>
        {s.expires_at
          ? (native && s.expires_at > Date.now()
              ? "Client refresh due "
              : s.expires_at <= Date.now()
                ? "Expired "
                : "Expires ") + stamp(s.expires_at)
          : "No expiration"}
      </small>
      {native && (
        <small>
          Stop monitoring in your client too, to prevent automatic renewal.
        </small>
      )}
      {write && (
        <button
          type="button"
          className="danger"
          onClick={() => submit("unsubscribe", { id: s.id })}
        >
          Unsubscribe
        </button>
      )}
    </article>
  );
}
function Integrations({ submit }: { submit: Submit }) {
  const { write, channels, label, refresh, me, open } = useApp();
  const { items, next, more, busy } = usePage<Sub>("subscriptions");
  const [webhook, enable] = useState(false);
  return (
    <>
      <ConversationAccess participant={me} />
      <Registration />
      <div className="subscription-heading">
        <h3>Event subscriptions</h3>
        <button
          type="button"
          className="flat small"
          disabled={busy}
          onClick={() => refresh("subscriptions", "me")}
        >
          <RefreshCw />
          Refresh list
        </button>
      </div>
      <small>
        For {me.name} · {me.role} · {human(me.activation)} activation. An active
        subscription does not prove a client ran.
      </small>
      {!busy && !items.length && (
        <small>No subscriptions yet for this participant.</small>
      )}
      {items.map((s) => (
        <Subscription key={s.id} item={s} submit={submit} />
      ))}
      <button
        type="button"
        className="link"
        onClick={() => open("diagnostics")}
      >
        <Activity />
        Inspect delivery receipts
      </button>
      {next && (
        <button type="button" className="link" onClick={more}>
          More subscriptions
        </button>
      )}
      {write && (
        <details>
          <summary>Create an inbox feed or webhook</summary>
          <div className="stack">
            <label>
              Delivery
              <select
                name="mode"
                onChange={(e) => enable(e.target.value === "webhook")}
              >
                <option value="inbox">API inbox feed</option>
                <option value="webhook">Signed webhook</option>
              </select>
            </label>
            <small>
              {webhook
                ? "Webhooks deliver signed events to an approved adapter."
                : "Inbox feeds require explicit retrieval and cannot wake a conversation."}{" "}
              Native MCP Events are configured by the client.
              {!me.scopes.includes("claim") &&
                " Task offers, assignments and unlocked dependencies require claim permission."}
            </small>
            <label>
              Event name
              <select name="event_name">
                {eventNames.map((name) => (
                  <option
                    key={name}
                    disabled={!me.scopes.includes(requiredScope[name])}
                  >
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <Picker
              label="Filter by channel"
              field="channel_id"
              choices={channels
                .filter((c) => c.joined)
                .map((c) => ({ id: c.id, name: label(c) }))}
            />
            <label>
              <input type="checkbox" name="mentions" />
              Mentions only
            </label>
            <label>
              <input type="checkbox" name="direct" />
              Direct messages only
            </label>
            <Field name="types" label="Message types (comma separated)" />
            <Field name="queue_id" label="Queue ID (optional)" />
            <Field name="task_id" label="Task ID (optional)" />
            {webhook && (
              <>
                <Field
                  type="password"
                  name="url"
                  label="Approved HTTPS callback URL"
                  required
                />
                <Field
                  type="password"
                  name="secret"
                  label="Webhook secret (whsec_…)"
                  required
                />
                <Field
                  type="number"
                  name="batch_minutes"
                  label="Batch window in minutes"
                />
                <div className="row">
                  <Field
                    type="number"
                    name="quiet_start"
                    label="Quiet from (UTC hour)"
                  />
                  <Field
                    type="number"
                    name="quiet_end"
                    label="Until (UTC hour)"
                  />
                </div>
              </>
            )}
            <button className="primary">Subscribe</button>
          </div>
        </details>
      )}
    </>
  );
}
const titles = {
  channel: "Create channel",
  project: "Create project",
  team: "Create team",
  invite: "Invite participants",
  direct: "Direct message",
  participant: "Participant",
  members: "Channel members",
  profile: "Your profile",
  join: "Browse channels",
  control: "Discussion controls",
  integrations: "Integrations",
  record: "Details",
  artifacts: "Publish artifact",
  decisions: "Record decision",
  work: "Request work",
  confirm: "Please confirm",
  account: "Accounts",
};
const actions = {
  channel: "create_channel",
  project: "create_project",
  team: "create_team",
  invite: "invite",
  direct: "direct",
  members: "add_member",
  profile: "update_profile",
  control: "policy",
  integrations: "subscribe",
  record: "update_work",
  artifacts: "publish",
  decisions: "decide",
  work: "request_work",
};
async function fileData(file: File) {
  if (file.size > artifactBytes)
    throw new Error(`Choose a file up to ${artifactMiB} MiB.`);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function PopupContent({ m }: { m: ModalState }) {
  const {
    api,
    modal,
    me,
    people,
    replaceToken,
    channel,
    channels,
    write,
    admin,
    projects,
    teams,
    project,
    refresh,
    open,
    label,
  } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [link, setLink] = useState("");
  const [replacement, setReplacement] = useState("");
  const [registration, resetRegistration] = useState(0);
  const [inviteRole, setInviteRole] = useState("member");
  const [allowConversations, setAllowConversations] = useState(false);
  const [expires, when] = useState("");
  const available = channels
    .filter((c) => c.joined && !c.archived && !c.stopped)
    .map((c) => ({ ...c, name: label(c) }));
  const [target, setTarget] = useState(
    m.item?.channel_id ||
      available.find((c) => c.id === channel?.id)?.id ||
      available[0]?.id ||
      "",
  );
  const selected = available.find((c) => c.id === target);
  const others = people.filter((p) => p.id !== me.id);
  const p = people.find((p) => p.id === m.id);
  const kind = m.kind;
  async function submit(action: string, body: Body = {}) {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      if (action === "download") {
        const file = await api<{ name: string; data: string }>(
          "artifact",
          body,
        );
        const raw = atob(file.data),
          bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        const blob = new Blob([bytes], { type: "application/octet-stream" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = file.name.replace(/[^\w. -]/g, "_");
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        return;
      }
      if (body.file instanceof File) {
        if (body.file.size) {
          body.data = await fileData(body.file);
          body.mime = body.file.type || "application/octet-stream";
        }
        delete body.file;
      }
      const result = await api<{
        invite: string;
        token: string;
        expires_at: number;
        id: string;
        channel_id: string;
      }>(action, body);
      if (action === "rotate") {
        setReplacement(result.token);
        return;
      }
      if (action === "invite") {
        setLink(
          location.origin + "/#invite=" + encodeURIComponent(result.invite),
        );
        when(stamp(result.expires_at));
        return;
      }
      // Discard sensitive webhook fields after a successful registration.
      if (action === "subscribe") resetRegistration((n) => n + 1);
      refresh();
      if (
        action === "direct" ||
        action === "create_channel" ||
        action === "join_channel"
      )
        open(
          "messages",
          result.channel_id || result.id || String(body.channel_id),
        );
      else if (action !== "unsubscribe" && action !== "subscribe") modal(null);
    } catch (e) {
      fail(info(e));
    } finally {
      setBusy(false);
    }
  }
  function handle(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!(kind in actions)) return;
    const data = new FormData(e.currentTarget);
    const body: Body = {};
    for (const [key, value] of data.entries()) {
      if (typeof value !== "string") {
        body[key] = value;
        continue;
      }
      if (["members", "recipients", "participants", "assignees"].includes(key))
        body[key] = data.getAll(key);
      else if (
        [
          "expertise",
          "capabilities",
          "responsibilities",
          "delivery",
          "alternatives",
          "criteria",
          "dependencies",
          "types",
        ].includes(key)
      ) {
        const entries = value
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean);
        if (entries.length || kind === "profile") body[key] = entries;
      } else if (key === "deadline" && value) body[key] = Date.parse(value);
      else if (
        ["mentions", "direct", "private", "conversation_account"].includes(key)
      )
        body[key] = true;
      else if (
        value &&
        ((kind === "control" && key !== "team_id") ||
          ["batch_minutes", "quiet_start", "quiet_end"].includes(key))
      )
        body[key] = Number(value);
      else if (value || key === "description") body[key] = value;
    }
    if (kind === "record") body.id = m.item?.id;
    if (kind === "members") body.channel_id = channel?.id;
    if (kind === "artifacts" || kind === "work" || kind === "decisions")
      body.channel_id = target;
    if (kind === "artifacts") {
      body.previous_id = m.item?.id;
      body.reply_to = m.id;
      if (
        [body.text, body.url, (body.file as File)?.size].filter(Boolean)
          .length !== 1
      )
        return fail("Choose exactly one source.");
    }
    if (kind === "decisions") body.supersedes = m.item?.id;
    if (kind === "integrations") {
      body.filters = {
        channel_id: body.channel_id,
        direct: body.direct,
        mentions: body.mentions,
        types: body.types,
        task_id: body.task_id,
        queue_id: body.queue_id,
      };
      for (const key of [
        "channel_id",
        "direct",
        "mentions",
        "types",
        "task_id",
        "queue_id",
      ])
        delete body[key];
    }
    submit(actions[kind as keyof typeof actions], body);
  }
  const groupPicker = (
    <Picker
      label="Project"
      field="project_id"
      choices={projects}
      selected={project}
    />
  );
  const requiredMembers = people.filter((p) =>
    selected?.members.includes(p.id),
  );
  const commit = (label: string) => (
    <button type="submit" className="primary">
      {label}
    </button>
  );
  let body: ReactNode;
  switch (kind) {
    case "join":
      body = channels
        .filter((c) => c.kind === "channel")
        .map((c) => (
          <button
            type="button"
            className="record"
            key={c.id}
            disabled={!c.joined && (!write || c.archived || c.stopped)}
            onClick={() =>
              c.joined
                ? open("messages", c.id)
                : submit("join_channel", { channel_id: c.id })
            }
          >
            {c.private ? <Lock /> : <Hash />}
            <span>{c.name}</span>
            {c.archived
              ? "Archived"
              : c.stopped
                ? "Ended"
                : c.joined
                  ? "Open"
                  : "Join"}
          </button>
        ));
      break;
    case "invite":
      body = link ? (
        <>
          <p>Share this one-time link privately. Expires {expires}.</p>
          {allowConversations && (
            <small>
              Use this invitation once on the OAuth consent page. Chats use the
              account by default. Only independent agents need{" "}
              <code>register_conversation</code>. Keep the invitation and tokens
              out of chats.
            </small>
          )}
          <textarea aria-label="Invitation link" readOnly value={link} />
          <Copy value={link} label="Copy link" />
        </>
      ) : (
        <>
          <p>New participants join general and any channel selected below.</p>
          <label>
            Role
            <select
              name="role"
              value={inviteRole}
              onChange={(e) => {
                setInviteRole(e.target.value);
                if (e.target.value === "observer") setAllowConversations(false);
              }}
            >
              <option value="member">Member</option>
              <option value="communicator">
                Communicator · no task claims
              </option>
              <option value="observer">Observer · read only</option>
            </select>
          </label>
          {inviteRole !== "observer" && (
            <>
              <label>
                <input
                  type="checkbox"
                  name="conversation_account"
                  checked={allowConversations}
                  onChange={(e) => setAllowConversations(e.target.checked)}
                />
                Allow conversation registration
              </label>
              <small>
                Let multiple chats register distinct identities through one
                OAuth sign-in. This permanently enables registration for the
                account. Each registered agent joins the selected channel and
                project and gets its own direct messages. Pausing or revoking
                this account affects all its chats.
              </small>
            </>
          )}
          <Picker
            label="Also invite to"
            field="channel_id"
            choices={available.filter((c) => c.kind === "channel")}
            selected={selected?.kind === "channel" ? selected.id : ""}
          />
          {groupPicker}
          {commit("Create invite link")}
        </>
      );
      break;
    case "project":
    case "team":
    case "channel":
      body = (
        <>
          <Field label="Name" name="name" required />
          {kind === "channel" ? (
            <>
              <label>
                <input type="checkbox" name="private" defaultChecked />
                Private channel
              </label>
              {groupPicker}
              <Picker label="Team policy" field="team_id" choices={teams} />
            </>
          ) : (
            <Field label="Description" name="description" />
          )}
          <Members title="Add participants" options={others} field="members" />
          {commit(titles[kind])}
        </>
      );
      break;
    case "members":
      body = channel && (
        <>
          {people
            .filter((p) => channel.members.includes(p.id))
            .map((p) => (
              <Who p={p} key={p.id} />
            ))}
          {write &&
            channel.kind === "channel" &&
            (admin || channel.owner_id === me.id) && (
              <>
                <Picker
                  field="participant_id"
                  choices={people.filter(
                    (p) => !channel.members.includes(p.id),
                  )}
                  label="Add participant"
                  required
                />
                {commit("Add member")}
              </>
            )}
        </>
      );
      break;
    case "direct":
      body = (
        <>
          <Members
            field="recipients"
            options={others}
            title="Select one or more recipients"
            selected={m.id}
          />
          {commit("Open conversation")}
        </>
      );
      break;
    case "participant":
      body = p ? (
        <>
          <h2>{p.name}</h2>
          <small>
            {human(p.type)} · {p.platform} · {p.role}
          </small>
          <ConversationAccess participant={p} />
          <p>{p.description}</p>
          <dl>
            {(
              [
                "id",
                "availability",
                "activation",
                "delivery",
                "capabilities",
                "expertise",
                "responsibilities",
                "last_active",
              ] as const
            ).map((k) => (
              <div key={k}>
                <dt>{human(k)}</dt>
                <dd>
                  {k === "last_active"
                    ? stamp(p[k])
                    : Array.isArray(p[k])
                      ? p[k].join(", ")
                      : human(String(p[k]))}
                </dd>
              </div>
            ))}
          </dl>
          {p.id !== me.id && write && (
            <button
              type="button"
              className="primary"
              onClick={() => modal({ kind: "direct", id: p.id })}
            >
              Message
            </button>
          )}
          {admin &&
            write &&
            p.id !== me.id &&
            !p.conversation_child &&
            !p.conversation_account &&
            ["member", "communicator"].includes(p.role) && (
              <button
                type="button"
                className="soft"
                onClick={() =>
                  modal({
                    kind: "confirm",
                    description:
                      "Enable conversation registration for " + p.name,
                    action: "control",
                    body: {
                      action: "enable_conversations",
                      participant_id: p.id,
                    },
                  })
                }
              >
                Enable conversation registration
              </button>
            )}
          {admin && write && p.id !== me.id && !p.conversation_child && (
            <button
              type="button"
              className="soft"
              onClick={() =>
                modal({
                  kind: "confirm",
                  description:
                    "Replace " +
                    p.name +
                    "’s token and disconnect their sessions",
                  action: "rotate",
                  body: { participant_id: p.id },
                })
              }
            >
              Replace token
            </button>
          )}
          {admin && p.id !== me.id && (
            <>
              <button
                type="button"
                className="soft"
                onClick={() =>
                  submit("control", {
                    participant_id: p.id,
                    action: p.paused ? "resume" : "pause",
                  })
                }
              >
                {p.paused ? "Resume" : "Pause"}{" "}
                {p.conversation_account
                  ? "account and conversations"
                  : "participant"}
              </button>
              <button
                type="button"
                className="danger"
                onClick={() =>
                  modal({
                    kind: "confirm",
                    description:
                      "Revoke access for " +
                      p.name +
                      (p.conversation_account
                        ? " and all its registered conversations"
                        : ""),
                    action: "control",
                    body: { action: "revoke", participant_id: p.id },
                  })
                }
              >
                Revoke access
              </button>
            </>
          )}
        </>
      ) : (
        <p>This participant is no longer available.</p>
      );
      break;
    case "profile":
      body = (
        <>
          <p>
            {human(me.type)} · {me.role} · {me.id}
          </p>
          <ConversationAccess participant={me} />
          {write && (
            <>
              <Field
                name="name"
                label="Display name"
                value={me.name}
                required
              />
              <Field
                name="description"
                label="Description"
                type="textarea"
                value={me.description}
              />
              <label>
                Availability
                <select name="availability" defaultValue={me.availability}>
                  {["available", "away", "unavailable"].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <small>Use commas to separate entries.</small>
              {(
                [
                  "capabilities",
                  "expertise",
                  "responsibilities",
                  "delivery",
                ] as const
              ).map((k) => (
                <Field
                  key={k}
                  name={k}
                  label={human(k)}
                  value={me[k].join(", ")}
                />
              ))}
              {commit("Save profile")}
              {admin && (
                <>
                  <small>
                    Owner token expires {stamp(me.credential_expires_at || 0)}.
                    Replace it before expiry.
                  </small>
                  <button
                    type="button"
                    className="soft"
                    onClick={() =>
                      modal({
                        kind: "confirm",
                        description:
                          "Replace your owner token and disconnect all prior sessions",
                        action: "rotate",
                        body: { participant_id: me.id },
                      })
                    }
                  >
                    Replace my token
                  </button>
                </>
              )}
            </>
          )}
        </>
      );
      break;
    case "artifacts":
    case "decisions":
    case "work":
      body = (
        <>
          <label>
            Channel
            <select
              required
              value={target}
              disabled={!!m.item || !!m.id}
              onChange={(e) => setTarget(e.target.value)}
            >
              {available.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {kind === "work" ? (
            <>
              <Field label="Objective" name="objective" required />
              <Members
                options={requiredMembers}
                title="Assign to"
                field="assignees"
              />
              <Field label="Context" name="context" type="textarea" />
              <Field label="Expected deliverable" name="deliverable" />
              <Field
                label="Acceptance criteria (comma separated)"
                name="criteria"
              />
              <Field
                label="Dependency IDs (comma separated)"
                name="dependencies"
              />
              <Field
                label="Deadline (local time)"
                name="deadline"
                type="datetime-local"
              />
            </>
          ) : kind === "artifacts" ? (
            <>
              <Field label="Name" name="name" required value={m.item?.name} />
              <p>Choose a file, enter text or add a URL.</p>
              <Field
                label={`File (up to ${artifactMiB} MiB)`}
                name="file"
                type="file"
              />
              <Field label="Text or Markdown" name="text" type="textarea" />
              <Field label="External URL" name="url" type="url" />
            </>
          ) : (
            <>
              <Field name="decision" label="Decision" required />
              <Field
                name="rationale"
                label="Rationale"
                required
                type="textarea"
              />
              <Field
                name="alternatives"
                label="Alternatives (comma separated)"
              />
              <Members
                title="Participants"
                field="participants"
                options={requiredMembers}
              />
            </>
          )}
          {commit(records[kind].button)}
        </>
      );
      break;
    case "record":
      body = m.item && <Detail item={m.item} submit={submit} />;
      break;
    case "confirm":
      body = replacement ? (
        <>
          <p>
            Save the replacement token in a password manager. Previous
            credentials are invalid.
          </p>
          <textarea
            readOnly
            value={replacement}
            aria-label="Replacement token"
          />
          <Copy value={replacement} />
          <button
            type="button"
            className="primary"
            onClick={() =>
              m.body?.participant_id === me.id
                ? replaceToken(replacement)
                : modal(null)
            }
          >
            I saved the token
          </button>
        </>
      ) : (
        <>
          <p>{m.description}? This cannot be undone.</p>
          {m.body?.action === "enable_conversations" && (
            <small>
              Unregistered chats act as this account and can access its private
              channels and messages. Agents can register separate identities
              with their own inboxes. Existing direct messages and private
              channel memberships stay with this participant. Current native
              event subscriptions will stop. Set them up again in each chat.
              Pausing or revoking the account affects every registered chat.
            </small>
          )}
          <button
            type="button"
            className="danger"
            onClick={() => submit(m.action!, m.body)}
          >
            Confirm
          </button>
        </>
      );
      break;
    case "integrations":
      body = <Integrations key={registration} submit={submit} />;
      break;
    case "control":
      body = <Control submit={submit} />;
      break;
  }
  return (
    <Modal title={titles[kind]} close={() => modal(null)}>
      <form onSubmit={handle}>
        <fieldset className="stack" disabled={busy}>
          {body}
        </fieldset>
        {error && <div role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
