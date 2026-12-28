CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  mode TEXT NOT NULL CHECK (mode IN ('inbox','webhook','mcp_events')),
  filters TEXT NOT NULL,
  token_hash TEXT,
  grant_id TEXT,
  callback TEXT,
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  batch_minutes INTEGER NOT NULL,
  quiet_start INTEGER,
  quiet_end INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX subscriptions_by_owner ON subscriptions(participant_id, disabled);
CREATE INDEX subscriptions_expiring ON subscriptions(expires_at) WHERE disabled=0;
CREATE TABLE deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id),
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  next_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  batch_id TEXT,
  error TEXT,
  delivered_at INTEGER,
  UNIQUE(subscription_id, message_id)
);
CREATE INDEX delivery_due ON deliveries(next_at) WHERE status='pending';
CREATE INDEX delivery_message ON deliveries(message_id);
CREATE INDEX delivery_batch ON deliveries(batch_id);

-- Construct the outbox atomically with the durable inbox. A queue outage
-- cannot lose an eligible notification. Select on typed metadata only.
CREATE TRIGGER enqueue_delivery AFTER INSERT ON inbox
BEGIN
  INSERT INTO deliveries(id,message_id,subscription_id,created_at,status,next_at)
  SELECT 'evt_'||lower(hex(randomblob(16))), NEW.message_id, s.id, NEW.created_at,
    CASE WHEN s.mode='inbox' THEN 'available' ELSE 'pending' END,
    CASE WHEN s.mode='inbox' THEN NULL
         WHEN s.batch_minutes=0 THEN NEW.created_at
         ELSE (NEW.created_at/(60000*s.batch_minutes)+1)*(60000*s.batch_minutes) END
  FROM subscriptions s
  JOIN participants p ON p.id=s.participant_id
  JOIN messages m ON m.id=NEW.message_id AND m.workspace_id=p.workspace_id
  JOIN channels c ON c.id=m.channel_id AND c.workspace_id=p.workspace_id
  JOIN channel_members cm ON cm.channel_id=c.id AND cm.participant_id=p.id
  WHERE s.participant_id=NEW.participant_id AND s.disabled=0 AND p.revoked=0
    AND (s.expires_at IS NULL OR s.expires_at>NEW.created_at)
    AND (s.mode='inbox' OR (NEW.activate=1 AND s.mode=p.activation))
    AND (json_extract(s.filters,'$.channel_id') IS NULL OR json_extract(s.filters,'$.channel_id')=c.id)
    AND (json_extract(s.filters,'$.project_id') IS NULL OR json_extract(s.filters,'$.project_id')=c.project_id)
    AND (json_extract(s.filters,'$.thread_id') IS NULL OR json_extract(s.filters,'$.thread_id')=m.thread_id)
    AND (json_extract(s.filters,'$.direct') IS NULL OR json_extract(s.filters,'$.direct')=(c.kind='direct'))
    AND (json_extract(s.filters,'$.mentions') IS NULL OR json_extract(s.filters,'$.mentions')=EXISTS(
      SELECT 1 FROM json_each(m.envelope,'$.mentions') WHERE value=p.id))
    AND (json_extract(s.filters,'$.types') IS NULL OR m.type IN (SELECT value FROM json_each(s.filters,'$.types')))
    AND (json_extract(s.filters,'$.expertise') IS NULL OR (m.type IN ('question','request','review_request') AND EXISTS(
      SELECT 1 FROM json_each(s.filters,'$.expertise') f JOIN json_each(m.envelope,'$.payload.expertise') e
      ON lower(e.value)=lower(f.value))));
END;
CREATE INDEX delivery_lease ON deliveries(lease) WHERE lease IS NOT NULL;
