CREATE TABLE task_projects (project_id TEXT PRIMARY KEY REFERENCES projects(id),paused INTEGER NOT NULL);
CREATE TABLE task_queues (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), project_id TEXT NOT NULL REFERENCES projects(id),
 creator_id TEXT NOT NULL REFERENCES participants(id), name TEXT NOT NULL, ordering TEXT DEFAULT 'priority',
 concurrency INTEGER DEFAULT 1, require_review INTEGER DEFAULT 0, paused INTEGER DEFAULT 0, completed INTEGER DEFAULT 0,
 budget INTEGER DEFAULT 0, starts INTEGER DEFAULT 0, retries INTEGER DEFAULT 2, lease_ms INTEGER DEFAULT 900000,
 start_hour INTEGER DEFAULT 0, end_hour INTEGER DEFAULT 0
);
CREATE INDEX queues_ws ON task_queues(workspace_id,project_id);
CREATE TABLE queue_subscribers (
 queue_id TEXT REFERENCES task_queues(id),participant_id TEXT REFERENCES participants(id),
 concurrency INTEGER NOT NULL, auto_assign INTEGER NOT NULL, independent INTEGER NOT NULL,boundaries TEXT NOT NULL,
 PRIMARY KEY(queue_id,participant_id)
);
CREATE TABLE tasks(
 id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),project_id TEXT REFERENCES projects(id),
 queue_id TEXT REFERENCES task_queues(id),creator_id TEXT REFERENCES participants(id),assignee_id TEXT REFERENCES participants(id),
 channel_id TEXT NOT NULL REFERENCES channels(id),thread_id TEXT NOT NULL REFERENCES messages(id),parent_id TEXT REFERENCES tasks(id),
 title TEXT NOT NULL,status TEXT NOT NULL,priority TEXT NOT NULL,position INTEGER NOT NULL,criteria TEXT NOT NULL,
 capabilities TEXT NOT NULL,dependencies TEXT NOT NULL, description TEXT NOT NULL, artifacts TEXT NOT NULL,
 "references" TEXT NOT NULL,repositories TEXT NOT NULL,due_at INTEGER,require_review INTEGER NOT NULL,paused INTEGER DEFAULT 0,
 revision INTEGER NOT NULL,created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,completed_at INTEGER,result TEXT,
 execution_id TEXT,lease_until INTEGER, failures INTEGER DEFAULT 0, notified_at INTEGER, attempts INTEGER DEFAULT 0
);
CREATE INDEX task_status ON tasks(workspace_id,status,channel_id);
CREATE INDEX queued_tasks ON tasks(queue_id,status,assignee_id);
CREATE INDEX abandoned ON tasks(status,lease_until);
CREATE INDEX task_children ON tasks(parent_id);
CREATE TABLE task_executions(
 id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),participant_id TEXT NOT NULL REFERENCES participants(id),
 status TEXT NOT NULL,lease_until INTEGER NOT NULL,progress TEXT,result TEXT,created_at INTEGER,updated_at INTEGER
);
CREATE INDEX execution_task ON task_executions(task_id);
CREATE TABLE task_history(
 task_id TEXT NOT NULL REFERENCES tasks(id),revision INTEGER NOT NULL,actor_id TEXT REFERENCES participants(id),
 action TEXT NOT NULL,detail TEXT NOT NULL,created_at INTEGER, snapshot TEXT NOT NULL,
 PRIMARY KEY(task_id,revision)
);
CREATE TABLE task_reviews(
 id TEXT PRIMARY KEY,task_id TEXT REFERENCES tasks(id),revision INTEGER NOT NULL,reviewer_id TEXT REFERENCES participants(id),
 action TEXT NOT NULL,findings TEXT NOT NULL,verified TEXT NOT NULL,created_at INTEGER
);
CREATE INDEX reviews_task ON task_reviews(task_id);
-- Revalidate dependencies at commit time so concurrent edits cannot introduce a cycle.
CREATE TRIGGER dependency_guard BEFORE UPDATE OF dependencies,parent_id ON tasks
WHEN EXISTS (
 WITH RECURSIVE links(id) AS (
 SELECT value FROM json_each(NEW.dependencies) UNION SELECT NEW.parent_id
 UNION SELECT t.parent_id FROM tasks t JOIN links l ON l.id=t.id
 UNION SELECT j.value FROM tasks t JOIN links l ON l.id=t.id,json_each(t.dependencies) j
 )
 SELECT 1 FROM links WHERE id=NEW.id
)
BEGIN SELECT raise(ABORT,'Task relationship cycle'); END;
CREATE TABLE task_services (
 workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
 participant_id TEXT UNIQUE REFERENCES participants(id)
);
-- This predicate is shared by discovery, automatic targeting and the claim
-- transaction. Only dependencies in completed state unblock a task.
CREATE VIEW eligible_tasks AS
SELECT t.id AS task_id,t.channel_id,t.workspace_id,t.queue_id,p.id AS participant_id,
       p.last_active,coalesce(s.auto_assign,0) AS auto_assign,s.participant_id IS NOT NULL AS subscribed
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
AND EXISTS(SELECT 1 FROM credentials c WHERE c.participant_id=p.id AND c.revoked=0 AND c.expires_at>unixepoch()*1000 AND instr(c.scopes,'"claim"')>0)
AND (t.assignee_id=p.id OR (t.assignee_id IS NULL AND coalesce(s.independent,1)=1))
AND NOT EXISTS(SELECT 1 FROM json_each(t.dependencies) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.status IS NOT 'completed')
AND NOT EXISTS(SELECT 1 FROM json_each(t.capabilities) r WHERE NOT EXISTS(
 SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)=lower(r.value)))
AND (q.id IS NULL OR (q.paused=0 AND q.completed=0 AND (q.budget=0 OR q.starts<q.budget)
 AND (q.start_hour=q.end_hour OR
   (q.start_hour<q.end_hour AND CAST(strftime('%H','now') AS INTEGER) BETWEEN q.start_hour AND q.end_hour-1) OR
   (q.start_hour>q.end_hour AND (CAST(strftime('%H','now') AS INTEGER)>=q.start_hour OR CAST(strftime('%H','now') AS INTEGER)<q.end_hour)))
 AND (SELECT count(*) FROM tasks a WHERE a.status='in_progress' AND a.queue_id=q.id)<q.concurrency
 AND (SELECT count(*) FROM tasks a WHERE a.status='in_progress' AND a.queue_id=q.id AND a.assignee_id=p.id)<coalesce(s.concurrency,1)));
