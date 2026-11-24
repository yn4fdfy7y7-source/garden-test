#!/usr/bin/env python3
"""On-site, read-only RouterOS Wi-Fi zone lookup. Python 3.9+, Linux."""
import base64
import contextlib
import http.client
import ipaddress
import json
import os
import pwd
import re
import signal
import socket
import socketserver
import ssl
import stat
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlencode, urlsplit


UNKNOWN = {"status": "unknown"}
LEASE = "/rest/ip/dhcp-server/lease"
RADIO = "/rest/interface/wifi/registration-table"
INTERFACES = "/rest/interface/wifi"
MAX_AGE_S = 15
MAX_REPLY = 65536
MAC = re.compile(r"(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}")
DURATION = re.compile(r"(\d+(?:\.\d+)?)(ms|us|ns|w|d|h|m|s)")
SECONDS = {"w": 604800, "d": 86400, "h": 3600, "m": 60, "s": 1,
           "ms": .001, "us": .000001, "ns": .000000001}


def activity_seconds(value):
    """RouterOS intervals can be 5s30ms, 00:00:05.030 or zero."""
    if value == "0":
        return 0
    if not isinstance(value, str) or len(value) > 64:
        return None
    if re.fullmatch(r"\d{1,3}:[0-5]\d:[0-5]\d(?:\.\d{1,9})?", value):
        hours, minutes, seconds = value.split(":")
        return int(hours)*3600 + int(minutes)*60 + float(seconds)
    parts = DURATION.findall(value)
    if not parts or "".join(n + unit for n, unit in parts) != value:
        return None
    return sum(float(n) * SECONDS[unit] for n, unit in parts)


class ZoneLookup:
    def __init__(self, config):
        url = urlsplit(config["router_url"])
        if (url.scheme != "https" or not url.hostname or url.username is not None
                or url.password is not None or url.path not in ("", "/") or url.query or url.fragment):
            raise ValueError("router_url must be an HTTPS origin")
        self.host, self.port = url.hostname, url.port or 443
        self.context = ssl.create_default_context(cafile=config.get("ca_file"))
        secret = Path(config["password_file"])
        if not secret.is_absolute() or not config["username"] or ":" in config["username"]:
            raise ValueError("invalid credential configuration")
        password = secret.read_text(encoding="utf-8").rstrip("\r\n")
        if not password:
            raise ValueError("empty credential")
        pair = (config["username"] + ":" + password).encode("utf-8")
        self.auth = "Basic " + base64.b64encode(pair).decode("ascii")
        self.networks = [ipaddress.IPv4Network(net) for net in config["client_subnets"]]
        if not self.networks or any(net.prefixlen == 0 for net in self.networks):
            raise ValueError("specify on-site client subnets")
        self.zones = {}
        mapped_bssids = set()
        for interface, zone in config["interfaces"].items():
            if (not interface or not isinstance(zone, dict) or set(zone) - {"floor", "room", "bssid"}
                    or not isinstance(zone.get("bssid"), str) or not MAC.fullmatch(zone["bssid"])
                    or zone.get("floor") not in ("1", "2")
                    or ("room" in zone and not re.fullmatch(r"r[1-9]\d{0,5}", zone["room"]))):
                raise ValueError("invalid interface mapping")
            bssid = zone["bssid"].upper()
            if bssid in mapped_bssids or int(bssid[:2], 16) & 1 or bssid == "00:00:00:00:00:00":
                raise ValueError("each surveyed BSSID must identify one interface")
            mapped_bssids.add(bssid)
            public = {"status": "zone", "floor": zone["floor"]}
            if "room" in zone:
                public["room"] = zone["room"]
            self.zones[interface] = (bssid, public)

    def one(self, path, filters, fields):
        query = urlencode({**filters, ".proplist": ",".join(fields)})
        with contextlib.closing(http.client.HTTPSConnection(
            self.host, self.port, timeout=2, context=self.context
        )) as conn:
            conn.request("GET", path + "?" + query,
                         headers={"Authorization": self.auth, "Accept": "application/json"})
            reply = conn.getresponse()
            if reply.status != 200:
                return None
            body = reply.read(MAX_REPLY + 1)
        if len(body) > MAX_REPLY:
            return None
        rows = json.loads(body)
        if isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict):
            return rows[0]
        return None

    def lookup(self, address):
        try:
            client = ipaddress.ip_address(address)
        except ValueError:
            return UNKNOWN
        if isinstance(client, ipaddress.IPv6Address):
            client = client.ipv4_mapped
        if client is None or not any(client in net for net in self.networks):
            return UNKNOWN
        try:
            lease = self.one(LEASE, {"active-address": str(client), "status": "bound"},
                             ("active-address", "active-mac-address", "status"))
            if not lease or lease.get("status") != "bound" or lease.get("active-address") != str(client):
                return UNKNOWN
            mac = lease.get("active-mac-address")
            if not isinstance(mac, str) or not MAC.fullmatch(mac) or int(mac[:2], 16) & 1 or mac == "00:00:00:00:00:00":
                return UNKNOWN
            peer = self.one(RADIO, {"mac-address": mac.upper()},
                            ("mac-address", "authorized", "interface", "last-activity"))
            if (not peer or str(peer.get("mac-address", "")).upper() != mac.upper()
                    or peer.get("authorized") not in ("true", True)):
                return UNKNOWN
            age = activity_seconds(peer.get("last-activity"))
            if age is None or age > MAX_AGE_S:
                return UNKNOWN
            name = peer.get("interface")
            mapped = self.zones.get(name)
            if mapped is None:
                return UNKNOWN
            # A re-provisioned CAP may reuse an interface name at another site.
            # Verify its actual interface MAC against the surveyed BSSID.
            interface = self.one(INTERFACES, {"name": name}, ("name", "mac-address"))
            if not interface or interface.get("name") != name or str(interface.get("mac-address", "")).upper() != mapped[0]:
                return UNKNOWN
            return mapped[1]
        except (OSError, http.client.HTTPException, ValueError, TypeError, RecursionError):
            return UNKNOWN


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, result):
        data = json.dumps(result, separators=(",", ":")).encode("ascii")
        self.send_response(status)
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Type", "application/json")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(data)))
        if status == 405:
            self.send_header("Allow", "GET")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        if self.path != "/api/wifi-zone":
            self.reply(404, UNKNOWN)
            return
        clients = self.headers.get_all("X-Wifi-Client", [])
        result = UNKNOWN
        if len(clients) == 1 and self.server.slots.acquire(blocking=False):
            try:
                result = self.server.lookup.lookup(clients[0])
            finally:
                self.server.slots.release()
        self.reply(200, result)

    def send_error(self, code, message=None, explain=None):
        self.reply(405 if code == 501 else code, UNKNOWN)

    def log_message(self, format, *args):
        pass  # No request line, address, headers or client identifiers in logs.


class LocalServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    request_queue_size = 16

    def verify_request(self, request, _address):
        request.settimeout(5)
        credentials = request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _, uid, _ = struct.unpack("3i", credentials)
        return uid == self.proxy_uid

    def handle_error(self, request, client_address):
        pass  # A disconnected proxy must not log a request or private values.


def unique_keys(pairs):
    entries = dict(pairs)
    if len(entries) != len(pairs):
        raise ValueError("ambiguous configuration keys")
    return entries


def serve(path):
    if not path.is_absolute():
        raise ValueError("absolute config path required")
    config = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)
    lookup = ZoneLookup(config)
    proxy_uid = pwd.getpwnam(config["proxy_user"]).pw_uid
    socket_path = Path(config["socket"])
    if not socket_path.is_absolute():
        raise ValueError("absolute socket path required")
    previous = os.umask(0o117)  # Owner/group rw only even during bind.
    try:
        server = LocalServer(str(socket_path), Handler)
    finally:
        os.umask(previous)
    # Do not unlink a socket belonging to another process during restart.
    original = socket_path.stat()
    try:
        server.lookup = lookup
        server.proxy_uid = proxy_uid
        server.slots = threading.BoundedSemaphore(4)
        with server:
            server.serve_forever()
    finally:
        with contextlib.suppress(FileNotFoundError):
            current = socket_path.lstat()
            if stat.S_ISSOCK(current.st_mode) and os.path.samestat(current, original):
                socket_path.unlink()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: bridge.py /absolute/path/to/config.json")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        serve(Path(sys.argv[1]))
    except KeyboardInterrupt:
        pass
    except (OSError, KeyError, ValueError, TypeError):
        sys.exit("Could not start. Check local configuration, credentials, CA and Unix socket.")
