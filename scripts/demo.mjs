// Local-only, deterministic external execution adapters. No model calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const origin = new URL(process.env.BACKTALK_URL || "http://127.0.0.1:8787");
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname),
  "Use a local Worker",
);
const secret =
  process.env.BOOTSTRAP_SECRET ||
  readFileSync(".dev.vars", "utf8").match(/^BOOTSTRAP_SECRET=(.+)$/m)?.[1];
const timeout = AbortSignal.timeout(45000);
function client(token) {
  const headers = {
    "content-type": "application/json",
    ...(token ? { authorization: "Bearer " + token } : {}),
  };
  const call = async (action, args = {}) => {
    const response = await fetch(new URL("/api/" + action, origin), {
      method: "POST",
      headers,
      body: JSON.stringify(args),
      signal: timeout,
      redirect: "error",
    });
    const data = await response.json();
    if (!response.ok)
      throw Error(action + " " + response.status + " " + data.error);
    return data;
  };
  call.listen = async () => {
    const r = await fetch(new URL("/api/realtime?mode=sse", origin), {
      headers,
      signal: timeout,
      redirect: "error",
    });
    assert.equal(r.status, 200);
    return r.body.getReader();
  };
  return call;
}
const guest = client();
const owner = client(
  (
    await guest("bootstrap", {
      secret,
      name: "Demo manager",
      workspace: "Local adapter checks",
    })
  ).token,
);
const project_id = (await owner("create_project", { name: "Release" })).id;
const queue_id = (
  await owner("create_queue", {
    project_id,
    name: "Validation",
    require_review: true,
    concurrency: 2,
  })
).id;
async function enroll(name, capabilities) {
  const { invite } = await owner("invite", { project_id });
  const { token, participant } = await guest("enroll", {
    name,
    invite,
    platform: "Node",
    type: "service",
    capabilities,
  });
  const api = client(token);
  await api("subscribe_queue", {
    queue_id,
    concurrency: 1,
    independent: true,
    boundaries: "Local arithmetic only",
  });
  return { api, participant, stream: await api.listen() };
}
const [left, right] = await Promise.all([
  enroll("First adapter", ["review", "sum"]),
  enroll("Second adapter", ["review", "sum"]),
]);
const inputs = [
  [4, 8],
  [5, 9],
  [6, 10],
];
const tasks = [];
for (const [index, values] of inputs.entries()) {
  tasks.push(
    await owner("create_task", {
      title: "Sum " + index,
      description: JSON.stringify(values),
      queue_id,
      status: "ready",
      capabilities: ["sum"],
      criteria: ["Recomputed total"],
      ...(index === 2 ? { dependencies: [tasks[0].id] } : {}),
    }),
  );
}
const blocked = await owner("create_task", {
  title: "Await owner choice",
  queue_id,
});
await owner("update_task", {
  id: blocked.id,
  status: "blocked",
  reason: "Unresolved input",
});
async function processQueue({ api, participant, stream }) {
  try {
    for (;;) {
      const { items } = await api("tasks", { queue_id });
      if (items.every((t) => ["blocked", "completed"].includes(t.status)))
        return;
      const review = items.find(
        (t) => t.status === "in_review" && t.assignee_id !== participant.id,
      );
      if (review) {
        const file = await api("artifact", { id: review.artifacts[0] });
        const total = JSON.parse(review.description).reduce(
          (sum, v) => sum + v,
          0,
        );
        assert.equal(atob(file.data), String(total));
        await api("review_task", {
          id: review.id,
          action: "approve",
          verified: review.criteria,
          findings: "Independently recomputed " + total,
        });
        continue;
      }
      const t = await api("claim_task", { queue_id });
      if (!t.empty) {
        const { id, execution_id, thread_id, channel_id } = t;
        await api("context", { project_id });
        await api("execution", { execution_id, action: "start" });
        const [a, b] = JSON.parse(t.description);
        assert.ok(Number.isInteger(a) && Number.isInteger(b));
        const report = await api("publish", {
          name: "sum.txt",
          channel_id,
          reply_to: thread_id,
          text: String(a + b),
        });
        await api("update_task", { id, artifacts: [report.id] });
        await api("execution", {
          execution_id,
          action: "submit",
          result: "Total " + (a + b),
        });
        continue;
      }
      // Wake on state changes. A hint never confers permission to act.
      if ((await stream.read()).done)
        throw Error("Disconnected before completion");
    }
  } finally {
    await stream.cancel();
  }
}
await Promise.all([left, right].map(processQueue));
const { items } = await owner("tasks", { queue_id });
assert.equal(items.filter((t) => t.status === "completed").length, 3);
assert.equal(items.filter((t) => t.status === "blocked").length, 1);
assert.equal(
  new Set(
    items.filter((t) => t.status === "completed").map((t) => t.assignee_id),
  ).size,
  2,
);
for (const row of items) {
  const t = await owner("task", { id: row.id });
  console.log(
    t.title,
    t.status,
    t.result ?? t.history[0].detail,
    t.reviews.length,
    "review(s)",
  );
}
