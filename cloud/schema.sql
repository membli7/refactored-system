CREATE TABLE IF NOT EXISTS owner (
 email TEXT PRIMARY KEY, verifier TEXT NOT NULL, factor TEXT NOT NULL, step INTEGER NOT NULL DEFAULT -1
);
CREATE TABLE IF NOT EXISTS otp_budget (
 email TEXT PRIMARY KEY REFERENCES owner(email) ON DELETE CASCADE,
 attempts INTEGER NOT NULL CHECK(attempts > 0),
 expires INTEGER NOT NULL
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

-- The operator starts a trial while the old binding is still present.
-- Keep old public keys revoked even after the original phone row is gone.
CREATE TABLE IF NOT EXISTS retired_keys(pub TEXT PRIMARY KEY NOT NULL);
CREATE TABLE IF NOT EXISTS trials (
 original TEXT PRIMARY KEY NOT NULL, binding TEXT UNIQUE NOT NULL,
 current_device TEXT REFERENCES phones(id) ON DELETE CASCADE,
 build TEXT NOT NULL CHECK(length(trim(build)) BETWEEN 1 AND 150),
 scenario TEXT NOT NULL CHECK(scenario IN ('connected','delayed')),
 started INTEGER NOT NULL DEFAULT (unixepoch()), baseline REAL, model TEXT,
 reset_at INTEGER, method TEXT, connected INTEGER, provisioning INTEGER,
 evidence TEXT, candidate TEXT UNIQUE, remote TEXT, registered TEXT,
 verified INTEGER, first_fix REAL, uploaded INTEGER,
 CHECK(remote IS NULL OR (length(remote) BETWEEN 1 AND 24 AND remote NOT GLOB '*[^0-9]*')),
 CHECK(registered IS NULL OR (length(registered) BETWEEN 10 AND 16 AND registered NOT GLOB '*[^0-9]*'))
);
CREATE INDEX IF NOT EXISTS trial_history ON trials(current_device,started DESC);
CREATE TRIGGER IF NOT EXISTS start_trial AFTER INSERT ON trials BEGIN
 SELECT CASE WHEN NOT EXISTS(
   SELECT 1 FROM managed m JOIN phones p ON p.id=m.device
   WHERE m.binding=NEW.binding AND p.id=NEW.original AND p.fix_at<=NEW.started
   AND NOT EXISTS(SELECT 1 FROM commands WHERE device=p.id AND status NOT IN ('confirmed','failed'))
   AND NOT EXISTS(SELECT 1 FROM trials WHERE current_device=p.id AND first_fix IS NULL)
 ) THEN RAISE(ABORT,'Check binding, baseline and outstanding actions') END;
 UPDATE trials SET current_device=NEW.original,(baseline,model)=(SELECT fix_at,name FROM phones WHERE id=NEW.original)
 WHERE original=NEW.original;
 INSERT INTO retired_keys SELECT pub FROM phones WHERE id=NEW.original;
 INSERT INTO audit SELECT email,unixepoch(),'Recovery trial started · old key revoked',id FROM phones WHERE id=NEW.original;
END;

-- Existing deployments need a history counter independent of the new app's sequence.
DROP TRIGGER IF EXISTS observe;
CREATE TRIGGER observe AFTER UPDATE OF seq ON phones WHEN NEW.received IS NOT NULL BEGIN
 INSERT INTO fixes VALUES(NEW.id,(SELECT coalesce(max(seq),0)+1 FROM fixes WHERE device=NEW.id),
   json_extract(NEW.received,'$.at'),NEW.received);
 UPDATE trials SET first_fix=json_extract(NEW.received,'$.at'),uploaded=NEW.last_seen
 WHERE current_device=NEW.id AND first_fix IS NULL AND verified IS NOT NULL
 AND json_extract(NEW.received,'$.at')>verified;
END;
CREATE TRIGGER IF NOT EXISTS trial_completed AFTER UPDATE OF first_fix ON trials
WHEN NEW.first_fix IS NOT NULL AND OLD.first_fix IS NULL BEGIN
 INSERT INTO audit SELECT email,NEW.uploaded,'First post-reset fix received',id FROM phones WHERE id=NEW.current_device;
END;
DROP TRIGGER IF EXISTS immutable_binding;
CREATE TRIGGER immutable_binding BEFORE UPDATE ON managed WHEN NOT EXISTS(
 SELECT 1 FROM trials WHERE binding=OLD.binding AND original=OLD.device AND verified IS NOT NULL
 AND candidate=NEW.device AND remote=NEW.remote AND registered=NEW.registered
 AND NEW.email=OLD.email AND NEW.asset=OLD.asset AND NEW.serial=OLD.serial
 AND NEW.capabilities=OLD.capabilities AND NEW.binding<>OLD.binding
) BEGIN
 SELECT RAISE(ABORT,'Retire assignment before changing it');
END;

-- One statement changes the management assignment and transfers location history.
CREATE TRIGGER IF NOT EXISTS transfer_asset AFTER UPDATE OF verified ON trials
WHEN OLD.verified IS NULL AND NEW.verified IS NOT NULL BEGIN
 UPDATE phones SET (latest,fix_at,last_seen)=(SELECT latest,fix_at,last_seen FROM phones WHERE id=NEW.original)
 WHERE id=NEW.candidate;
 UPDATE fixes SET device=NEW.candidate WHERE device=NEW.original;
 UPDATE trials SET current_device=NEW.candidate WHERE current_device=NEW.original;
 UPDATE managed SET device=NEW.candidate,remote=NEW.remote,registered=NEW.registered,
   binding=lower(hex(randomblob(16))) WHERE binding=NEW.binding;
 DELETE FROM phones WHERE id=NEW.original;
 INSERT INTO audit SELECT email,NEW.verified,'Re-enrolment verified · awaiting new fix',id FROM phones WHERE id=NEW.candidate;
END;
