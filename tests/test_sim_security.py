"""Regression tests for the synthetic lab only. No external services."""
import os
from pathlib import Path
import tempfile
import threading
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
