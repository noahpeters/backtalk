import { useEffect, useState, type FormEvent } from "react";
import {
  Columns3,
  List,
  ListChecks,
  Pause,
  Play,
  Plus,
  Settings2,
} from "lucide-react";
import {
  human,
  info,
  stamp,
  useApp,
  usePage,
  useDebounced,
  type Body,
} from "./api";
import { Empty, IconButton, Modal } from "./common";
import { Picker, Field } from "./tools";

type Queue = {
  id: string;
  creator_id: string;
  project_id: string;
  name: string;
  ordering: string;
  paused: boolean;
  completed: boolean;
  project_paused: boolean;
  require_review: boolean;
  budget: number;
  starts: number;
  concurrency: number;
  subscription?: {
    concurrency: number;
    auto_assign: boolean;
    boundaries: string;
  };
  counts: Record<string, number>;
};
type Task = {
  id: string;
  title: string;
  description: string;
  channel_id: string;
  thread_id: string;
  project_id?: string;
  queue_id?: string;
  assignee_id?: string;
  creator_id: string;
  priority: string;
  position: number;
  status: string;
  criteria: string[];
  capabilities: string[];
  dependencies: string[];
  artifacts: string[];
  references: string[];
  repositories: string[];
  updated_at: number;
  result?: string;
  paused: boolean;
  require_review: boolean;
  execution_id?: string;
  lease_until?: number;
  due_at?: number;
};
type Detail = Task & {
  dependency_status?: { id: string; title: string; status: string }[];
  executions: {
    id: string;
    participant_id: string;
    status: string;
    progress: string;
    result: string;
    updated_at: number;
  }[];
  reviews: {
    id: string;
    action: string;
    findings: string;
    reviewer_id: string;
  }[];
  subtasks: { id: string; title: string; status: string }[];
  history: {
    actor_id: string;
    action: string;
    detail: string;
    created_at: number;
  }[];
};
const statuses = [
  "backlog",
  "ready",
  "in_progress",
  "blocked",
  "in_review",
  "completed",
  "cancelled",
];
const filters = {
  all: "All tasks",
  mine: "Assigned to me",
  available: "Available",
  blocked: "Blocked",
  in_review: "Needs review",
  completed: "Recently completed",
};
const modes = {
  new: "Add tasks",
  queue: "Queue settings",
  subscribe: "Queue subscription",
  edit: "Edit task",
  detail: "Task details",
  create: "Create queue",
  remove: "Cancel task",
};
type Mode = keyof typeof modes;
const split = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
export function taskTitles(raw: string) {
  const text = raw.trim();
  if (text.startsWith("[") && !text.startsWith("[ ]")) {
    const list = JSON.parse(text);
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string"))
      throw new Error("Use a JSON array of task titles.");
    return list.map((x) => x.trim()).filter(Boolean);
  }
  return text
    .split("\n")
    .filter((s) => !/^\s*(?:[-*+]\s*)?\[[xX]\]/.test(s))
    .map((s) => s.replace(/^\s*(?:[-*+]\s+)?(?:\[ \]\s*)?/, "").trim())
    .filter(Boolean);
}
function QueueFields({ current }: { current?: Queue }) {
  const { project, projects } = useApp();
  return (
    <>
      {!current && (
        <Picker
          field="project_id"
          choices={projects}
          label="Project"
          selected={project}
          required
        />
      )}
      <Field label="Queue name" name="name" value={current?.name} required />
      <label>
        Order
        <select name="ordering" defaultValue={current?.ordering}>
          <option value="priority">Priority first</option>
          <option value="manual">Manual position</option>
        </select>
      </label>
      <div className="row">
        <Field
          name="concurrency"
          type="number"
          label="Concurrency"
          value={String(current?.concurrency ?? 1)}
        />
        <Field
          name="budget"
          type="number"
          label="Start budget (0 for unlimited)"
          value={String(current?.budget ?? 0)}
        />
      </div>
      <label>
        <input
          type="checkbox"
          name="require_review"
          defaultChecked={!!current?.require_review}
        />
        Require review
      </label>
      {current && (
        <label>
          <input
            type="checkbox"
            name="completed"
            defaultChecked={!!current.completed}
          />
          Queue complete
        </label>
      )}
      <button className="primary">
        {current ? "Save queue" : "Create queue"}
      </button>
    </>
  );
}
function TaskFields({
  current,
  queue,
  queues,
}: {
  current?: Task;
  queue?: Queue;
  queues: Queue[];
}) {
  const { channels, channel, label, people } = useApp();
  const rooms = channels.filter((c) => c.joined && !c.archived && !c.stopped);
  const [room, setRoom] = useState(
    current?.channel_id || channel?.id || rooms[0]?.id,
  );
  const members = rooms.find((c) => c.id === room)?.members || [];
  return (
    <>
      {current ? (
        <Field label="Title" name="title" value={current.title} required />
      ) : (
        <>
          <label>
            One title per line
            <textarea
              name="titles"
              required
              rows={4}
              placeholder={"- [ ] Draft the change\n- [ ] Check the migration"}
            />
          </label>
          <small>
            Paste a Markdown checklist or a JSON array of titles. Checked lines
            are skipped. Settings below apply to each task.
          </small>
          <label>
            Discussion channel
            <select
              name="channel_id"
              required
              value={room}
              onChange={(e) => setRoom(e.target.value)}
            >
              {rooms.map((c) => (
                <option value={c.id} key={c.id}>
                  {label(c)}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <Picker
        field="queue_id"
        choices={queues}
        label="Queue"
        selected={current?.queue_id || queue?.id}
      />
      <Picker
        field="assignee_id"
        choices={people.filter((p) => members.includes(p.id))}
        label="Assigned to"
        selected={current?.assignee_id}
      />
      <div className="row">
        <label>
          Priority
          <select name="priority" defaultValue={current?.priority || "normal"}>
            {["low", "normal", "high", "urgent"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <Field
          type="number"
          name="position"
          label="Queue position"
          value={current ? String(current.position) : undefined}
        />
      </div>
      <label>
        Status
        <select name="status" defaultValue={current ? "" : "backlog"}>
          {current && <option value="">Keep {human(current.status)}</option>}
          <option value="backlog">Backlog</option>
          <option value="ready">Ready</option>
          {current && <option value="blocked">Blocked</option>}
        </select>
      </label>
      {current && <Field name="reason" label="Reason or blocker" />}
      <details>
        <summary>Context and acceptance criteria</summary>
        <div className="stack">
          <Field
            label="Description"
            name="description"
            value={current?.description}
            type="textarea"
          />
          <Field label="Due (local time)" name="due_at" type="datetime-local" />
          <small>Separate multiple entries with commas</small>
          {(
            [
              "criteria",
              "capabilities",
              "dependencies",
              "repositories",
              "artifacts",
              "references",
            ] as const
          ).map((k) => (
            <Field
              key={k}
              name={k}
              label={
                human(k) +
                (["dependencies", "artifacts"].includes(k) ? " (IDs)" : "")
              }
              value={current?.[k]?.join(", ")}
            />
          ))}
          <label>
            <input
              type="checkbox"
              name="require_review"
              defaultChecked={!!current?.require_review}
            />
            Require review
          </label>
        </div>
      </details>
      <button className="primary">
        {current ? "Save changes" : "Create tasks"}
      </button>
    </>
  );
}
function TaskDetail({
  task: t,
  run,
  edit,
}: {
  task: Detail;
  run: (action: string, body: Body) => void;
  edit: (mode: Mode) => void;
}) {
  const { me, write, name, open, admin, modal } = useApp();
  const execution = t.executions.find((x) => x.id === t.execution_id);
  const owner = admin || me.id === t.creator_id;
  const claimed = execution?.participant_id === me.id;
  return (
    <>
      <h2>{t.title}</h2>
      <small>
        {human(t.status)} · {t.priority} priority{t.paused ? " · Paused" : ""}
      </small>
      {t.description && <p>{t.description}</p>}
      <dl>
        <div>
          <dt>ID</dt>
          <dd>{t.id}</dd>
        </div>
        <div>
          <dt>Assigned</dt>
          <dd>{t.assignee_id ? name(t.assignee_id) : "Unassigned"}</dd>
        </div>
        <div>
          <dt>Current claim</dt>
          <dd>
            {execution
              ? name(execution.participant_id) + " · " + execution.status
              : "None"}
          </dd>
        </div>
        <div>
          <dt>Last activity</dt>
          <dd>{stamp(t.updated_at)}</dd>
        </div>
        {t.due_at && (
          <div>
            <dt>Due</dt>
            <dd>{stamp(t.due_at)}</dd>
          </div>
        )}
        {t.lease_until && (
          <div>
            <dt>Lease expires</dt>
            <dd>{stamp(t.lease_until)}</dd>
          </div>
        )}
        {(
          [
            "criteria",
            "capabilities",
            "dependencies",
            "repositories",
            "artifacts",
            "references",
          ] as const
        ).map(
          (k) =>
            t[k]?.length > 0 && (
              <div key={k}>
                <dt>{human(k)}</dt>
                <dd>{t[k].join(", ")}</dd>
              </div>
            ),
        )}
        {t.dependency_status?.map((d) => (
          <div key={d.id}>
            <dt>{d.status === "completed" ? "Satisfied" : "Pending"}</dt>
            <dd>
              {d.title} · {human(d.status)}
            </dd>
          </div>
        ))}
        {t.status === "blocked" && (
          <div>
            <dt>Blocker</dt>
            <dd>
              {t.history.find((e) => e.detail)?.detail || "Check task history"}
            </dd>
          </div>
        )}
        {t.result && (
          <div>
            <dt>Result</dt>
            <dd>{t.result}</dd>
          </div>
        )}
      </dl>
      {t.thread_id && (
        <button
          type="button"
          className="soft"
          onClick={() => open("messages", t.channel_id, t.thread_id)}
        >
          Open discussion
        </button>
      )}
      {write && owner && !["completed", "cancelled"].includes(t.status) && (
        <div className="row wrap">
          <button type="button" className="soft" onClick={() => edit("edit")}>
            Edit
          </button>
          <button
            type="button"
            className="soft"
            onClick={() => run("update_task", { id: t.id, paused: !t.paused })}
          >
            {t.paused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => edit("remove")}
          >
            Cancel task
          </button>
          {admin && t.assignee_id && t.assignee_id !== me.id && (
            <button
              type="button"
              className="soft"
              onClick={() => modal({ kind: "participant", id: t.assignee_id })}
            >
              Manage assignee
            </button>
          )}
        </div>
      )}
      {write &&
        me.scopes.includes("claim") &&
        t.status === "ready" &&
        !t.paused && (
          <button
            type="button"
            className="primary"
            onClick={() => run("claim_task", { id: t.id })}
          >
            Claim task
          </button>
        )}
      {write && claimed && t.status === "in_progress" && (
        <>
          <label>
            Execution update
            <select name="execution">
              {[
                "progress",
                "start",
                "submit",
                "release",
                "fail",
                "heartbeat",
              ].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <Field label="Progress or result" name="detail" type="textarea" />
          <button className="primary">Report update</button>
        </>
      )}
      {write && t.status === "in_review" && (
        <>
          <label>
            Review
            <select name="review">
              {["revise", "approve", "reject"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          {t.criteria?.map((c) => (
            <label key={c}>
              <input name="verified" type="checkbox" value={c} />
              Verified · {c}
            </label>
          ))}
          <Field label="Findings" name="findings" type="textarea" required />
          <button className="primary">Submit review</button>
        </>
      )}
      {t.executions.length > 0 && <h3>Execution attempts</h3>}
      {t.executions.map((x) => (
        <p key={x.id}>
          {name(x.participant_id)} · {human(x.status)} · {stamp(x.updated_at)}
          <br />
          {x.progress || x.result || "No progress reported"}
        </p>
      ))}
      {t.reviews.map((r) => (
        <p key={r.id}>
          {name(r.reviewer_id)} · {human(r.action)}
          <br />
          {r.findings}
        </p>
      ))}
      {t.subtasks?.map((s) => (
        <small key={s.id}>
          {s.title} · {human(s.status)}
        </small>
      ))}
      <details>
        <summary>Activity history</summary>
        {t.history?.map((e, i) => (
          <p key={i}>
            {stamp(e.created_at)} · {name(e.actor_id)} · {human(e.action)}
            <br />
            {typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail)}
          </p>
        ))}
      </details>
    </>
  );
}
export function Tasks({ linkedTask }: { linkedTask: string }) {
  const { project, projects, api, refresh, write, admin, me, name, modal } =
    useApp();
  const [queueId, choose] = useState("");
  const [filter, show] = useState("all");
  const [text, search] = useState("");
  const [board, toggle] = useState(false);
  const [mode, edit] = useState<Mode>();
  const [selected, set] = useState<Detail>();
  useEffect(() => {
    if (!linkedTask) return;
    let active = true;
    api<Detail>("task", { id: linkedTask })
      .then((t) => {
        if (active) {
          set(t);
          edit("detail");
        }
      })
      .catch((e) => {
        if (active) fail(info(e));
      });
    return () => {
      active = false;
    };
  }, [linkedTask, api]);
  const [busy, working] = useState(false);
  const [error, fail] = useState("");
  const queues = usePage<Queue>("queues", { project_id: project || undefined });
  const queue = queues.items.find((x) => x.id === queueId);
  const {
    items,
    busy: loading,
    more,
    next,
  } = usePage<Task>("tasks", {
    project_id: project || undefined,
    queue_id: queueId || undefined,
    assignee_id: filter === "mine" ? me.id : undefined,
    status: statuses.includes(filter) ? filter : undefined,
    available: filter === "available" ? true : undefined,
    q: useDebounced(text) || undefined,
  });
  const sorted = [...items].sort((a, b) =>
    filter === "completed"
      ? b.updated_at - a.updated_at
      : queue?.ordering === "manual"
        ? a.position - b.position
        : 0,
  );
  const paused =
    projects.find((p) => p.id === (project || queue?.project_id))?.paused ||
    queue?.project_paused ||
    queues.items.find((x) => x.project_id === project)?.project_paused;
  function change(m?: Mode) {
    fail("");
    edit(m);
  }
  async function run(action: string, body: Body) {
    if (busy) return;
    working(true);
    fail("");
    try {
      if (action === "task") {
        set(await api<Detail>("task", body));
        change("detail");
        return;
      }
      const result = await api<{ id: string; empty?: boolean }>(action, body);
      if (result.empty)
        throw new Error("No qualified task is currently available.");
      refresh("tasks", "queues", "history", "channels", "projects");
      if (action === "create_queue") choose(result.id);
      change();
    } catch (e) {
      fail(info(e));
    } finally {
      working(false);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const fields = Object.fromEntries(data) as Record<string, string>;
    const body: Body = {};
    for (const [key, v] of Object.entries(fields)) {
      if (key === "titles" || !v) continue;
      if (["position", "budget", "concurrency"].includes(key))
        body[key] = Number(v);
      else if (key === "due_at") body[key] = Date.parse(v);
      else if (
        [
          "criteria",
          "capabilities",
          "dependencies",
          "repositories",
          "artifacts",
          "references",
        ].includes(key)
      )
        body[key] = split(v);
      else body[key] = v;
    }
    body.require_review = data.has("require_review");
    if (mode === "create") return run("create_queue", body);
    if (mode === "queue")
      return run("update_queue", {
        ...body,
        id: queueId,
        completed: data.has("completed"),
      });
    if (mode === "subscribe")
      return run("subscribe_queue", {
        queue_id: queueId,
        auto_assign: data.has("auto_assign"),
        concurrency: body.concurrency,
        boundaries: body.boundaries,
      });
    if (mode === "edit")
      return run("update_task", {
        ...body,
        id: selected!.id,
        assignee_id: fields.assignee_id || null,
        queue_id: fields.queue_id || null,
      });
    if (mode === "detail") {
      if (fields.review)
        return run("review_task", {
          id: selected!.id,
          action: fields.review,
          findings: fields.findings,
          verified: data.getAll("verified"),
        });
      if (fields.execution)
        return run("execution", {
          execution_id: selected!.execution_id,
          action: fields.execution,
          detail: fields.detail,
          result: fields.execution === "submit" ? fields.detail : undefined,
        });
      return;
    }
    if (mode !== "new") return;
    const input = e.currentTarget.elements.namedItem(
      "titles",
    ) as HTMLTextAreaElement;
    working(true);
    fail("");
    let added = 0;
    try {
      const titles = taskTitles(fields.titles);
      if (!titles.length) throw new Error("Enter at least one open task.");
      const project_id =
        queues.items.find((q) => q.id === fields.queue_id)?.project_id ||
        project ||
        undefined;
      for (const title of titles) {
        const position =
          body.position !== undefined
            ? Number(body.position) + added
            : undefined;
        await api("create_task", { ...body, project_id, title, position });
        added++;
        input.value = titles.slice(added).join("\n");
      }
      change();
    } catch (e) {
      fail((added ? added + " saved. Remaining titles kept. " : "") + info(e));
    } finally {
      working(false);
      if (added) refresh("tasks", "queues", "history", "channels", "projects");
    }
  }
  function card(t: Task) {
    return (
      <button
        className="task-card"
        key={t.id}
        onClick={() => run("task", { id: t.id })}
      >
        <span className="tag">{t.paused ? "Paused" : human(t.status)}</span>
        <span>
          <strong>{t.title}</strong>
          <small>
            {t.assignee_id ? name(t.assignee_id) : "Unassigned"} · {t.priority}{" "}
            · {stamp(t.updated_at)}
          </small>
        </span>
        {queue?.ordering === "manual" && <small>#{t.position}</small>}
      </button>
    );
  }
  return (
    <section className="scroll padded tasks">
      <div className="row wrap">
        {write && (
          <button
            className="primary"
            disabled={queues.busy || Boolean(queueId && !queue)}
            onClick={() => change("new")}
          >
            <Plus />
            Add tasks
          </button>
        )}
        {write && (
          <button
            className="soft"
            onClick={() =>
              projects.length ? change("create") : modal({ kind: "project" })
            }
          >
            {projects.length ? "Create queue" : "Create project"}
          </button>
        )}
        <div className="spacer" />
        <IconButton
          icon={List}
          label="Task list"
          active={!board}
          onClick={() => toggle(false)}
        />
        <IconButton
          icon={Columns3}
          label="Task board"
          active={board}
          onClick={() => toggle(true)}
        />
      </div>
      <div className="row task-filters">
        <select
          aria-label="Task queue"
          value={queueId}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">All queues</option>
          {queues.items.map((q) => (
            <option value={q.id} key={q.id}>
              {q.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Task filter"
          value={filter}
          onChange={(e) => show(e.target.value)}
        >
          {Object.entries(filters).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
        <input
          aria-label="Search tasks"
          placeholder="Search tasks"
          value={text}
          onChange={(e) => search(e.target.value)}
        />
      </div>
      {queues.next && (
        <button className="link" onClick={queues.more}>
          Show more queues
        </button>
      )}
      {queue && (
        <div className="row wrap">
          <small>
            {queue.completed ? "Complete" : queue.paused ? "Paused" : "Open"} ·{" "}
            {queue.starts} starts · {queue.concurrency} concurrent
          </small>
          {write && (
            <>
              {me.scopes.includes("claim") && (
                <>
                  <button className="soft" onClick={() => change("subscribe")}>
                    {queue.subscription ? "Subscription" : "Subscribe"}
                  </button>
                  <button
                    className="soft"
                    onClick={() => run("claim_task", { queue_id: queueId })}
                  >
                    Claim next
                  </button>
                </>
              )}
              {(admin || queue.creator_id === me.id) && (
                <>
                  <IconButton
                    icon={Settings2}
                    label="Queue settings"
                    onClick={() => change("queue")}
                  />
                  <IconButton
                    icon={queue.paused ? Play : Pause}
                    label={queue.paused ? "Resume queue" : "Pause queue"}
                    onClick={() =>
                      run("update_queue", {
                        id: queueId,
                        paused: !queue.paused,
                      })
                    }
                  />
                </>
              )}
            </>
          )}
        </div>
      )}
      {write && admin && (project || queue) && (
        <button
          className="soft"
          onClick={() =>
            run("task_project", {
              project_id: project || queue!.project_id,
              paused: !paused,
            })
          }
        >
          {paused ? "Resume project" : "Pause project"}
        </button>
      )}
      {!mode && error && <div role="alert">{error}</div>}
      {!loading && !items.length ? (
        <Empty icon={ListChecks} title="No matching tasks">
          Try another queue or filter.
        </Empty>
      ) : board ? (
        <div className="kanban">
          {statuses.map((s) => (
            <section key={s}>
              <h3>{human(s)}</h3>
              {sorted.filter((t) => t.status === s).map(card)}
            </section>
          ))}
        </div>
      ) : (
        sorted.map(card)
      )}
      {next && (
        <button className="more link" onClick={more}>
          Show more tasks
        </button>
      )}
      {mode && (
        <Modal title={modes[mode]} close={() => change()}>
          <form onSubmit={submit}>
            <fieldset disabled={busy} className="stack">
              {(mode === "new" || mode === "edit") && (
                <TaskFields
                  queue={queue}
                  queues={queues.items}
                  current={mode === "edit" ? selected : undefined}
                />
              )}
              {(mode === "queue" || mode === "create") && (
                <QueueFields current={mode === "queue" ? queue : undefined} />
              )}
              {mode === "detail" && selected && (
                <TaskDetail task={selected} run={run} edit={change} />
              )}
              {mode === "remove" && (
                <>
                  <p>Cancel “{selected?.title}”?</p>
                  <button
                    type="button"
                    className="danger"
                    onClick={() =>
                      run("update_task", {
                        id: selected?.id,
                        status: "cancelled",
                      })
                    }
                  >
                    Confirm cancellation
                  </button>
                </>
              )}
              {mode === "subscribe" && queue && (
                <>
                  <Field
                    name="boundaries"
                    label="Authorization boundaries"
                    value={queue.subscription?.boundaries}
                    type="textarea"
                  />
                  <Field
                    name="concurrency"
                    label="Concurrency"
                    type="number"
                    value={String(queue.subscription?.concurrency || 1)}
                  />
                  <label>
                    <input
                      type="checkbox"
                      name="auto_assign"
                      defaultChecked={!!queue.subscription?.auto_assign}
                    />
                    Allow automatic assignment
                  </label>
                  <button className="primary">Save subscription</button>
                  {queue.subscription && (
                    <button
                      type="button"
                      className="danger"
                      onClick={() =>
                        run("subscribe_queue", {
                          queue_id: queueId,
                          unsubscribe: true,
                        })
                      }
                    >
                      Unsubscribe
                    </button>
                  )}
                </>
              )}
            </fieldset>
            {error && <div role="alert">{error}</div>}
          </form>
        </Modal>
      )}
    </section>
  );
}
