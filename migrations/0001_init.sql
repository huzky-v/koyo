CREATE TABLE addresses (
  address     TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('ephemeral', 'reserved')),
  source      TEXT NOT NULL DEFAULT 'api',
  owner       TEXT,
  token_hash  TEXT,
  label       TEXT,
  valid_from  INTEGER NOT NULL,
  valid_until INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_addresses_until ON addresses (valid_until);

CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  from_addr   TEXT NOT NULL,
  subject     TEXT NOT NULL,
  size        INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  raw         BLOB NOT NULL
);
CREATE INDEX idx_messages_addr ON messages (address, received_at);

CREATE TABLE counters (
  key TEXT PRIMARY KEY,
  n   INTEGER NOT NULL
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TRIGGER addresses_delete_messages
AFTER DELETE ON addresses
BEGIN
  DELETE FROM messages WHERE address = OLD.address;
END;
