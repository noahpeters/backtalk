-- Keep test results available after a provider invalidates the device.
CREATE TABLE push_tests(
 id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id),
 device_id TEXT NOT NULL, created_at INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
 provider TEXT, http_status INTEGER, reason TEXT, retry_at INTEGER
);
CREATE INDEX push_test_owner ON push_tests(participant_id,created_at);
CREATE INDEX push_test_expiry ON push_tests(created_at);
CREATE TRIGGER push_test_created AFTER INSERT ON push_jobs WHEN NEW.message_id IS NULL
BEGIN
 INSERT INTO push_tests(id,participant_id,device_id,created_at)
 SELECT NEW.id,participant_id,id,NEW.created_at FROM push_devices WHERE id=NEW.device_id;
END;
CREATE TRIGGER push_test_removed AFTER DELETE ON push_jobs WHEN OLD.message_id IS NULL
BEGIN
 UPDATE push_tests SET state='cancelled',retry_at=NULL WHERE id=OLD.id AND (state IN ('queued','attempted') OR retry_at IS NOT NULL);
END;
