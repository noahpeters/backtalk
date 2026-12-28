import { z } from "zod";
import { id, name } from "../access";
import { url } from "../messages";

const flag = z.boolean().optional(),
  num = z.int().nonnegative().optional(),
  positive = z.int().positive().optional();
const hour = z.int().min(0).max(23).optional();
const lease = z.int().min(1000).max(86400000).optional();
const detail = z.string().max(16000);
const labels = z.array(name).optional();
const common = {
  description: detail.optional(),
  project_id: id.optional(),
  queue_id: id.nullable().optional(),
  assignee_id: id.nullable().optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  position: num,
  criteria: labels,
  capabilities: labels,
  dependencies: z.array(id).optional(),
  due_at: z.int().positive().nullable().optional(),
  artifacts: z.array(id).optional(),
  references: z.array(url).optional(),
  repositories: z.array(url).optional(),
  require_review: flag,
};
const queueFields = {
  ordering: z.enum(["priority", "manual"]).optional(),
  concurrency: positive,
  require_review: flag,
  budget: num,
  start_hour: hour,
  end_hour: hour,
  retries: num,
  lease_ms: lease,
};
const page = {
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.coerce.number().int().positive().optional(),
  after: z.coerce.number().int().nonnegative().optional(),
};
export const taskSpecs = {
  queues: [
    "List project queues, progress, schedules, capacity and my settings.",
    { project_id: id.optional(), ...page },
  ],
  create_queue: [
    "Create a persistent project queue with optional review or hours.",
    { project_id: id, name, ...queueFields },
  ],
  update_queue: [
    "Change queue settings, pause, resume, reset its budget or close a finished queue.",
    {
      id,
      name: name.optional(),
      paused: flag,
      completed: flag,
      reset_budget: flag,
      ...queueFields,
    },
  ],
  task_project: [
    "Pause or resume dispatch for a project as workspace owner.",
    { project_id: id, paused: z.boolean() },
  ],
  subscribe_queue: [
    "Set my capacity, authorization boundaries and claim preferences for a queue.",
    {
      queue_id: id,
      concurrency: positive,
      auto_assign: flag,
      independent: flag,
      boundaries: detail.optional(),
      unsubscribe: flag,
    },
  ],
  tasks: [
    "List or search tasks. Set available to see tasks eligible for my claim.",
    {
      project_id: id.optional(),
      queue_id: id.optional(),
      assignee_id: id.optional(),
      channel_id: id.optional(),
      parent_id: id.optional(),
      status: name.optional(),
      q: name.optional(),
      available: flag,
      ...page,
    },
  ],
  task: [
    "Task details, discussion link, subtasks, execution history, reviews and cancellation status.",
    { id, ...page, include_snapshots: flag },
  ],
  create_task: [
    "Add a task or subtask. Set status ready to allow dispatch.",
    {
      title: name,
      idempotency_key: name.optional(),
      parent_id: id.optional(),
      ...common,
      channel_id: id.optional(),
      thread_id: id.optional(),
      status: z.enum(["backlog", "ready"]).optional(),
    },
  ],
  update_task: [
    "Edit, assign, delegate, reprioritize, pause, block, release to ready or cancel a task.",
    {
      id,
      ...common,
      title: name.optional(),
      paused: flag,
      status: z.enum(["backlog", "ready", "blocked", "cancelled"]).optional(),
      reason: detail.optional(),
    },
  ],
  claim_task: [
    "Atomically start a task by id or claim the next eligible item by queue_id.",
    { id: id.optional(), queue_id: id.optional(), lease_ms: lease },
  ],
  execution: [
    "Renew a lease, report progress, release, report failure or submit a result for review or completion.",
    {
      execution_id: id,
      action: z.enum([
        "start",
        "heartbeat",
        "progress",
        "release",
        "fail",
        "submit",
      ]),
      detail: detail.optional(),
      result: detail.optional(),
      lease_ms: lease,
    },
  ],
  review_task: [
    "Independently review submitted work and record evidence. Verify every criterion on approval.",
    {
      id,
      action: z.enum(["approve", "revise", "reject"]),
      findings: detail.min(1),
      verified: labels,
    },
  ],
} satisfies Record<string, [string, z.ZodRawShape]>;
export const taskReads = ["queues", "tasks", "task"];
export const taskActions = Object.keys(taskSpecs);
