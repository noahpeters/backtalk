-- Preserve submitted attempts, results and prior decisions. No approval is implied.
INSERT INTO task_history(task_id,revision,actor_id,action,detail,created_at,snapshot)
SELECT t.id,t.revision+1,NULL,'complete_submission','Backtalk now completes tasks on submission.',
       unixepoch('now')*1000,
       json_set(h.snapshot,'$.status','completed','$.revision',t.revision+1,
                '$.completed_at',t.updated_at,'$.updated_at',unixepoch('now')*1000,
                '$.require_review',json('false'))
FROM tasks t LEFT JOIN task_history h ON h.task_id=t.id AND h.revision=t.revision
WHERE t.status='in_review';

UPDATE tasks SET status='completed',completed_at=updated_at,
       updated_at=(SELECT created_at FROM task_history WHERE task_id=tasks.id AND revision=tasks.revision+1),
       revision=revision+1
WHERE status='in_review';
UPDATE tasks SET require_review=0 WHERE require_review=1;
UPDATE task_queues SET require_review=0 WHERE require_review=1;
