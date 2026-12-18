import base64
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import json
from pathlib import Path
import shutil
import subprocess
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request

try:
    import pyotp
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec, utils
except ImportError as error:
    raise unittest.SkipTest("Install requirements-phone.txt") from error

from private_server import add_owner, connect, serve


class PrivateTest(unittest.TestCase):
    def setUp(self):
        self.db = connect(":memory:")
        self.addCleanup(self.db.close)
        self.ui, self.phone = serve(self.db, ports=(0, 0))
        for server in (self.ui, self.phone):
            threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.owner = self.account("me@example.org")

    def account(self, email):
        secret = pyotp.random_base32()
        pw = "temporary-test-password"
        add_owner(self.db, email, pw, secret)
        self.login = dict(email=email, password=pw, otp=pyotp.TOTP(secret).at(int(time.time())-2))
        return self.call("/api/login", self.login)["token"]

    def call(self, path, data=None, session=None, status=200, method=None, sign=False, phone=False, **headers):
        body = json.dumps(data).encode() if data is not None else None
        if session:
            headers["Authorization"] = "Bearer "+session
        if sign:
            signature = self.key.sign(path.encode()+b"\n"+body, ec.ECDSA(hashes.SHA256()))
            raw = b"".join(x.to_bytes(32, "big") for x in utils.decode_dss_signature(signature))
            headers["X-Signature"] = base64.b64encode(raw).decode()
        server = self.phone if phone or sign else self.ui
        req = Request(server.origin+path, body, headers, method=method)
        try:
            res = build_opener(ProxyHandler({})).open(req, timeout=5)
        except HTTPError as exc:
            res = exc
        with res:
            raw = res.read()
            self.assertEqual(status, res.code, raw)
            return json.loads(raw) if res.headers.get_content_type() == "application/json" else raw

    def test_pair_sync_and_unlink(self):
        other = self.account("other@example.org")
        qr = self.call("/api/enroll-code", {}, self.owner)
        self.assertTrue(qr["matrix"])
        preview = self.call("/preview", dict(code=qr["code"]), phone=True)
        self.assertEqual(preview["owner"], "me@example.org")
        key = self.key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        pair = dict(**preview, code=qr["code"], key=base64.b64encode(key).decode(), model="Test")
        self.call("/pair", pair, phone=True, status=403)
        uid = self.call("/pair", pair, sign=True)["device"]
        self.call("/pair", pair, sign=True, status=401)
        path = "/api/devices/"+uid
        self.assertEqual([], self.call("/api/devices", session=other))
        self.call(path+"/history", session=other, status=404)
        self.call(path, method="DELETE", session=other, status=404)
        for who in (self.owner, other):
            self.call(path+"/commands", {"type":"LOCK"}, who, status=404)
        now = time.time()
        fix = dict(device=uid, seq=1, lat=-1.2, lon=36.8, accuracy=12, source="browser",
                   battery=None, network="offline", at=now-600)
        self.call("/fix", fix, phone=True, status=403)
        self.call("/fix", dict(fix, seq=2), sign=True, status=409)
        self.call("/fix", dict(fix, lat=99), sign=True, status=400)
        self.call("/fix", fix, sign=True)
        self.call("/fix", fix, sign=True)
        self.assertFalse(self.call("/api/devices", session=self.owner)[0]["live"])
        self.call("/fix", dict(fix, seq=2, at=now), sign=True)
        self.call("/fix", fix, sign=True, status=409)
        self.assertTrue(self.call("/api/devices", session=self.owner)[0]["live"])
        history = self.call(path+"/history", session=self.owner)
        self.assertEqual([now, now-600], [x["at"] for x in history])
        self.call(path, session=self.owner, method="DELETE")
        self.call("/fix", fix, sign=True, status=401)
        self.assertEqual(0, self.db.execute("SELECT count(*) FROM locations").fetchone()[0])

    @unittest.skipUnless(shutil.which("node"), "Node 22+ required")
    def test_browser_queue(self):
        qr = self.call("/api/enroll-code", {}, self.owner)
        subprocess.run(["node", Path(__file__).with_name("phone_flow.cjs"), self.phone.origin, qr["code"]],
                       check=True, timeout=20)
        phone, = self.call("/api/devices", session=self.owner)
        self.assertTrue(phone["live"])
        fixes = self.call("/api/devices/"+phone["id"]+"/history", session=self.owner)
        self.assertEqual(len(fixes), 2)
        self.assertGreater(fixes[0]["at"] - fixes[1]["at"], 190)

    def test_private_limits(self):
        self.call("/api/login", dict(self.login, password="wrong"), status=401)
        self.assertIsNone(self.db.execute("SELECT * FROM otp_budget").fetchone())
        for _ in range(5):
            self.call("/api/login", dict(self.login, otp="invalid"), status=401)
        row = self.db.execute("SELECT attempts,expires FROM otp_budget").fetchone()
        self.assertEqual(row["attempts"], 5)
        with self.db:
            self.db.execute("UPDATE factors SET last_step=-1")
        self.call("/api/login", self.login, status=429)
        self.assertEqual(row["expires"], self.db.execute("SELECT expires FROM otp_budget").fetchone()[0])
        self.assertEqual(self.db.execute("SELECT count(*) FROM sessions").fetchone()[0], 1)
        with self.db:
            self.db.execute("UPDATE otp_budget SET expires=0")
        self.assertIn("token", self.call("/api/login", self.login))
        self.assertIsNone(self.db.execute("SELECT * FROM otp_budget").fetchone())
        self.ui.login_attempts.extend([time.monotonic()] * 30)
        with patch("private_server.password") as kdf:
            self.call("/api/login", self.login, status=429)
            kdf.assert_not_called()

    def test_private_hashing_does_not_lock_database(self):
        started = threading.Barrier(3, timeout=3)
        release = threading.Event()

        def slow(*args):
            started.wait()
            self.assertTrue(release.wait(4))
            return bytes(32)

        with patch("private_server.password", slow), ThreadPoolExecutor(2) as pool:
            tasks = [pool.submit(self.call, "/api/login", self.login, status=401) for _ in range(2)]
            try:
                started.wait()
                self.call("/api/login", self.login, status=429)
                self.call("/api/me", session=self.owner)
            finally:
                release.set()
            for task in tasks:
                task.result()

    def test_boundaries(self):
        self.assertIn(b"private.js", self.call("/"))
        self.assertIn(b"phone.js", self.call("/", phone=True))
        self.call("/api/login", self.login, status=401)
        self.call("/api/register", {}, status=401)
        self.call("/api/login", {}, phone=True, status=404)
        self.call("/api/login", {}, Origin="https://other.example", status=403)
        self.call("/api/device/enroll", {}, status=401)
        self.call("/api/login", dict(email="demo@aegis.os", password="demo1234"), status=401)
        qr = self.call("/api/enroll-code", {}, self.owner)
        with self.db:
            self.db.execute("UPDATE enroll_codes SET expires=0")
            self.db.execute("UPDATE factors SET last_step=-1")
        self.call("/preview", dict(code=qr["code"]), phone=True, status=401)
        second = self.call("/api/login", self.login)["token"]
        self.call("/api/revoke", {}, second)
        self.call("/api/me", session=self.owner, status=401)
