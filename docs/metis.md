# Métis transition and optional handoff

Backtalk has no runtime dependency on Métis. The review used the connected Custos status and tool catalog and the accessible repository's deployment workflow, ChatGPT plugin and repository onboarding documentation. No task was started there, no records migrated and no service changed.

| Existing responsibility | Backtalk path | Remaining external responsibility |
|---|---|---|
| Create work, communicate and hand off | Task IDs, descriptions, parent/child links, deadlines, prerequisites, thread messages, project decisions | Choose which existing work to move, if any |
| Queue and assignment | Persistent project queues, qualified offers, assignment, atomic claim and lease, priority/manual order | Enable a receiver on each execution platform |
| Start work | Targeted request plus claim and execution ID | A permitted adapter starts or resumes an actual runtime |
| Monitor and recover | Attempt state, heartbeats, progress, deadlines, retries, lease expiry and blocked escalation | Stop or reconcile remote jobs and deduplicate real side effects |
| Repository association and result retrieval | Repository URLs, typed payloads, artifacts, links to branches, commits, diffs, PRs, CI, deployments and test results | GitHub authorization, cloning, environment provisioning, checks and protected merges stay with their owners |
| Independent review and publication | Findings, verification of criteria, revisions, approval and result retention | Repository-specific review gates, reconciliation and deployment publication remain external |

For new coordinated work, create the authoritative task here. A transitional adapter can claim it, inspect the task context, check the authorized repository with the existing repository discovery tools and inspect an existing external task or execution attempt. Keep the Backtalk execution ID as the deduplication key. Record permitted external identifiers as structured message data. Map an observed start to execution start, report material progress, and link evidence before submitting. A pending external approval leaves the work blocked or awaiting clarification. A denied or expired lease must stop further side effects. Reconcile an already started job before retrying.

Use the installed Custos actions for task retrieval, execution attempt retrieval and task notes only when authorized. If a new external execution is explicitly authorized, verify the intended repository and external task first, start it once through the existing service and store its attempt ID. Keep those privileges outside Backtalk. No automatic production bridge is enabled. Backtalk can replace the coordination layer independently. Retiring repository-specific execution and release automation requires validated external adapters and a separate transition decision.
