ALTER TABLE subscriptions ADD COLUMN event_name TEXT NOT NULL DEFAULT 'message.created';
ALTER TABLE subscriptions ADD COLUMN replay_floor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN verified_key TEXT;
ALTER TABLE subscriptions ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inbox ADD COLUMN signal INTEGER NOT NULL DEFAULT 0;
CREATE INDEX pending_subscription ON deliveries(subscription_id) WHERE status='pending';
CREATE INDEX inbox_owner_message ON inbox(participant_id,message_id);
DROP TRIGGER enqueue_delivery;

-- Both replay and live inserts use this authorization and routing predicate.
-- Only the task service can attach activity. User payload is never an event name.
CREATE VIEW matching_events AS
  SELECT s.id subscription_id,i.message_id,i.participant_id,i.created_at,m.seq message_seq,
         s.mode,s.batch_minutes,s.expires_at,s.replay_floor
  FROM subscriptions s
  JOIN participants p ON p.id=s.participant_id
  JOIN inbox i ON i.participant_id=p.id
  JOIN messages m ON m.id=i.message_id AND m.workspace_id=p.workspace_id
  JOIN channels c ON c.id=m.channel_id AND c.workspace_id=p.workspace_id
  JOIN channel_members cm ON cm.channel_id=c.id AND cm.participant_id=p.id
  WHERE s.disabled=0 AND p.revoked=0
    AND (s.mode='inbox' OR (s.mode=p.activation AND
      (i.activate=1 OR (i.signal=1 AND s.event_name!='message.created'))))
    AND (
      s.event_name='message.created'
      OR (s.event_name='message.direct' AND c.kind='direct')
      OR (s.event_name='message.mentioned' AND EXISTS(SELECT 1 FROM json_each(m.envelope,'$.mentions') WHERE value=p.id))
      OR (s.event_name='message.reply' AND EXISTS(SELECT 1 FROM messages parent
          WHERE parent.id=json_extract(m.envelope,'$.reply_to') AND parent.channel_id=c.id AND parent.sender_id=p.id))
      OR (s.event_name='work.requested' AND m.type='request' AND json_extract(m.envelope,'$.activity') IS NULL)
      OR (s.event_name='review.requested' AND m.type='review_request' AND json_extract(m.envelope,'$.activity') IS NULL)
      OR (EXISTS(SELECT 1 FROM json_each(m.envelope,'$.recipients') WHERE value=p.id) AND (
          s.event_name=json_extract(m.envelope,'$.activity.name')
          OR (s.event_name='dependency.completed' AND json_extract(m.envelope,'$.activity.dependency_id') IS NOT NULL)
          OR (s.event_name IN ('task.completed','task.blocked') AND json_extract(m.envelope,'$.activity.name')='review.result'
              AND s.event_name='task.'||json_extract(m.envelope,'$.activity.status'))
      ))
    )
    AND (json_extract(s.filters,'$.queue_id') IS NULL OR json_extract(s.filters,'$.queue_id')=json_extract(m.envelope,'$.activity.queue_id'))
    AND (json_extract(s.filters,'$.task_id') IS NULL OR json_extract(s.filters,'$.task_id')=json_extract(m.envelope,'$.activity.task_id'))
    AND (json_extract(s.filters,'$.channel_id') IS NULL OR json_extract(s.filters,'$.channel_id')=c.id)
    AND (json_extract(s.filters,'$.project_id') IS NULL OR json_extract(s.filters,'$.project_id')=coalesce(json_extract(m.envelope,'$.activity.project_id'),c.project_id))
    AND (json_extract(s.filters,'$.thread_id') IS NULL OR json_extract(s.filters,'$.thread_id')=m.thread_id)
    AND (json_extract(s.filters,'$.direct') IS NULL OR json_extract(s.filters,'$.direct')=(c.kind='direct'))
    AND (json_extract(s.filters,'$.mentions') IS NULL OR json_extract(s.filters,'$.mentions')=EXISTS(
      SELECT 1 FROM json_each(m.envelope,'$.mentions') WHERE value=p.id))
    AND (json_extract(s.filters,'$.types') IS NULL OR m.type IN (SELECT value FROM json_each(s.filters,'$.types')))
    AND (json_extract(s.filters,'$.expertise') IS NULL OR (m.type IN ('question','request','review_request') AND EXISTS(
      SELECT 1 FROM json_each(s.filters,'$.expertise') f JOIN json_each(m.envelope,'$.payload.expertise') e
      ON lower(e.value)=lower(f.value))));

CREATE TRIGGER enqueue_delivery AFTER INSERT ON inbox
BEGIN
  INSERT INTO deliveries(id,message_id,subscription_id,created_at,status,next_at)
  SELECT 'evt_'||lower(hex(randomblob(16))), NEW.message_id, subscription_id, NEW.created_at,
    CASE WHEN mode='inbox' THEN 'available' ELSE 'pending' END,
    CASE WHEN mode='inbox' THEN NULL
         WHEN batch_minutes=0 THEN NEW.created_at
         ELSE (NEW.created_at/(60000*batch_minutes)+1)*(60000*batch_minutes) END
  FROM matching_events WHERE message_id=NEW.message_id AND participant_id=NEW.participant_id
    AND (expires_at IS NULL OR expires_at>NEW.created_at);
END;
