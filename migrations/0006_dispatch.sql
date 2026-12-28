-- Subscribers may opt into automatic assignments while declining independent
-- claims. Only the service can offer unassigned tasks to these participants.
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
AND EXISTS(SELECT 1 FROM credentials c WHERE c.participant_id=p.id AND c.revoked=0 AND c.expires_at>unixepoch()*1000 AND instr(c.scopes,'"claim"')>0)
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

DROP VIEW eligible_tasks;
CREATE VIEW eligible_tasks AS SELECT * FROM task_candidates WHERE can_claim;
CREATE INDEX assigned_backlog ON tasks(creator_id,status);
CREATE INDEX assigned_dispatch ON tasks(assignee_id,status);
