ALTER TABLE tasks ADD COLUMN offered_to TEXT REFERENCES participants(id);
ALTER TABLE tasks ADD COLUMN offer_until INTEGER;
CREATE INDEX outstanding_offers ON tasks(status,offer_until);
CREATE VIEW qualified_reviewers AS
SELECT t.id AS task_id,p.id AS participant_id,p.last_active
FROM tasks t JOIN channel_members m ON m.channel_id=t.channel_id
JOIN participants p ON p.id=m.participant_id
WHERE p.paused=0 AND p.revoked=0 AND p.role!='observer' AND p.availability='available'
AND EXISTS(SELECT 1 FROM credentials cc WHERE cc.participant_id=p.id AND cc.revoked=0 AND cc.expires_at>unixepoch()*1000)
AND NOT EXISTS(SELECT 1 FROM task_executions x WHERE x.task_id=t.id AND x.participant_id=p.id)
AND (p.role='owner' OR EXISTS(SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)='review')
 OR NOT EXISTS(SELECT 1 FROM json_each(t.capabilities) r WHERE NOT EXISTS(
 SELECT 1 FROM json_each(p.profile,'$.capabilities') c WHERE lower(c.value)=lower(r.value))));
