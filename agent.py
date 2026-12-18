"""Visible synthetic phone. No access to physical sensors, firmware or radios."""
import argparse
import hashlib
import hmac
import json
import math
import random
import secrets
import shutil
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

from sim_storage import atomic_write, private_dir, private_file, protect


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


urlopen = build_opener(ProxyHandler({}), NoRedirect()).open


def request(server, path, body=None, token=None, identity=None, method=None, stamp=None):
    target = urlsplit(server)
    if (target.scheme != "http" or target.hostname != "127.0.0.1"
            or target.netloc != "127.0.0.1" + (f":{target.port}" if target.port else "")
            or target.path not in ("", "/") or target.query or target.fragment
            or not path.startswith("/api/")):
        raise ValueError("Simulator requires a local http://127.0.0.1 origin")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if identity:
        body = dict(body, nonce=secrets.token_hex(12))
    raw = json.dumps(body).encode() if body is not None else None
    if identity:
        stamp = str(stamp or int(time.time()))
        msg = f"POST\n{path}\n{stamp}\n".encode() + raw
        sig = hmac.new(identity["device_secret"].encode(), msg, "sha256").hexdigest()
        headers.update({"X-Device-Id": identity["device_id"], "X-Timestamp": stamp,
                        "X-Signature": sig})
    with urlopen(Request(server.rstrip("/") + path, raw, headers, method=method), timeout=4) as res:
        return json.load(res)


def write(path, value):
    atomic_write(path, json.dumps(value, indent=2).encode())


def append(path, item):
    private_file(path)
    with path.open("a", encoding="utf8") as f:
        print(json.dumps(item), file=f)


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def args(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["run", "status", "wipe"], nargs="?", default="run")
    p.add_argument("--demo-owner", action="store_true")
    for flag, default in [("owner-email", None), ("owner-password", None), ("hardware-id", None),
                          ("name", "Demo phone"), ("model", "Aegis One"), ("server", None),
                          ("data-dir", "phone_os"), ("relay-for", None), ("radio-dir", None)]:
        p.add_argument("--"+flag, default=default)
    for flag, default in [("home-lat", -1.2921), ("home-lon", 36.8219), ("speed", 1),
                          ("battery", 92), ("offline-seconds", 24), ("interval", 2)]:
        p.add_argument("--"+flag, type=float, default=default)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--scenario", choices=["normal", "stolen"], default="normal")
    a = p.parse_intermixed_args(argv)
    if not (0 < a.interval and 0 <= a.battery <= 100 and a.speed >= 0 and a.offline_seconds >= 0
            and abs(a.home_lat) <= 89.98 and abs(a.home_lon) <= 179.98):
        p.error("Check interval, battery, speed, offline duration and coordinates")
    return a


class Phone:
    def __init__(self, a):
        self.a = a
        root = Path(a.data_dir).absolute()
        self.fw, self.user = root/"firmware", root/"userdata"
        self.identity, self.config = self.fw/"identity.json", self.fw/"config.json"
        self.queue, self.log = self.fw/"queue.jsonl", self.fw/"boot_log.jsonl"
        if root.is_symlink() or root.resolve() != root:
            raise ValueError("Unsafe simulator root")
        for directory in (self.fw, self.user):
            if directory.exists() or directory.is_symlink():
                protect(directory, directory=True)
        for path in (self.identity, self.config, self.queue, self.log, self.user/"profile.json",
                     self.user/"setup_pending.json", self.user/"photos.txt"):
            if path.exists() or path.is_symlink():
                protect(path)
        self.rng = random.Random(a.seed)
        self.x = self.y = self.until = 0
        self.lat, self.lon, self.battery = a.home_lat, a.home_lon, a.battery

    def status(self):
        for name, path in [("Firmware identity", self.identity), ("Userdata profile", self.user/"profile.json")]:
            print(name, "present" if path.exists() else "absent")
        print("Config", read(self.config) if self.config.exists() else "absent")
        if self.identity.exists():
            i = read(self.identity)
            print(i["hardware_id"], i["state"], "wipe_count", i["wipe_count"])
        print("Queue", len(self.queue.read_bytes().splitlines()) if self.queue.exists() else 0)
        print("Firmware boot log", self.log.read_text(encoding="utf8") if self.log.exists() else "absent")

    def boot(self):
        a = self.a
        if self.identity.exists():
            self.i = read(self.identity)
            cfg = read(self.config)
            a.server = a.server or cfg["server"]
            if a.server.rstrip("/") != cfg["server"]:
                raise SystemExit("Use bound --server " + cfg["server"])
            if a.hardware_id and a.hardware_id != self.i["hardware_id"]:
                raise SystemExit("Different hardware already bound")
            self.owner = cfg["owner"]
        else:
            if a.command == "wipe" or self.user.exists() or self.config.exists():
                raise SystemExit("Need an enrolled phone to wipe or an empty directory to enrol")
            a.server = a.server or "http://127.0.0.1:8000"
            if not self.fw.parent.exists():
                private_dir(self.fw.parent)
            private_dir(self.fw)
            self.owner, pw = a.owner_email, a.owner_password
            if a.demo_owner or not (self.owner or pw):
                self.owner, pw = "demo@aegis.os", "demo1234"
            login = dict(email=self.owner, password=pw)
            try:
                session = request(a.server, "/api/login", login)
            except HTTPError as e:
                if e.code != 401:
                    raise
                session = request(a.server, "/api/register", login)
            code = request(a.server, "/api/enroll-code", {}, session["token"])["code"]
            hw = a.hardware_id or secrets.token_hex(12)
            key = secrets.token_hex(32)
            body = dict(code=code, hardware_id=hw, name=a.name, model=a.model, firmware_version="1.0",
                        fingerprint=hashlib.sha256(bytes.fromhex(key)).hexdigest())
            cred = request(a.server, "/api/device/enroll", body,
                           identity=dict(device_id=hw, device_secret=code))
            self.i = dict(**cred, hardware_id=hw, simulated_key=key, state="active",
                          wipe_count=0, stolen=False, alarm=False)
            write(self.config, dict(owner=self.owner, server=a.server.rstrip("/"), name=a.name, model=a.model))
            write(self.identity, self.i)
            self.restore()
        private_file(self.queue)
        append(self.log, dict(at=time.time(), boot=self.i["state"]))
        print("SIMULATED TRACKING |", self.i["hardware_id"], "bound to", self.owner, flush=True)
        if a.command == "run" and a.scenario == "stolen":
            self.event("SIM_CHANGED", "Simulated replacement SIM")
            self.apply("MARK_STOLEN")

    def restore(self):
        private_dir(self.user)
        (self.user/"setup_pending.json").unlink(missing_ok=True)
        write(self.user/"profile.json", {"owner": self.owner, "simulated": True})
        atomic_write(self.user/"photos.txt", b"Sample photo album")

    def send(self, action, body):
        return request(self.a.server, "/api/device/"+action, body, identity=self.i)

    def report(self, action, body):
        if not self.offline() and not self.queue.stat().st_size:
            try:
                return self.send(action, body)
            except OSError:
                pass
        append(self.queue, dict(path="/api/device/"+action, body=body))

    def offline(self):
        return time.monotonic() < self.until

    def flush(self):
        if self.offline() or not self.queue.stat().st_size:
            return
        lines = self.queue.read_bytes().splitlines(keepends=True)
        sent = 0
        try:
            for line in lines:
                item = json.loads(line)
                request(self.a.server, item["path"], item["body"], identity=self.i)
                sent += 1
        except OSError:
            pass
        if sent:
            atomic_write(self.queue, b"".join(lines[sent:]))
            print("Flushed", sent, "reports", flush=True)

    def heartbeat(self, event=None):
        return self.report("heartbeat", dict(lat=self.lat, lon=self.lon, accuracy=self.rng.randint(6, 15),
                           battery=round(self.battery, 2), network="LTE", source="gps", event=event,
                           **{k: self.i[k] for k in ("state", "wipe_count", "stolen", "alarm")}))

    def event(self, kind, detail):
        self.report("events", dict(type=kind, detail=detail, lat=self.lat, lon=self.lon))

    def factory_wipe(self):
        # Only a simulator-created userdata directory may be reset.
        if self.user.is_symlink() or self.user.resolve() != self.user or self.fw.resolve() != self.fw:
            raise ValueError("Unsafe partition path")
        if self.user.exists():
            if any(p.name not in ("profile.json", "photos.txt", "setup_pending.json") or
                   p.is_dir() or p.is_symlink() for p in self.user.iterdir()):
                raise ValueError("Unexpected files in simulated userdata")
            shutil.rmtree(self.user)
        self.i.update(state="frp_locked", wipe_count=self.i["wipe_count"]+1)
        write(self.identity, self.i)
        private_dir(self.user)
        write(self.user/"setup_pending.json", dict(requires_owner=self.owner))
        append(self.log, dict(at=time.time(), event="WIPE_SURVIVED", count=self.i["wipe_count"]))
        self.heartbeat("WIPE_SURVIVED")
        self.event("FRP_BLOCKED", "New user attempted setup, blocked until bound owner signs in")

    def apply(self, kind):
        print("Remote action", kind, flush=True)
        i = self.i
        if kind == "FACTORY_WIPE":
            self.factory_wipe()
            return
        if kind == "GO_OFFLINE":
            self.until = time.monotonic()+self.a.offline_seconds
        elif kind == "COME_ONLINE":
            self.until = 0
            self.flush()
        elif kind == "UNLOCK":
            if i["state"] == "frp_locked":
                self.restore()
                self.event("FRP_RELEASED", "Owner released setup lock")
            i["state"] = "active"
        elif kind == "LOCK" and i["state"] != "frp_locked":
            i["state"] = "locked"
        elif kind in ("PLAY_ALARM", "STOP_ALARM"):
            i["alarm"] = kind == "PLAY_ALARM"
        elif kind in ("MARK_FOUND", "MARK_STOLEN"):
            i["stolen"] = kind == "MARK_STOLEN"
            if i["state"] in ("active", "stolen"):
                i["state"] = "stolen" if i["stolen"] else "active"
        write(self.identity, i)
        self.heartbeat({"MARK_FOUND": "MARKED_FOUND", "MARK_STOLEN": "MARKED_STOLEN"}.get(kind, kind))

    def poll(self):
        # Control channel stays reachable during simulated GPS outages.
        try:
            cmds = self.send("commands", {})["commands"]
        except OSError:
            return
        for c in cmds:
            result = dict(id=c["id"], detail="Applied")
            try:
                self.apply(c["type"])
            except (OSError, ValueError) as e:
                result.update(failed=True, detail=str(e)[:500])
            try:
                self.send("command-result", result)
            except OSError:
                append(self.queue, dict(path="/api/device/command-result", body=result))

    def radio(self):
        a = self.a
        sighting = {}
        if a.radio_dir:
            radio = Path(a.radio_dir)
            radio.mkdir(parents=True, exist_ok=True)
            def channel(hw):
                return radio/hashlib.sha256(hw.encode()).hexdigest()
            slot = str(int(time.time()//10)).encode()
            beacon = hmac.new(self.i["simulated_key"].encode(), slot, "sha256").hexdigest()[:24]
            write(channel(self.i["hardware_id"]), dict(at=time.time(), beacon=beacon))
            if a.relay_for:
                try:
                    msg = read(channel(a.relay_for))
                except OSError:
                    return
                if time.time()-msg["at"] > max(6, 3*a.interval):
                    return
                sighting["beacon"] = msg["beacon"]
        if a.relay_for and not self.offline():
            self.report("ble-sighting", dict(target_hardware_id=a.relay_for, lat=self.lat, lon=self.lon,
                        accuracy=90, rssi=self.rng.randint(-88, -45), **sighting))

    def tick(self):
        # A separate local 'wipe' invocation can change the persisted boot state.
        saved = read(self.identity)
        if saved["wipe_count"] > self.i["wipe_count"]:
            self.i = saved
        self.flush()
        self.poll()
        angle = self.rng.uniform(0, math.tau)
        step = self.a.speed * (55 if self.i["stolen"] else 14)
        self.x += step*math.cos(angle)
        self.y += step*math.sin(angle)
        scale = max(1, math.hypot(self.x, self.y)/2000)
        self.x /= scale
        self.y /= scale
        self.lat = self.a.home_lat+self.y/111320
        self.lon = (self.a.home_lon+self.x/(111320*math.cos(math.radians(self.a.home_lat)))+180)%360-180
        self.battery = max(0, self.battery-0.012)
        if self.i["stolen"] and self.rng.random() < .06:
            self.event("TAMPER", "Simulated tamper attempt")
        self.heartbeat()
        self.radio()


if __name__ == "__main__":
    phone = Phone(args())
    if phone.a.command == "status":
        phone.status()
    else:
        phone.boot()
        if phone.a.command == "wipe":
            phone.flush()
            phone.factory_wipe()
        else:
            try:
                while True:
                    phone.tick()
                    time.sleep(phone.a.interval)
            except KeyboardInterrupt:
                pass
