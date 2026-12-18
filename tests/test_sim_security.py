"""Regression tests for the synthetic lab only. No external services."""
import os
import re
import socket
from pathlib import Path
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

import agent
import server


class SimulatorSecurity(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "lab.db"
        self.http = server.make_server(port=0, database=self.db)
        self.base = self.http.sim_origin
        threading.Thread(target=self.http.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(self.http.db.close)
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.shutdown)

    def rejected(self, status, func, *args):
        with self.assertRaises(HTTPError) as err:
            func(*args)
        err.exception.close()
        self.assertEqual(err.exception.code, status)

    def test_budget_and_capacity_before_hash(self):
        with patch("server.password", return_value=b"test") as kdf:
            for path in ("/api/register", "/api/login"):
                attempts, limit = self.http.auth_limits[path]
                attempts.extend([server.time.monotonic()] * limit)
                self.rejected(429, agent.request, self.base, path,
                              dict(email="test@example.org", password="password"))
                attempts.clear()
            with patch("server.MAX_OWNERS", 1):
                self.rejected(429, agent.request, self.base, "/api/register",
                              dict(email="test@example.org", password="password"))
            kdf.assert_not_called()
            self.assertEqual(self.http.db.execute("SELECT count(*) FROM owners").fetchone()[0], 1)

    def test_registration_window_resets(self):
        attempts, limit = self.http.auth_limits["/api/register"]
        with patch("server.password", return_value=b"test") as kdf:
            for i in range(limit):
                agent.request(self.base, "/api/register", dict(email=f"{i}@lab", password="password"))
            body = dict(email="next@lab", password="password")
            self.rejected(429, agent.request, self.base, "/api/register", body)
            self.assertEqual(kdf.call_count, limit)
            attempts[0] -= 61
            self.assertIn("token", agent.request(self.base, "/api/register", body))

    def test_hash_work_does_not_block_dashboard(self):
        login = dict(email=server.DEMO, password="demo1234")
        token = agent.request(self.base, "/api/login", login)["token"]
        started = threading.Barrier(3, timeout=3)
        release = threading.Event()

        def slow_hash(*args):
            started.wait()
            if not release.wait(5):
                raise TimeoutError("dashboard blocked")
            return b"test"

        with patch("server.password", slow_hash), ThreadPoolExecutor(2) as pool:
            jobs = [pool.submit(agent.request, self.base, "/api/register",
                                dict(email=f"{i}@lab", password="password")) for i in range(2)]
            try:
                started.wait()
                self.rejected(429, agent.request, self.base, "/api/login", login)
                self.assertEqual(agent.request(self.base, "/api/me", token=token)["email"], server.DEMO)
            finally:
                release.set()
            for job in jobs:
                self.assertIn("token", job.result())

    def test_deadline_and_admission(self):
        self.http.deadline = 0.5
        self.http.slots = threading.BoundedSemaphore(1)
        with socket.create_connection(self.http.server_address, timeout=2) as conn:
            conn.sendall(("POST /api/login HTTP/1.1\r\nHost: " + self.base[7:] +
                          "\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n{").encode())
            # Wait until the first worker owns the only slot.
            for _ in range(100):
                if not self.http.slots.acquire(blocking=False):
                    break
                self.http.slots.release()
                time.sleep(0.002)
            else:
                self.fail("Request was never admitted")
            with socket.create_connection(self.http.server_address, timeout=2) as extra:
                self.assertEqual(extra.recv(1), b"")
            self.assertEqual(conn.recv(1), b"")
        self.assertTrue(self.http.slots.acquire(timeout=2))
        self.http.slots.release()
        with agent.urlopen(self.base + "/") as result:
            self.assertEqual(result.status, 200)

    def test_dashboard_integrity(self):
        with agent.urlopen(self.base + "/") as result:
            page = result.read().decode()
            policy = result.headers["Content-Security-Policy"]
        self.assertIn("default-src 'none'", policy)
        scripts = next(rule for rule in policy.split(";") if "script-src" in rule)
        self.assertNotIn("unpkg", scripts)
        self.assertNotIn("unsafe-inline", scripts)
        for ext, key in (("js", "20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo="),
                         ("css", "p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=")):
            tag = next(line for line in page.splitlines() if "leaflet."+ext in line)
            self.assertIn('integrity="sha256-'+key+'"', tag)
            self.assertIn('crossorigin="anonymous"', tag)
            if ext == "js":
                self.assertIn("'sha256-"+key+"'", scripts)

    def test_android_build_inputs(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/phase1.yml").read_text()
        actions = re.findall(r"uses:\s*(\S+)", workflow)
        self.assertTrue(actions)
        for action in actions:
            self.assertRegex(action, r"@[0-9a-f]{40}$")
        self.assertRegex(workflow, r"[0-9a-f]{64}  gradle.zip")
        self.assertLess(workflow.index("sha256sum --check"), workflow.index("unzip"))
        self.assertLess(workflow.index("unzip"), workflow.index("assembleDebug"))

    def test_local_transport(self):
        self.assertEqual(self.http.server_address[0], "127.0.0.1")
        with self.assertRaises(ValueError):
            server.make_server("0.0.0.0", 0, ":memory:")
        for header in ({"Host": "foreign.invalid"}, {"Origin": "https://foreign.invalid"},
                       {"Sec-Fetch-Site": "cross-site"}):
            self.rejected(403, agent.urlopen, Request(self.base + "/", headers=header))
        with patch("agent.urlopen") as send:
            for url in ("http://example.org", "http://127.0.0.1@foreign.invalid", "http://localhost"):
                with self.assertRaises(ValueError):
                    agent.request(url, "/api/login", {})
            send.assert_not_called()
        with agent.urlopen(self.base + "/app.js") as res:
            script = res.read()
        self.assertNotIn(b"localStorage.aegis", script)
        self.assertIn(b'redirect:"error"', script)

    def assert_private(self, path):
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes
            api = ctypes.WinDLL("advapi32", use_last_error=True)
            buf = ctypes.create_string_buffer(4096)
            size = wintypes.DWORD()
            self.assertTrue(api.GetFileSecurityW(str(path), 4, buf, len(buf), ctypes.byref(size)))
            value = wintypes.LPWSTR()
            self.assertTrue(api.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                buf, 1, 4, ctypes.byref(value), None))
            try:
                self.assertIn(value.value, ("D:P(A;;FA;;;OW)", "D:P(A;OICI;FA;;;OW)"))
            finally:
                ctypes.windll.kernel32.LocalFree(value)
        else:
            self.assertEqual(path.stat().st_mode & 0o777, 0o700 if path.is_dir() else 0o600)

    def test_private_files_and_restart(self):
        old = os.umask(0)
        self.addCleanup(os.umask, old)
        self.assert_private(self.db)
        if os.name == "nt":
            self.assert_private(Path(str(self.db) + "-journal"))
        phone = agent.Phone(agent.args(["--data-dir", str(self.root / "phone"), "--server", self.base]))
        phone.boot()
        phone.until = agent.time.monotonic() + 10
        phone.heartbeat()
        phone.until = 0
        phone.flush()
        agent.write(phone.identity, phone.i)
        for item in (phone.fw.parent, phone.fw, phone.user, phone.identity, phone.config, phone.log,
                     phone.queue, phone.user / "profile.json", phone.user / "photos.txt"):
            self.assert_private(item)
        if os.name != "nt":
            phone.identity.chmod(0o644)
            phone.fw.chmod(0o755)
        agent.Phone(phone.a)
        self.assert_private(phone.identity)
        self.assert_private(phone.fw)

    def test_linked_database_rejected(self):
        alias = self.root / "alias.db"
        os.link(self.db, alias)
        with self.assertRaises(PermissionError):
            server.make_server(port=0, database=alias)
