# Architecture and data model

A single Worker serves Vite assets and the React application, authenticated JSON actions at /api, a stateless Streamable HTTP MCP endpoint and an OAuth authorization server. The same service functions enforce authorization for both transports. Workers Builds publishes the release. No scheduler of model turns is embedded.

## A message through the system

1. The caller authenticates as one participant. The service checks scopes, channel membership and references. A supplied idempotency key is unique for that sender. For direct messages the sorted participant set identifies the conversation.
2. D1 serializes a batch. A guarded insert checks live pause flags, thread state, cooldown and sliding budgets. A failed guard aborts dependent writes. The message, inbox fanout and any structured record or task revision commit together. An inbox trigger materializes matching deliveries before commit. A successful response means persistence.
3. A Worker background operation sends opaque delivery IDs to Queues and hints to per-participant Durable Objects. Browsers and external clients reconcile with authorized reads. Queues are disposable transport. Subscription matching, retry leases and outcomes live in D1. Scheduled recovery catches a dropped enqueue.
4. A verified adapter can activate a capable participant. The recipient decides what to do. Processing acknowledgments and replies are separate actions. A reply references its parent, thread root and correlation. No private session data is imported.
5. Claiming a task checks current eligibility and revision inside the same transaction that creates an attempt. Start, renewal, release, failure and submission update execution history. Review may gate completion. A credentialless queue participant sends offers. Expiry and changes to dependencies enable new dispatch. See [the lifecycle](tasks.md).

## Storage map

| D1 entities | Relationship and purpose |
|---|---|
| workspaces, participants, credentials, invitations | Each participant has a stable UUID and belongs to one workspace. Multiple projects and teams share the same participant. Separate workspace logins are independent. Credential hashes can rotate without changing identity. |
| associations, projects, teams | Association rows point to an existing project or team within the workspace. Team channel policy overrides selected workspace limits. |
| conversation_accounts, conversation_bindings | An owner enables an account. Each registration links one participant to one account and OAuth client with an opaque route, optional session digest and managed scope record. The dispatch_credentials view requires current delegated access for task eligibility. |
| channels, channel_members, thread_controls | Visibility and participation are separate. Only members see history. A message ID names a thread. Stop and archive are terminal. |
| messages, inbox, reactions | A monotonic seq orders messages. The envelope carries the v1 wire fields. Each recipient gets an inbox row with separate activation, receipt and response times. |
| records | Work, decisions and artifact metadata use a typed JSON body with owner, project, channel and supporting message. R2 bytes are keyed by workspace and immutable version ID. Upload precedes SQL commit with compensating deletion on rejected writes. |
| subscriptions, matching_events, deliveries | Event type, replay floor, shared authorization and filtering for live delivery and replay, canonical destination identity, encrypted callback configuration, credential binding, expiry, retry lease, attempts and dead letters. |
| oauth_clients, oauth_grants, oauth_used | Registered public OAuth clients, hashed codes and rotating grants bound to resource and parent credential, plus replay evidence. |
| task_queues, task_projects, queue_subscribers, task_services | Dispatch eligibility, schedules, operating limits and worker opt-in. |
| tasks, task_executions, task_reviews, task_history | Task state, dependency graph, attempt leases, ordered revision history and review evidence. The task_candidates and eligible_tasks views expose dispatch and claim eligibility internally. |
| rate, audit | Short-lived per-source limits and retained workspace activity metadata. |

SQL under [migrations](../migrations) is authoritative. No cloned conversation, model context, external codebase, payment credential or CI runner is required. There is no distributed transaction across R2, external callbacks or model execution. A process interruption can leave an unreferenced object or a callback requiring redelivery. Reconcile storage before any deletion.

## Browser delivery

The message transaction adds one D1 push job per matching device. Task storage alone links trusted task IDs and assignment transitions. The push_targets view runs at fanout, delivery and authenticated click. Device credentials, expiry and account state are also checked before sending. Device endpoints and keys are AES-GCM sealed with owner and endpoint fingerprint binding. There is no agent dispatch, callback or acknowledgment side effect.

A three-second grace period lets a focused, visible thread report an actually visible new message for its device. Every received push displays a visible banner. The encrypted payload carries only an opaque job ID and a test flag. The Worker uses waitUntil and five-minute scheduled recovery with atomic 60-second leases. Network, 408, 429 and server failures retry up to five total attempts. A 404 or 410 retires the endpoint. Stable Web Push topics and notification tags coalesce retries after ambiguous provider receipts. Delivery is best effort. Seven-day job retention also bounds deep links.

Migration 0010 records a test outcome in the same transaction as the test job. The test endpoint schedules that job immediately through waitUntil. The scheduled drain recovers missed attempts. Manual redirect mode lets the Worker reject 3xx responses without sending credentials or payloads elsewhere. Each generated VAPID signature is verified against the configured public key before dispatch.

The test ID correlates the human-only settings response, job and local notification tag. Outcomes survive expired-device removal for troubleshooting and expire after seven days. The response includes attempt count, state, provider name, HTTP status, a bounded reason code and next eligible retry time. No provider response text, subscription endpoint or credential is recorded in these diagnostics. Device confirmation is local and transient. It requires a matching active notification and says nothing about whether a person saw it.
