import contextlib
import hashlib
import hmac
import io
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from agent import Phone, args, read, request
from server import make_server


class System(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.http = make_server("127.0.0.1", 0, ":memory:")
        cls.base = "http://127.0.0.1:%d" % cls.http.server_port
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.http.db.close)
        cls.addClassCleanup(cls.http.server_close)
        cls.addClassCleanup(cls.http.shutdown)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for attempts, _ in self.http.auth_limits.values():
            attempts.clear()  # Independent simulated minute for each test case.
        self.email = self._testMethodName+"@test.example"
        self.login = dict(email=self.email, password="unique-demo")
        self.token = request(self.base, "/api/register", self.login)["token"]
        self.phone = self.boot("primary")
        self.uid = self.phone.i["device_id"]
        self.path = "/api/devices/"+self.uid

    def boot(self, name, *flags):
        phone = Phone(args(["--data-dir", str(self.root/name), "run", "--server", self.base,
                            "--hardware-id", self.email+"-"+name, "--owner-email", self.email,
                            "--owner-password", self.login["password"], *flags]))
        phone.boot()
        return phone

    def api(self, suffix="", body=None, **kw):
        return request(self.base, self.path+suffix, body, self.token, **kw)

    def command(self, kind):
        return self.api("/commands", dict(type=kind))

    @contextlib.contextmanager
    def rejects(self, expected):
        with self.assertRaises(HTTPError) as err:
            yield
        err.exception.close()
        self.assertEqual(err.exception.code, expected)

    def test_accounts_and_logout(self):
        self.assertEqual(request(self.base, "/api/me", token=self.token)["email"], self.email)
        with self.rejects(401):
            request(self.base, "/api/login", dict(self.login, password="incorrect"))
        request(self.base, "/api/logout", {}, self.token)
        with self.rejects(401):
            request(self.base, "/api/me", token=self.token)

    def test_enrollment(self):
        self.assertNotIn("device_secret", self.api())
        self.assertEqual(self.api("/events")[0]["type"], "ENROLLED")
        with self.rejects(409):
            self.boot("other", "--hardware-id", self.phone.i["hardware_id"])
        code = request(self.base, "/api/enroll-code", {}, self.token)["code"]
        data = dict(code=code, model="Lab", hardware_id="unique", fingerprint="mock", firmware_version="1")
        for hw in ["unique", "another"]:
            signer = dict(device_id=hw, device_secret=code)
            if hw == "unique":
                request(self.base, "/api/device/enroll", data, identity=signer)
            else:
                with self.rejects(401):
                    request(self.base, "/api/device/enroll", dict(data, hardware_id=hw), identity=signer)

    def test_isolation(self):
        other = request(self.base, "/api/login", dict(email="demo@aegis.os", password="demo1234"))["token"]
        self.assertEqual(request(self.base, "/api/devices", token=other), [])
        for suffix, method in [("", "GET"), ("/events", "GET"), ("/history", "GET"),
                               ("/commands", "GET"), ("/commands", "POST"), ("", "DELETE")]:
            with self.rejects(404):
                request(self.base, self.path+suffix, {"type":"LOCK"} if method=="POST" else None, other, method=method)
        self.api(method="DELETE")
        with self.rejects(401):
            self.phone.send("commands", {})

    def test_signature_and_replay(self):
        forged = dict(self.phone.i, device_secret="wrong key")
        for signer, stamp in [(forged, None), (self.phone.i, int(time.time())-301)]:
            with self.rejects(401):
                request(self.base, "/api/device/heartbeat", {}, identity=signer, stamp=stamp)
        stamp = str(int(time.time()))
        message = f"POST\n/api/device/commands\n{stamp}\n{{}}".encode()
        sig = hmac.new(self.phone.i["device_secret"].encode(), message, hashlib.sha256).hexdigest()
        req = Request(self.base+"/api/device/commands", b"{}", {
            "X-Timestamp": stamp, "X-Device-Id": self.uid, "X-Signature": sig})
        with urlopen(req) as response:
            self.assertEqual(response.status, 200)
        with self.rejects(401):
            urlopen(req)

    def test_commands(self):
        with self.rejects(400):
            self.command("RUN_SHELL")
        cmd = self.command("LOCK")
        self.assertEqual(cmd["status"], "pending")
        phone = self.phone
        sent = phone.send("commands", {})["commands"][0]
        self.assertEqual((sent["id"], sent["status"]), (cmd["id"], "sent"))
        self.assertEqual(phone.send("commands", {})["commands"], [])
        phone.send("command-result", dict(id=cmd["id"], detail="OK"))
        ack = self.api("/commands")[0]
        self.assertEqual(ack["status"], "acked")
        self.assertTrue(ack["acked_at"])
        self.assertEqual([e["type"] for e in self.api("/events?limit=2")], ["COMMAND_ACK", "COMMAND_QUEUED"])

    def test_factory_wipe_original_secret(self):
        p = self.phone
        original = read(p.identity)
        self.assertTrue((p.user/"profile.json").exists())
        self.command("FACTORY_WIPE")
        p.tick()
        self.assertEqual([x.name for x in p.user.iterdir()], ["setup_pending.json"])
        self.assertEqual(read(p.identity)["device_secret"], original["device_secret"])
        restarted = self.boot("primary")
        restarted.i["device_secret"] = original["device_secret"]
        self.assertEqual(restarted.heartbeat(), {"state":"frp_locked", "wipe_count":1})
        self.assertTrue(self.api()["_online"])
        events = {e["type"]: e for e in self.api("/events")}
        self.assertIsNotNone(events["WIPE_SURVIVED"]["lat"])
        self.assertIn("FRP_BLOCKED", events)
        for cmd in ["LOCK", "MARK_STOLEN", "MARK_FOUND"]:
            self.command(cmd)
            restarted.tick()
            self.assertEqual(self.api()["state"], "frp_locked")
        self.command("UNLOCK")
        restarted.tick()
        self.assertTrue((p.user/"profile.json").exists())
        self.assertEqual(self.api()["state"], "active")
        self.assertIn("FRP_RELEASED", [e["type"] for e in self.api("/events")])

    def test_ble_and_reconnect(self):
        p = self.phone
        p.a.radio_dir = str(self.root/"radio")
        helper = self.boot("helper", "--relay-for", p.i["hardware_id"], "--radio-dir", p.a.radio_dir)
        p.tick()
        helper.tick()
        self.assertEqual(len(self.api("/history")), 1)
        self.command("GO_OFFLINE")
        p.tick()
        self.assertGreater(p.queue.stat().st_size, 0)
        with self.http.lock, self.http.db:
            self.http.db.execute("UPDATE devices SET last_seen=last_seen-20 WHERE id=?", (self.uid,))
        helper.tick()
        self.assertEqual(self.api()["source"], "ble_relay")
        self.assertEqual(self.api("/history?limit=1")[0]["lat"], helper.lat)
        self.assertFalse(self.api()["_online"])
        self.command("COME_ONLINE")
        p.tick()
        self.assertEqual(p.queue.stat().st_size, 0)
        self.assertEqual(self.api()["source"], "gps")
        self.assertTrue(self.api()["_online"])
        self.assertIn("GO_OFFLINE", [x["type"] for x in self.api("/events")])

    def test_stolen_and_actions(self):
        p = self.boot("primary", "--scenario", "stolen")
        self.assertTrue(self.api()["stolen"])
        self.assertIn("SIM_CHANGED", [e["type"] for e in self.api("/events")])
        for kind in ["LOCATE", "MARK_FOUND", "LOCK", "PLAY_ALARM"]:
            self.command(kind)
        p.tick()
        self.assertTrue(self.api()["alarm"])
        self.assertEqual(self.api()["state"], "locked")
        self.command("STOP_ALARM")
        p.tick()
        self.assertFalse(self.api()["alarm"])
        self.assertIn("LOCATE", [e["type"] for e in self.api("/events")])

    def test_outage_wipe_then_restart(self):
        p = self.phone
        with patch("agent.urlopen", side_effect=ConnectionRefusedError):
            p.tick()
            p.factory_wipe()
        self.assertEqual(len(p.queue.read_bytes().splitlines()), 3)
        self.assertEqual(self.api("/history"), [])
        restarted = self.boot("primary")
        restarted.tick()
        self.assertEqual(restarted.queue.stat().st_size, 0)
        self.assertEqual(self.api()["state"], "frp_locked")
        self.assertEqual(len(self.api("/history")), 3)
        self.assertEqual(self.api("/events")[0]["type"], "FRP_BLOCKED")

    def test_rotating_beacon(self):
        p = self.phone
        radio = self.root/"radio"
        p.a.radio_dir = str(radio)
        with patch("agent.time.time", return_value=100):
            p.radio()
        path = next(radio.iterdir())
        first = read(path)["beacon"]
        with patch("agent.time.time", return_value=110):
            p.radio()
        self.assertNotEqual(first, read(path)["beacon"])

    def test_local_wipe_and_status(self):
        p = Phone(args(["wipe", "--data-dir", str(self.root/"primary")]))
        p.boot()
        p.factory_wipe()
        self.phone.tick()
        self.assertEqual(self.phone.i["state"], "frp_locked")
        self.assertEqual(p.queue.stat().st_size, 0)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            p.status()
        self.assertIn("wipe_count 1", output.getvalue())
        self.assertNotIn(p.i["device_secret"], output.getvalue())
        self.assertIn(self.email, output.getvalue())
        (p.user/"unexpected").touch()
        with self.assertRaises(ValueError):
            p.factory_wipe()
        self.assertTrue((p.user/"unexpected").exists())
