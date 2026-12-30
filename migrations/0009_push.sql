CREATE TABLE push_devices(
 id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id),
 credential TEXT NOT NULL REFERENCES credentials(token_hash), fingerprint TEXT UNIQUE NOT NULL,
 sealed TEXT NOT NULL, label TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX push_owner ON push_devices(participant_id);
CREATE TABLE push_muted(participant_id TEXT REFERENCES participants(id),scope TEXT NOT NULL, PRIMARY KEY(participant_id,scope));
CREATE TABLE push_follows(participant_id TEXT REFERENCES participants(id),thread_id TEXT REFERENCES messages(id), PRIMARY KEY(participant_id,thread_id));
-- Populated by task storage only. Client payloads cannot manufacture a task link.
CREATE TABLE push_tasks(message_id TEXT PRIMARY KEY REFERENCES messages(id),task_id TEXT REFERENCES tasks(id),assigned_to TEXT);
CREATE TABLE push_jobs(
 id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
 message_id TEXT REFERENCES messages(id), created_at INTEGER NOT NULL, due INTEGER, attempts INTEGER DEFAULT 0,
 UNIQUE(device_id,message_id)
);
CREATE INDEX push_due ON push_jobs(due);
CREATE INDEX push_message ON push_jobs(message_id);
CREATE VIEW push_targets AS
SELECT m.id message_id,d.id device_id,m.thread_id,m.channel_id,l.task_id
FROM messages m JOIN channels h ON h.id=m.channel_id AND h.workspace_id=m.workspace_id
JOIN workspaces w ON w.id=m.workspace_id
JOIN inbox i ON i.message_id=m.id JOIN participants p ON p.id=i.participant_id AND p.workspace_id=w.id
JOIN channel_members cm ON cm.participant_id=p.id AND cm.channel_id=h.id
JOIN push_devices d ON d.participant_id=p.id
LEFT JOIN thread_controls tc ON tc.thread_id=m.thread_id
LEFT JOIN push_tasks l ON l.message_id=m.id
LEFT JOIN tasks t ON t.id=l.task_id AND t.workspace_id=w.id AND t.channel_id=h.id
WHERE NOT (w.paused OR p.paused OR p.revoked OR h.paused OR h.stopped OR h.archived OR coalesce(tc.paused,0) OR coalesce(tc.stopped,0))
AND NOT EXISTS(SELECT 1 FROM push_muted WHERE participant_id=p.id AND scope IN ('account',h.id))
AND (l.task_id IS NULL OR (t.id IS NOT NULL AND NOT t.paused))
AND (
 (l.assigned_to=p.id AND t.assignee_id=p.id)
 OR EXISTS(SELECT 1 FROM json_each(m.envelope,'$.mentions') WHERE value=p.id)
 OR (coalesce(json_extract(m.envelope,'$.activity.name'),'') NOT IN ('task.assigned','task.available') AND m.type IN ('question','request','proposal','review_request','decision') AND EXISTS(SELECT 1 FROM json_each(m.envelope,'$.recipients') WHERE value=p.id))
 OR (l.task_id IS NULL AND (h.kind='direct' OR (
 json_extract(m.envelope,'$.reply_to') IS NOT NULL
 AND EXISTS(SELECT 1 FROM push_follows WHERE participant_id=p.id AND thread_id=m.thread_id)
 AND (json_array_length(m.envelope,'$.recipients')+json_array_length(m.envelope,'$.mentions')=0
 OR EXISTS(SELECT 1 FROM json_each(m.envelope,'$.recipients') WHERE value=p.id)))))
);
