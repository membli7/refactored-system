"""Private AegisOS instance. Loopback dashboard and separate phone origin."""
import argparse
from collections import deque
import hmac
import base64
import getpass
from urllib.parse import urlsplit
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path

import pyotp
import qrcode
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from server import BoundedServer, Handler, SCHEMA, DEMO, digest, field, number, password, require, token

ROOT = Path(__file__).parent
DATA = ROOT / ".private"


def connect(path):
    db = sqlite3.connect(path, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA + """
    CREATE TABLE IF NOT EXISTS factors(owner INTEGER PRIMARY KEY REFERENCES owners,
        secret TEXT, last_step INTEGER DEFAULT -1);
    CREATE TABLE IF NOT EXISTS otp_budget(owner INTEGER PRIMARY KEY REFERENCES owners,
        attempts INTEGER NOT NULL, expires REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS phones(device TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,
        pub BLOB UNIQUE, seq INTEGER DEFAULT 0, last_hash TEXT);
    CREATE TABLE IF NOT EXISTS audit(owner INTEGER, at REAL, action TEXT, device TEXT);
    """)
    return db


def add_owner(db, email, pw, secret):
    email = email.lower().strip()
    if email == DEMO or not 3 <= len(email) <= 150 or "@" not in email or not 12 <= len(pw.strip()) <= 512:
        raise ValueError("Use a private email and a password of 12–512 characters.")
    salt = os.urandom(16)
    with db:
        uid = db.execute("INSERT INTO owners VALUES(NULL,?,?,?)", (email, salt, password(pw, salt))).lastrowid
        db.execute("INSERT INTO factors(owner,secret) VALUES(?,?)", (uid, secret))


class PrivateHandler(Handler):
    def end_headers(self):
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def handle_request(self):
        # Reject cross-origin requests, including alternate DNS names resolving to loopback.
        if (self.headers.get("Host") != urlsplit(self.server.origin).netloc or
                self.headers.get("Origin", self.server.origin) != self.server.origin):
            return self.respond(403, {})
        if self.command == "GET" and self.path in ("/", "/private.css", "/"+self.page+".js"):
            asset = ROOT / "dashboard" / (self.path[1:] or self.page+".html")
            mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}[asset.suffix]
            return self.respond(200, asset.read_bytes(), mime)
        if self.path not in ("/pair", "/fix", "/preview") and not self.path.startswith("/api/"):
            return self.respond(404, {})
        super().handle_request()

    do_GET = do_POST = do_DELETE = handle_request


class PhoneAPI(PrivateHandler):
    page = "phone"

    def route(self, path, b, raw):
        require(self.command == "POST" and self.path in ("/pair", "/fix", "/preview"), 404)
        now = time.time()
        run = self.db.execute
        if path in ("/pair", "/preview"):
            code = digest(field(b, "code"))
            owner = self.one("""SELECT owners.* FROM owners JOIN enroll_codes ON owners.id=enroll_codes.owner
                             WHERE code=? AND expires>?""", code, now)
            if path == "/preview":
                require(owner, 401, "Invalid or expired pairing code")
                return dict(owner=owner["email"])
            require(owner and owner["email"] == field(b, "owner"), 401, "Invalid or expired pairing")
            pub = base64.b64decode(field(b, "key"), validate=True)
        else:
            uid = field(b, "device")
            phone = self.one("SELECT * FROM phones WHERE device=?", uid)
            require(phone, 401, "Unlinked")
            pub = phone["pub"]
        try:
            key = serialization.load_der_public_key(pub)
            require(isinstance(key, ec.EllipticCurvePublicKey) and isinstance(key.curve, ec.SECP256R1))
            sig = base64.b64decode(self.headers.get("X-Signature", ""), validate=True)
            require(len(sig) == 64, 403)
            sig = encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
            key.verify(sig, path.encode()+b"\n"+raw, ec.ECDSA(hashes.SHA256()))
        except (UnsupportedAlgorithm, InvalidSignature, ValueError):
            require(False, 403, "Invalid signature")
        if path == "/pair":
            uid = token()
            model = field(b, "model")
            require(not self.one("SELECT device FROM phones WHERE pub=?", pub), 409)
            run("INSERT INTO devices(id,owner,name,model,hardware_id) VALUES(?,?,?,?,?)",
                (uid, owner["id"], model, model, uid))
            run("INSERT INTO phones(device,pub) VALUES(?,?)", (uid, pub))
            run("DELETE FROM enroll_codes WHERE code=?", (code,))
            run("INSERT INTO audit VALUES(?,?,?,?)", (owner["id"], now, "paired", uid))
            return dict(device=uid)
        seq = number(b, "seq", 1, 2**63-1)
        require(type(seq) is int)
        fingerprint = digest(raw.decode())
        if seq == phone["seq"] and phone["last_hash"] == fingerprint:
            return dict(seq=seq)
        require(seq == phone["seq"]+1, 409, "Out of order")
        at = number(b, "at", 1, now+30)
        lat, lon = number(b, "lat", -90, 90), number(b, "lon", -180, 180)
        accuracy = number(b, "accuracy", 0, 100000)
        source = field(b, "source")
        require(source in ("gps", "network", "fused", "browser"))
        run("INSERT INTO locations VALUES(NULL,?,?,?,?,?,?,NULL)", (uid, at, lat, lon, accuracy, source))
        run("UPDATE phones SET seq=?,last_hash=? WHERE device=?", (seq, fingerprint, uid))
        run("UPDATE devices SET last_seen=? WHERE id=?", (now, uid))
        run("""UPDATE devices SET fix_at=?,lat=?,lon=?,accuracy=?,source=?,network=?,battery=?
               WHERE id=? AND (fix_at IS NULL OR fix_at<=?)""",
            (at, lat, lon, accuracy, source, field(b, "network"), number(b, "battery", 0, 100) if b.get("battery") is not None else None, uid, at))
        return dict(seq=seq)


class Console(PrivateHandler):
    page = "private"

    def dispatch(self, path, body, raw):
        if self.command != "POST" or path != "/api/login":
            return super().dispatch(path, body, raw)
        email = field(body, "email").lower()
        field(body, "password")
        server = self.server
        require(server.hash_slots.acquire(blocking=False), 429, "Login busy")
        try:
            with server.lock:
                now = time.monotonic()
                attempts = server.login_attempts
                while attempts and attempts[0] <= now - 60:
                    attempts.popleft()
                require(len(attempts) < 30, 429, "Try later")
                attempts.append(now)
                user = self.one("SELECT * FROM owners WHERE email=?", email)
            digest_bytes = password(body["password"], user["salt"] if user else bytes(16))
            require(user and hmac.compare_digest(digest_bytes, user["digest"]), 401, "Invalid credentials")
            with server.lock:
                return self.verify_factor(user, field(body, "otp"))
        finally:
            server.hash_slots.release()

    def verify_factor(self, user, code):
        uid = user["id"]
        now = time.time()
        # Commit the reservation separately so rejected codes cannot roll it back.
        with self.db:
            attempt = self.db.execute("""INSERT INTO otp_budget VALUES(?,1,?)
                ON CONFLICT(owner) DO UPDATE SET
                attempts=CASE WHEN expires<=? THEN 1 ELSE attempts+1 END,
                expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END
                WHERE expires<=? OR attempts<5""", (uid, now+900, now, now, now))
            require(attempt.rowcount == 1, 429, "Try later")
        with self.db:
            row = self.one("SELECT * FROM factors WHERE owner=?", uid)
            require(row, 401, "Invalid credentials")
            factor = pyotp.TOTP(row["secret"])
            current = int(now // factor.interval)
            step = next((s for s in (current, current - 1)
                         if s > row["last_step"] and factor.verify(code, for_time=s * factor.interval)), None)
            require(step is not None, 401, "Invalid or already used authenticator code")
            self.db.execute("UPDATE factors SET last_step=? WHERE owner=?", (step, uid))
            self.db.execute("DELETE FROM otp_budget WHERE owner=?", (uid,))
            return self.issue_session(user)

    def route(self, path, b, raw):
        run = self.db.execute
        now = time.time()
        post = self.command == "POST"
        auth = self.headers.get("Authorization", "")
        session = digest(auth.removeprefix("Bearer "))
        user = self.one("SELECT owners.* FROM owners JOIN sessions ON owners.id=sessions.owner WHERE token=? AND expires>?", session, now)
        require(auth.startswith("Bearer ") and user, 401, "Sign in again")
        owner = user["id"]
        if post and path == "/api/enroll-code":
            run("DELETE FROM enroll_codes WHERE owner=? OR expires<=?", (owner, now))
            code = secrets.token_hex(8)
            run("INSERT INTO enroll_codes VALUES(?,?,?)", (digest(code), owner, now+600))
            qr = qrcode.QRCode(box_size=1)
            qr.add_data(self.server.url + "/#" + code)
            run("INSERT INTO audit VALUES(?,?,?,NULL)", (owner, now, "pairing code issued"))
            return dict(url=self.server.url, code=code, matrix=qr.get_matrix(), expires=now+600)
        if post and path == "/api/revoke":
            run("DELETE FROM sessions WHERE owner=? AND token<>?", (owner, session))
            run("DELETE FROM enroll_codes WHERE owner=?", (owner,))
            run("INSERT INTO audit VALUES(?,?,?,NULL)", (owner, now, "other sessions revoked"))
            return {}
        if self.command == "GET" and path == "/api/devices":
            return [dict(d, _online=bool(d["last_seen"] and now-d["last_seen"] <= 90), live=bool(d["fix_at"] and now-d["fix_at"] <= 90)) for d in super().route(path,b,raw)]
        if self.command == "GET" and path == "/api/audit":
            return [dict(r) for r in run("SELECT * FROM audit WHERE owner=? ORDER BY at DESC LIMIT 30", (owner,))]
        if self.command == "DELETE" and path.startswith("/api/devices/"):
            result = super().route(path,b,raw)
            run("INSERT INTO audit VALUES(?,?,?,?)", (owner, now, "unlinked", path[13:]))
            return result
        if (post and path == "/api/logout") or (self.command == "GET" and
                (path == "/api/me" or path.startswith("/api/devices/") and path.endswith("/history"))):
            return super().route(path,b,raw)
        require(False, 404)


def serve(db, phone_url=None, ports=(8765, 8766)):
    if phone_url:
        parts = urlsplit(phone_url)
        if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                or phone_url != "https://"+parts.netloc):
            raise ValueError("Use an HTTPS origin without a path")
    ui = BoundedServer(("127.0.0.1", ports[0]), Console)
    phone = BoundedServer(("127.0.0.1", ports[1]), PhoneAPI)
    ui.login_attempts = deque()
    ui.hash_slots = threading.BoundedSemaphore(2)
    ui.origin = f"http://127.0.0.1:{ui.server_port}"
    ui.db = phone.db = db
    ui.lock = phone.lock = threading.Lock()
    ui.url = phone.origin = phone_url or f"http://127.0.0.1:{phone.server_port}"
    return ui, phone


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--add-owner")
    parser.add_argument("--phone-url")
    args = parser.parse_args()
    DATA.mkdir(mode=0o700, exist_ok=True)
    db = connect(DATA / "phones.db")
    if args.add_owner:
        pw = getpass.getpass("Private password (12+ characters): ")
        secret = pyotp.random_base32()
        print("Store this setup key in an independent authenticator:", secret)
        if not pyotp.TOTP(secret).verify(input("Confirm six-digit code: ").strip()):
            raise SystemExit("Invalid code. No owner created.")
        add_owner(db, args.add_owner, pw, secret)
    if not db.execute("SELECT 1 FROM owners").fetchone():
        raise SystemExit("Run with --add-owner your@email first.")
    ui, phone = serve(db, args.phone_url)
    with ui, phone:
        print("Laptop http://127.0.0.1:8765   Phone", ui.url, flush=True)
        threading.Thread(target=phone.serve_forever, daemon=True).start()
        ui.serve_forever()
