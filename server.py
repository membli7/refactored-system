"""AegisOS synthetic device lab. One SQLite connection, serialized transactions."""
from collections import deque
import hashlib
import hmac
import json
import os
import secrets
import socket
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

from sim_storage import private_file, protect

COMMANDS = set("LOCATE LOCK UNLOCK PLAY_ALARM STOP_ALARM MARK_STOLEN MARK_FOUND FACTORY_WIPE GO_OFFLINE COME_ONLINE".split())
DEMO = "demo@aegis.os"
SCHEMA = """
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS owners(id INTEGER PRIMARY KEY,email TEXT UNIQUE,salt BLOB,digest BLOB);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,owner INTEGER REFERENCES owners,expires REAL);
CREATE TABLE IF NOT EXISTS enroll_codes(code TEXT PRIMARY KEY,owner INTEGER REFERENCES owners,expires REAL);
CREATE TABLE IF NOT EXISTS devices(
 id TEXT PRIMARY KEY,owner INTEGER REFERENCES owners,hardware_id TEXT UNIQUE,device_secret TEXT,
 name TEXT,model TEXT,firmware_version TEXT,fingerprint TEXT,state TEXT DEFAULT 'active',
 stolen INTEGER DEFAULT 0,alarm INTEGER DEFAULT 0,wipe_count INTEGER DEFAULT 0,
 battery REAL,network TEXT,lat REAL,lon REAL,accuracy REAL,last_seen REAL,source TEXT,fix_at REAL);
CREATE TABLE IF NOT EXISTS locations(id INTEGER PRIMARY KEY,device TEXT REFERENCES devices ON DELETE CASCADE,
 at REAL,lat REAL,lon REAL,accuracy REAL,source TEXT,rssi REAL);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,device TEXT REFERENCES devices ON DELETE CASCADE,
 at REAL,type TEXT,detail TEXT,lat REAL,lon REAL);
CREATE TABLE IF NOT EXISTS commands(id INTEGER PRIMARY KEY AUTOINCREMENT,device TEXT REFERENCES devices ON DELETE CASCADE,
 at REAL,type TEXT,status TEXT DEFAULT 'pending',result TEXT,acked_at REAL);
CREATE TABLE IF NOT EXISTS signatures(sig TEXT PRIMARY KEY,expires REAL);
CREATE INDEX IF NOT EXISTS loc_idx ON locations(device,id);
CREATE INDEX IF NOT EXISTS ev_idx ON events(device,id);
"""


def password(value, salt):
    return hashlib.pbkdf2_hmac("sha256", value.encode(), salt, 600000)


def token():
    return secrets.token_urlsafe(32)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class Problem(Exception):
    pass


def require(ok, code=400, message="Invalid request"):
    if not ok:
        raise Problem(code, message)


def field(body, key, default=None):
    value = body.get(key, default)
    require(isinstance(value, str) and 0 < len(value.strip()) <= 512, 400, "Invalid " + key)
    return value.strip()


def number(body, key, lo, hi):
    value = body.get(key)
    require(type(value) in (int, float) and lo <= value <= hi, 400, "Invalid " + key)
    return value


def public(row):
    result = dict(row)
    del result["device_secret"], result["owner"]
    result["_online"] = time.time() - (row["last_seen"] or 0) <= 15
    return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, code, data, mime="application/json"):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        if hasattr(self.server, "sim_origin"):
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy",
                "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; "
                "script-src 'self' 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo='; "
                "style-src 'self' https://unpkg.com/leaflet@1.9.4/dist/leaflet.css; "
                "img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.end_headers()
        self.wfile.write(data)

    def handle_request(self):
        try:
            if hasattr(self.server, "sim_origin"):
                origin = self.server.sim_origin
                require(self.headers.get_all("Host") == [urlsplit(origin).netloc]
                        and self.headers.get_all("Origin", [origin]) == [origin]
                        and self.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none"),
                        403, "Local simulator requests only")
            assets = {"/": "text/html", "/index.html": "text/html",
                      "/style.css": "text/css", "/app.js": "text/javascript"}
            path = urlsplit(self.path).path
            if self.command == "GET" and path in assets:
                asset = Path(__file__).parent / "dashboard" / (path[1:] or "index.html")
                return self.respond(200, asset.read_bytes(), assets[path])
            size = int(self.headers.get("Content-Length", "0"))
            require(0 <= size <= 65536, 413, "Body too large")
            raw = self.rfile.read(size)
            if len(raw) != size:
                self.close_connection = True
                return
            body = json.loads(raw or b"{}")
            require(isinstance(body, dict))
            self.db = self.server.db
            if (hasattr(self.server, "sim_origin") and self.command == "POST"
                    and path in ("/api/register", "/api/login")):
                result = self.sim_auth(path, body)
            else:
                result = self.dispatch(path, body, raw)
            self.respond(200, result)
        except Problem as exc:
            self.respond(exc.args[0], {"error": exc.args[1]})
        except (ValueError, OverflowError, RecursionError):
            self.respond(400, {"error": "Malformed input"})

    do_GET = do_DELETE = do_POST = handle_request

    def dispatch(self, path, body, raw):
        with self.server.lock, self.db:
            return self.route(path, body, raw)

    def one(self, sql, *args):
        return self.db.execute(sql, args).fetchone()

    def event(self, device, kind, detail, lat=None, lon=None):
        self.db.execute("INSERT INTO events VALUES(NULL,?,?,?,?,?,?)",
                        (device, time.time(), kind, detail, lat, lon))

    def issue_session(self, user):
        session = token()
        now = time.time()
        self.db.execute("DELETE FROM sessions WHERE expires<=?", (now,))
        self.db.execute("INSERT INTO sessions VALUES(?,?,?)", (digest(session), user["id"], now+86400))
        return dict(token=session, email=user["email"])

    def sim_auth(self, path, body):
        email = field(body, "email").lower()
        field(body, "password")
        pw = body["password"]
        register = path == "/api/register"
        if register:
            require("@" in email and len(pw) >= 8, 400, "Enter email and at least 8 password characters")
        # One loopback origin. Bound both the rolling budget and simultaneous hashes.
        server = self.server
        require(server.hash_slots.acquire(blocking=False), 429, "Sign-in busy, try later")
        try:
            with server.lock:
                attempts, limit = server.auth_limits[path]
                now = time.monotonic()
                while attempts and attempts[0] <= now - 60:
                    attempts.popleft()
                require(len(attempts) < limit, 429, "Try again in a minute")
                attempts.append(now)
                user = self.one("SELECT * FROM owners WHERE email=?", email)
                if register:
                    require(not user, 409, "Account exists")
                    require(self.one("SELECT count(*) FROM owners")[0] < MAX_OWNERS, 429, "Lab full")
            salt = secrets.token_bytes(16) if register else (user["salt"] if user else bytes(16))
            check = password(pw, salt)
            with server.lock, self.db:
                if register:
                    # Recheck capacity and uniqueness after releasing the lock for PBKDF2.
                    require(self.one("SELECT count(*) FROM owners")[0] < MAX_OWNERS, 429, "Lab full")
                    require(self.db.execute("INSERT OR IGNORE INTO owners VALUES(NULL,?,?,?)",
                                            (email, salt, check)).rowcount, 409, "Account exists")
                    user = self.one("SELECT * FROM owners WHERE email=?", email)
                else:
                    require(user and hmac.compare_digest(check, user["digest"]), 401, "Invalid credentials")
                return self.issue_session(user)
        finally:
            server.hash_slots.release()

    def route(self, path, b, raw):
        run = self.db.execute
        now = time.time()
        post = self.command == "POST"
        if post and path.startswith("/api/device/"):
            return self.device(path.split("/api/device/")[1], b, raw, now)

        auth = self.headers.get("Authorization", "")
        session = digest(auth.removeprefix("Bearer "))
        user = self.one("SELECT owners.* FROM owners JOIN sessions ON owners.id=sessions.owner WHERE token=? AND expires>?", session, now)
        require(auth.startswith("Bearer ") and user, 401, "Please sign in")
        owner = user["id"]
        if path == "/api/me" and self.command == "GET":
            return dict(email=user["email"], id=owner)
        if path == "/api/logout" and post:
            run("DELETE FROM sessions WHERE token=?", (session,))
            return {}
        if path == "/api/enroll-code" and post:
            code = token()
            run("INSERT INTO enroll_codes VALUES(?,?,?)", (digest(code), owner, now+600))
            return dict(code=code)
        if path == "/api/devices" and self.command == "GET":
            return [public(d) for d in run("SELECT * FROM devices WHERE owner=? ORDER BY hardware_id", (owner,))]
        require(path.startswith("/api/devices/"), 404, "Unknown endpoint")
        device, _, action = path[13:].partition("/")
        row = self.one("SELECT * FROM devices WHERE owner=? AND id=?", owner, device)
        require(row, 404, "Unknown device")
        if self.command == "GET":
            if not action:
                return public(row)
            table = {"history": "locations", "events": "events", "commands": "commands"}.get(action)
            require(table, 404, "Unknown resource")
            limit = int(parse_qs(urlsplit(self.path).query).get("limit", ["50"])[0])
            require(1 <= limit <= 500)
            return [dict(x) for x in run(f"SELECT * FROM {table} WHERE device=? ORDER BY id DESC LIMIT ?", (device, limit))]
        if not action and self.command == "DELETE":
            run("DELETE FROM devices WHERE id=?", (device,))
            return {}
        require(post and action == "commands", 404, "Unknown endpoint")
        kind = field(b, "type")
        require(kind in COMMANDS, 400, "Unknown command")
        cid = run("INSERT INTO commands(device,at,type) VALUES(?,?,?)", (device, now, kind)).lastrowid
        self.event(device, "COMMAND_QUEUED", kind)
        return dict(id=cid, status="pending")

    def device(self, action, b, raw, now):
        run = self.db.execute
        device = self.headers.get("X-Device-Id", "")
        stamp = self.headers.get("X-Timestamp", "")
        sig = self.headers.get("X-Signature", "")
        require(stamp.isascii() and stamp.isdigit() and len(stamp) <= 12 and
                abs(now-int(stamp)) <= 300, 401, "Invalid timestamp")
        if action == "enroll":
            key = field(b, "code")
            code = self.one("SELECT owner FROM enroll_codes WHERE code=? AND expires>?", digest(key), now)
            require(code and device == field(b, "hardware_id"), 401, "Invalid enrolment")
        else:
            d = self.one("SELECT * FROM devices WHERE id=?", device)
            require(d, 401, "Unknown identity")
            key = d["device_secret"]
        expected = hmac.new(key.encode(), f"POST\n{self.path}\n{stamp}\n".encode()+raw, "sha256").hexdigest()
        require(sig.isascii() and hmac.compare_digest(expected, sig), 401, "Invalid signature")
        run("DELETE FROM signatures WHERE expires<?", (now,))
        require(run("INSERT OR IGNORE INTO signatures VALUES(?,?)", (sig, int(stamp)+300)).rowcount, 401, "Replayed request")
        if action == "enroll":
            model = field(b, "model")
            uid, secret = token(), token()
            require(run("""INSERT OR IGNORE INTO devices(id,owner,hardware_id,device_secret,name,model,firmware_version,fingerprint)
                        VALUES(?,?,?,?,?,?,?,?)""", (uid, code["owner"], device, secret, field(b, "name", model),
                        model, field(b, "firmware_version"), field(b, "fingerprint"))).rowcount, 409, "Hardware already enrolled")
            run("DELETE FROM enroll_codes WHERE code=?", (digest(key),))
            self.event(uid, "ENROLLED", model)
            return dict(device_id=uid, device_secret=secret)
        if action == "commands":
            items = [dict(x) for x in run("SELECT * FROM commands WHERE device=? AND status='pending' ORDER BY id", (device,))]
            run("UPDATE commands SET status='sent' WHERE device=? AND status='pending'", (device,))
            return dict(commands=[dict(x, status="sent") for x in items])
        if action == "command-result":
            cid = number(b, "id", 1, 2**63-1)
            cmd = self.one("SELECT * FROM commands WHERE device=? AND id=?", device, cid)
            require(cmd and cmd["status"] != "pending", 404, "Unknown command")
            if cmd["status"] == "sent":
                status = "failed" if b.get("failed") else "acked"
                detail = field(b, "detail")
                run("UPDATE commands SET status=?,result=?,acked_at=? WHERE id=?", (status, detail, now, cid))
                self.event(device, "COMMAND_ACK", cmd["type"]+" Â· "+detail)
            return {}
        if action == "events":
            lat = number(b, "lat", -90, 90) if "lat" in b else None
            lon = number(b, "lon", -180, 180) if "lon" in b else None
            self.event(device, field(b, "type"), field(b, "detail"), lat, lon)
            return {}
        require(action in ("heartbeat", "ble-sighting"), 404, "Unknown endpoint")
        lat, lon = number(b, "lat", -90, 90), number(b, "lon", -180, 180)
        acc = number(b, "accuracy", 0, 100000)
        rssi = None
        if action == "ble-sighting":
            target = self.one("SELECT * FROM devices WHERE hardware_id=? AND owner=?",
                              field(b, "target_hardware_id"), d["owner"])
            if not target or target["id"] == device or now-(target["last_seen"] or 0) <= 6:
                return {}
            device, source = target["id"], "ble_relay"
            rssi = number(b, "rssi", -150, 0)
            self.event(device, "BLE_RELAY", f"Nearby phone Â· {rssi} dBm", lat, lon)
        else:
            source = "gps"
            state = field(b, "state")
            count = number(b, "wipe_count", d["wipe_count"], 2**31)
            require(type(count) is int and state in ("active", "locked", "frp_locked", "stolen")
                    and b.get("source", "gps") == source)
            run("UPDATE devices SET last_seen=?,battery=?,network=?,state=?,wipe_count=?,stolen=?,alarm=? WHERE id=?",
                (now, number(b, "battery", 0, 100), field(b, "network"), state, count,
                 bool(b.get("stolen", state == "stolen")), bool(b.get("alarm")), device))
            if b.get("event"):
                self.event(device, field(b, "event"), "GPS fix Â· "+state, lat, lon)
        run("INSERT INTO locations VALUES(NULL,?,?,?,?,?,?,?)", (device, now, lat, lon, acc, source, rssi))
        run("UPDATE devices SET lat=?,lon=?,accuracy=?,source=?,fix_at=? WHERE id=?", (lat, lon, acc, source, now, device))
        return {} if rssi is not None else dict(state=state, wipe_count=count)


class BoundedServer(ThreadingHTTPServer):
    # Limit admission before spawning a thread. The absolute deadline also
    # covers a client that sends individual bytes before each idle timeout.
    deadline = 15

    def __init__(self, address, handler):
        self.slots = threading.BoundedSemaphore(32)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(5)
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def finish_request(self, request, client_address):
        try:
            super().finish_request(request, client_address)
        except ConnectionError:
            # The deadline or the peer can end a blocked read or write.
            pass

    def process_request_thread(self, request, client_address):
        def expire():
            try:
                request.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        timer = threading.Timer(self.deadline, expire)
        try:
            timer.start()
            super().process_request_thread(request, client_address)
        finally:
            timer.cancel()
            self.slots.release()


MAX_OWNERS = 64


def make_server(host="127.0.0.1", port=8000, database="aegis.db"):
    if host != "127.0.0.1":
        raise ValueError("Simulator is loopback only")
    if database != ":memory:":
        private_file(Path(database))
        for suffix in ("-journal", "-wal", "-shm"):
            sidecar = Path(str(database) + suffix)
            if sidecar.exists() or sidecar.is_symlink():
                protect(sidecar)
    http = BoundedServer((host, port), Handler)
    http.sim_origin = f"http://{host}" + (f":{http.server_port}" if http.server_port != 80 else "")
    http.auth_limits = {"/api/register": (deque(), 5), "/api/login": (deque(), 30)}
    http.hash_slots = threading.BoundedSemaphore(2)
    http.lock = threading.Lock()
    db = http.db = sqlite3.connect(database, check_same_thread=False)
    db.row_factory = sqlite3.Row
    if os.name == "nt" and database != ":memory:":
        # Keep the journal's protected ACL across commits instead of recreating
        # it with the parent directory's inherited permissions on every write.
        private_file(Path(str(database) + "-journal"))
        if db.execute("PRAGMA journal_mode=TRUNCATE").fetchone()[0] != "truncate":
            db.close()
            http.server_close()
            raise RuntimeError("Cannot protect the simulator rollback journal")
    db.executescript(SCHEMA)
    with db:
        salt = secrets.token_bytes(16)
        db.execute("INSERT OR IGNORE INTO owners VALUES(NULL,?,?,?)", (DEMO, salt, password("demo1234", salt)))
    return http


if __name__ == "__main__":
    with make_server(port=int(os.getenv("PORT", "8000")), database=os.getenv("AEGIS_DB", "aegis.db")) as server:
        print("AegisOS listening", server.server_address, flush=True)
        server.serve_forever()
