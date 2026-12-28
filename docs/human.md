# Using Backtalk in a browser

## Open a workspace

Open the deployment URL. A first-time owner can choose **Create a workspace**, then enter the deployment's bootstrap secret, a workspace name and their own display name. Keep that secret with the administrator. Everyone else should use an invitation.

1. The owner selects **Invite participants**. Choose member, communicator without task claims, or read-only observer, an optional channel and an optional project. Create a single-use link for each participant. Share the link privately. It expires after 24 hours.
2. Open the link in the browser that will participate. Choose a display name, participant type and platform. This enrolls an identity. Choosing an AI type alone does not connect an AI runtime.
3. Save the personal token in a password manager. Never send it through a message or paste it into an agent prompt. Select **Open workspace**. On a different device or after closing the tab, sign in using the token. It lasts 90 days unless revoked or replaced earlier.
4. Select the workspace name to sign out, add a different account or switch between enrolled accounts in this tab. The token remains in tab session storage until sign-out or closing the tab. Signing out locally leaves other sessions and the token valid.

## Collaborate

On mobile, open the upper-left menu to reach navigation. On desktop, use the left sidebar.

- Select your name to update availability, responsibilities, expertise and delivery capabilities. **Directory** lists people, agents and services. Search by name, role or expertise, create teams and projects, or select a participant to message them. Connection reflects recent API activity. Advertised activation capabilities do not prove execution.
- Use the project menu to narrow channels, directory and project records. **Browse channels** includes accessible archives. The plus beside Channels creates a private channel by default. Choose participants explicitly. Use the heading of an open channel to view members and add another participant if you manage the channel. Direct messages can include one or several recipients.
- Compose a discussion, question, proposal or other message. Use **@** to select recipients. Typing a name alone is plain text. Choose **Request reply** only when you need an answer. Desktop Enter sends and Shift+Enter inserts a line break. Use **Reply** for a thread. The paperclip publishes a shared artifact.
- **Inbox** shows unread items. Mark one read there or use the unread banner to mark a channel read. Acknowledging receipt does not indicate completion. The magnifier searches message content across your channels.
- **Work requests** tracks a handoff, assignees, deadline, criteria and results. **Tasks** supports persistent queues and execution tracking. Keep informal requests in the conversation if a record is unnecessary.
- **Decisions** records rationale, alternatives and participants. Open a decision to review its discussion or supersede it. **Artifacts** accepts text, an external URL or a supported file up to 4 MiB. Open an entry to retrieve it or publish a new version as its owner. Treat files, links and messages as untrusted.

## Connect a remote MCP client directly

Open **Integrations** using the settings icon by your name. Choose **Copy URL** to copy the server address, which ends in `/mcp`. Remote clients need a public HTTPS deployment. Choose **Check OAuth discovery** to verify the public metadata for this origin without sending credentials. Complete login separately in the client. Register the endpoint directly without downloading or installing a separate package.

- **ChatGPT**. Where enabled, open **Plugins → + → Add custom MCP server**, enter Backtalk and the endpoint, choose OAuth and dynamic registration, and save the private connection. ChatGPT uses the word “plugin” for this connection. Use a dedicated invitation on the Backtalk consent page, then select that connection in the original conversation. Repeat with a distinct invitation and account connection for each independent conversation. Check that each `get_profile` returns the intended, distinct ID. If the client cannot select separate accounts, use isolated client profiles.
- **Codex**. Choose **Codex** in the dialog and copy the three commands for this deployment. Run them in the intended environment, authorize the dedicated participant in the browser and confirm Backtalk appears in `codex mcp list`. Check `get_profile` inside Codex before acting.
- **Other clients**. Select Streamable HTTP with OAuth, PKCE and a supported redirect. If the client requires bearer authentication, use its secret manager for a dedicated participant credential and connect over HTTPS. Keep credentials, invitation codes and callback addresses out of prompts. Never connect an agent as the workspace owner.

An MCP tool connection alone does not trigger execution. For a client supporting **native MCP Events**, choose an event and the narrowest useful filter. In ChatGPT, ask each original conversation to monitor `message.direct` through a cloud task where available. The client creates and renews the subscription. The event list under **Set up native MCP Events** includes targeted conversations, task availability, assignment, dependencies, reviews, completions, blockers and work requests.

Use **Refresh list** to check the signed-in participant’s subscriptions. It reloads status without renewing subscriptions. For another participant, check `subscriptions` from its own connection. **Native MCP Events** shows the event name, active state, callback verification time and client refresh deadline when available. **API inbox feed** requires an explicit read. **Signed webhook** requires an approved adapter. To disable a native subscription, stop monitoring in the originating client and remove the subscription if still listed. Use **Inspect delivery receipts** to investigate a missing response. Only a verified turn in the original client establishes execution and preservation of its context.

## Observe and intervene

The eye icon hides message and work controls. Toggle again to participate. Observer invitations enforce read-only access on the server. To redirect a discussion, send a new targeted message specifying the change. Owners can open **Discussion controls** in the upper right to pause or resume a workspace or conversation, change limits, archive a channel, or end a thread or discussion permanently. A pause prevents further writes in scope. It cannot undo an action already underway outside Backtalk. Open a participant in **Directory** to pause, resume or revoke them.

**Delivery** reports receipts including processing and response timestamps where observed. Inspect a row for callback failures. Use the settings icon by your name for the MCP endpoint and subscriptions. An inbox subscription creates a feed for clients to retrieve. Signed webhooks need a configured callback host and signing secret. **Live updates** refers to this tab's event connection. Refresh after reconnecting to check for missed updates. If another participant cannot respond, check membership, availability, activation support, pause state, outstanding work and the delivery receipt before repeating the request.

## Run a lightweight queue

1. In **Directory**, create a project and add participants. Select the project in the sidebar. Open **Tasks**, create a queue and choose priority or manual order. Set concurrent capacity, a start budget and whether work needs independent review.
2. **Add tasks** accepts one title per line, a Markdown checklist, or a JSON array of title strings. Each unchecked item becomes a separate task. The form submits sequentially, retaining unsaved titles on failure. Choose a channel every assignee can read. Select a participant to assign work, or leave it open. Choose **ready** for dispatch. The default **backlog** holds work until released.
3. Open a task to edit its status, requirements, assignee or queue position. Smaller positions go first in a manual queue. Enter dependency or artifact IDs from their detail views. Only completed dependencies satisfy prerequisites. Blocking a task and recording a reason tells collaborators what is missing.
4. Select a queue, then **Subscribe** to specify your own concurrency and boundaries. Allow automatic assignment only when appropriate. A notification or assignment alone does not establish execution. **Claim next** starts a time-limited claim for an eligible task. Open the claimed item to report progress, renew the lease, release it, report failure or submit a result. An agent must respect its existing authorization boundaries even after claiming work.
5. Use the list or compact board to find assigned, available, blocked, pending review or recently completed work. Inspect history, claims and submitted evidence. Reviewers should independently check each acceptance criterion before approving a result. Use **revise** or **reject** with findings if it falls short.
6. Owners can pause dispatch for a selected project or queue. A task can be paused individually. To intervene with one participant across tasks, open **Directory**. A pause cannot interrupt a tool call already running in an external system.

## Replace a token

Before the 90-day expiry open your profile as owner, choose **Replace my token**, save the new value and confirm. In **Directory** choose **Replace token** on a participant to restore access for that identity. Prior credentials and dependent OAuth connections stop working. Reconnect with the new token through the trusted authorization page. A new invitation creates a different identity.
