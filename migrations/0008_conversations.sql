-- One owner-authorized account can host many conversation participants.
-- Neither the host session identifier nor the OAuth token is a participant ID.
ALTER TABLE invitations ADD COLUMN conversation_account INTEGER NOT NULL DEFAULT 0;
CREATE TABLE conversation_accounts(
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  channel_id TEXT REFERENCES channels(id),
  project_id TEXT REFERENCES projects(id)
);
CREATE TABLE conversation_bindings(
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  account_id TEXT NOT NULL REFERENCES conversation_accounts(participant_id),
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  conversation_id TEXT UNIQUE NOT NULL,
  session_hash TEXT,
  credential_hash TEXT UNIQUE NOT NULL REFERENCES credentials(token_hash),
  created_at INTEGER NOT NULL,
  UNIQUE(account_id,client_id,session_hash),
  CHECK (participant_id<>account_id)
);
CREATE INDEX conversation_registrations ON conversation_bindings(account_id,created_at);
ALTER TABLE deliveries ADD COLUMN confirmed_at INTEGER;
ALTER TABLE deliveries ADD COLUMN confirmation_method TEXT;

-- Do not dispatch to an account container or to a child without an active
-- delegation. Child credential rows represent scope ceilings, never login tokens.
CREATE VIEW dispatch_credentials AS
SELECT k.participant_id,k.scopes,k.revoked,k.expires_at FROM credentials k
WHERE NOT EXISTS(SELECT 1 FROM conversation_accounts a WHERE a.participant_id=k.participant_id)
 AND NOT EXISTS(SELECT 1 FROM conversation_bindings b WHERE b.participant_id=k.participant_id)
UNION ALL
SELECT b.participant_id,k.scopes,k.revoked,min(k.expires_at,root.expires_at,g.expires_at)
FROM conversation_bindings b JOIN credentials k ON k.token_hash=b.credential_hash AND k.participant_id=b.participant_id
JOIN participants child ON child.id=b.participant_id AND child.revoked=0
JOIN participants a ON a.workspace_id=child.workspace_id AND a.id=b.account_id AND a.revoked=0 AND a.paused=0
JOIN credentials root ON root.participant_id=a.id AND root.revoked=0
JOIN oauth_grants g ON g.parent_hash=root.token_hash AND g.client_id=b.client_id AND g.access_hash IS NOT NULL
WHERE instr(root.scopes,'"write"')>0 AND (instr(k.scopes,'"claim"')=0 OR instr(root.scopes,'"claim"')>0)
  AND instr(' '||g.scopes||' ',' write ')>0
  AND (instr(k.scopes,'"claim"')=0 OR instr(' '||g.scopes||' ',' claim ')>0);

DROP VIEW eligible_tasks;
DROP VIEW task_candidates;
DROP VIEW qualified_reviewers;
CREATE VIEW qualified_reviewers AS
SELECT t.id AS task_id,p.id AS participant_id,p.last_active
FROM tasks t JOIN channel_members m ON m.channel_id=t.channel_id
JOIN participants p ON p.id=m.participant_id
WHERE p.paused=0 AND p.revoked=0 AND p.role!='observer' AND p.availability='available'
AND EXISTS(SELECT 1 FROM dispatch_credentials cc WHERE cc.participant_id=p.id AND cc.revoked=0 AND cc.expires_at>unixepoch()*1000)
AND NOT EXISTS(SELECT 1 FROM task_executions x WHERE x.task_id=t.id AND x.participant_id=p.id)
AND (p.role='owner' OR EXISTS(SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)='review')
 OR NOT EXISTS(SELECT 1 FROM json_each(t.capabilities) r WHERE NOT EXISTS(
 SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)=lower(r.value))));
CREATE VIEW task_candidates AS
SELECT t.id AS task_id,t.channel_id,t.workspace_id,t.queue_id,p.id AS participant_id,
       (t.assignee_id=p.id OR (t.assignee_id IS NULL AND coalesce(s.independent,1)=1)) AS can_claim,p.last_active,coalesce(s.auto_assign,0) AS auto_assign,s.participant_id IS NOT NULL AS subscribed
FROM tasks t
JOIN workspaces w ON w.id=t.workspace_id AND w.paused=0
JOIN channels h ON h.id=t.channel_id AND h.paused=0 AND h.stopped=0 AND h.archived=0
JOIN channel_members m ON m.channel_id=t.channel_id
JOIN participants p ON p.id=m.participant_id AND p.workspace_id=t.workspace_id
LEFT JOIN task_queues q ON q.id=t.queue_id
LEFT JOIN queue_subscribers s ON s.queue_id=q.id AND s.participant_id=p.id
WHERE t.status='ready' AND t.paused=0 AND p.paused=0 AND p.revoked=0 AND p.availability='available' AND p.role!='observer'
AND NOT EXISTS(SELECT 1 FROM thread_controls x WHERE x.thread_id=t.thread_id AND (x.paused OR x.stopped))
AND NOT EXISTS(SELECT 1 FROM task_projects tp WHERE tp.project_id=t.project_id AND tp.paused)
AND EXISTS(SELECT 1 FROM dispatch_credentials c WHERE c.participant_id=p.id AND c.revoked=0 AND c.expires_at>unixepoch()*1000 AND instr(c.scopes,'"claim"')>0)
AND (t.assignee_id=p.id OR (t.assignee_id IS NULL AND (coalesce(s.independent,1)=1 OR s.auto_assign=1)))
AND NOT EXISTS(SELECT 1 FROM json_each(t.dependencies) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.status IS NOT 'completed')
AND NOT EXISTS(SELECT 1 FROM json_each(t.capabilities) r WHERE NOT EXISTS(
 SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)=lower(r.value)))
AND (q.id IS NULL OR (q.paused=0 AND q.completed=0 AND (q.budget=0 OR q.starts<q.budget)
 AND (q.start_hour=q.end_hour OR
   (q.start_hour<q.end_hour AND CAST(strftime('%H','now') AS INTEGER) BETWEEN q.start_hour AND q.end_hour-1) OR
   (q.start_hour>q.end_hour AND (CAST(strftime('%H','now') AS INTEGER)>=q.start_hour OR CAST(strftime('%H','now') AS INTEGER)<q.end_hour)))
 AND (SELECT count(*) FROM tasks a WHERE a.status='in_progress' AND a.queue_id=q.id)<q.concurrency
 AND (SELECT count(*) FROM tasks a WHERE a.status='in_progress' AND a.queue_id=q.id AND a.assignee_id=p.id)<coalesce(s.concurrency,1)));

CREATE VIEW eligible_tasks AS SELECT * FROM task_candidates WHERE can_claim;

CREATE TRIGGER revoke_conversations AFTER UPDATE OF revoked ON participants
WHEN NEW.revoked=1 AND OLD.revoked=0
BEGIN
 UPDATE participants SET revoked=1,paused=1 WHERE id IN
  (SELECT participant_id FROM conversation_bindings WHERE account_id=NEW.id);
END;
