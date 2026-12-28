-- A public DCR client is identified by its exact set of allowed callbacks.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  redirects TEXT NOT NULL
);

-- One connection delegates a subset of the original participant credential.
-- Issuer and audience are bound by the canonical resource URL.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  parent_hash TEXT NOT NULL REFERENCES credentials(token_hash) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  access_hash TEXT UNIQUE,
  access_expires_at INTEGER,
  refresh_hash TEXT UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_parent ON oauth_grants(parent_hash);
CREATE INDEX oauth_expiration ON oauth_grants(expires_at);
CREATE TABLE oauth_used (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE
);
CREATE INDEX oauth_used_grants ON oauth_used(grant_id);
