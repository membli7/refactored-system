CREATE TABLE IF NOT EXISTS owner (
 email TEXT PRIMARY KEY, verifier TEXT NOT NULL, factor TEXT NOT NULL, step INTEGER NOT NULL DEFAULT -1
);
CREATE TABLE IF NOT EXISTS sessions (
 hash TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES owner(email), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS codes (
 hash TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL REFERENCES owner(email), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS phones (
 id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES owner(email), name TEXT NOT NULL,
 pub TEXT NOT NULL UNIQUE, pairing TEXT NOT NULL UNIQUE, seq INTEGER DEFAULT 0,
 last_hash TEXT, last_seen REAL, fix_at REAL, latest TEXT, received TEXT
);
CREATE TABLE IF NOT EXISTS fixes (
 device TEXT NOT NULL REFERENCES phones(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
 at REAL NOT NULL, body TEXT NOT NULL, PRIMARY KEY(device,seq)
);
CREATE TABLE IF NOT EXISTS audit (
 email TEXT NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL, device TEXT
);
CREATE INDEX IF NOT EXISTS activity ON audit(email, at DESC);
CREATE TRIGGER IF NOT EXISTS consume AFTER INSERT ON phones BEGIN
 DELETE FROM codes WHERE hash=NEW.pairing;
 INSERT INTO audit VALUES(NEW.email,unixepoch(),'paired',NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS record AFTER DELETE ON phones BEGIN
 INSERT INTO audit VALUES(OLD.email,unixepoch(),'unlinked',OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS prune AFTER INSERT ON fixes BEGIN
 DELETE FROM fixes WHERE device=NEW.device AND seq<=NEW.seq-2880;
END;
CREATE TRIGGER IF NOT EXISTS observe AFTER UPDATE OF seq ON phones BEGIN
 INSERT INTO fixes VALUES(NEW.id,NEW.seq,json_extract(NEW.received,'$.at'),NEW.received);
END;

-- Only a trusted administrator may provision or retire an assignment.
CREATE TABLE IF NOT EXISTS managed (
 binding TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
 device TEXT UNIQUE NOT NULL REFERENCES phones(id) ON DELETE CASCADE,
 email TEXT NOT NULL REFERENCES owner(email),
 asset TEXT UNIQUE NOT NULL CHECK(length(asset) BETWEEN 1 AND 64),
 remote TEXT UNIQUE NOT NULL CHECK(length(remote) BETWEEN 1 AND 24 AND remote NOT GLOB '*[^0-9]*'),
 serial TEXT UNIQUE NOT NULL CHECK(length(serial)>0),
 registered TEXT NOT NULL CHECK(length(registered)>0),
 capabilities TEXT NOT NULL CHECK(json_type(capabilities)='array')
);
CREATE TABLE IF NOT EXISTS commands (
 id TEXT PRIMARY KEY NOT NULL, binding TEXT NOT NULL, device TEXT NOT NULL,
 email TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('ring','lock','lost','recover','erase')),
 at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN
 ('checking','sending','pending','uncertain','review','confirmed','failed')),
 detail TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON commands(device)
 WHERE status NOT IN ('confirmed','failed');
CREATE INDEX IF NOT EXISTS recent_commands ON commands(binding,at DESC);
CREATE TRIGGER IF NOT EXISTS bind_asset BEFORE INSERT ON managed BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM phones WHERE id=NEW.device AND email=NEW.email)
 THEN RAISE(ABORT,'Owner mismatch') END;
 INSERT INTO audit VALUES(NEW.email,unixepoch(),'Management assigned · '||NEW.asset,NEW.device);
END;
CREATE TRIGGER IF NOT EXISTS immutable_binding BEFORE UPDATE ON managed BEGIN
 SELECT RAISE(ABORT,'Retire assignment before changing it');
END;
CREATE TRIGGER IF NOT EXISTS unbind_asset BEFORE DELETE ON managed BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM commands WHERE binding=OLD.binding AND status NOT IN ('confirmed','failed'))
 THEN RAISE(ABORT,'Resolve pending command first') END;
 INSERT INTO audit VALUES(OLD.email,unixepoch(),'Management retired · '||OLD.asset,OLD.device);
END;
CREATE TRIGGER IF NOT EXISTS request_log AFTER INSERT ON commands BEGIN
 INSERT INTO audit VALUES(NEW.email,unixepoch(),NEW.action||' requested · '||NEW.id,NEW.device);
END;
CREATE TRIGGER IF NOT EXISTS status_log AFTER UPDATE OF status ON commands BEGIN
 INSERT INTO audit VALUES(NEW.email,unixepoch(),NEW.action||' '||NEW.status||' · '||NEW.detail||' · '||NEW.id,NEW.device);
END;
