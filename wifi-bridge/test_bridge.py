"""Offline integration tests using an actual HTTPS fixture and a Unix-socket HTTP client."""
import base64
import copy
import http.client
import json
import os
import pwd
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import bridge


CLIENT = "192.0.2.15"
MAC = "02:00:00:00:00:15"
BSSID = "02:00:00:00:01:01"
NAME = "example-radio"
LEASE = {"active-address": CLIENT, "active-mac-address": MAC, "status": "bound"}
PEER = {"mac-address": MAC, "authorized": "true", "interface": NAME, "last-activity": "12ms"}
IFACE = {"name": NAME, "mac-address": BSSID}
Z = {"status": "zone", "floor": "2", "room": "r11"}
U = {"status": "unknown"}
SYNTHETIC_SECRET = "test-value"


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        q = urlsplit(self.path)
        self.server.seen.append((q.path, parse_qs(q.query), self.headers.get("Authorization")))
        code, body = self.server.rows.get(q.path, (404, []))
        self.send_response(code)
        if code == 302:
            self.send_header("Location", "/unexpected")
        self.end_headers()
        self.wfile.write(body if isinstance(body, bytes) else json.dumps(body).encode())

    def log_message(self, *args):
        pass


class UnixHTTP(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(5)
        self.sock.connect(self.host)


class BridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        directory = Path(cls.tmp.name)
        cert, key = directory/"cert.pem", directory/"key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
                        "-out", str(cert), "-keyout", str(key)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.router = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        cls.router.socket = context.wrap_socket(cls.router.socket, server_side=True)
        threading.Thread(target=cls.router.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.router.server_close)
        cls.addClassCleanup(cls.router.shutdown)
        secret = directory/"secret"
        secret.write_text(SYNTHETIC_SECRET+"\n")
        cls.config = {"router_url": "https://localhost:"+str(cls.router.server_port),
                      "username": "tester", "password_file": str(secret), "ca_file": str(cert),
                      "client_subnets": ["192.0.2.0/24"], "interfaces": {NAME: {"floor": "2", "room": "r11", "bssid": BSSID}},
                      "proxy_user": pwd.getpwuid(os.geteuid()).pw_name, "socket": str(directory/"api.sock")}
        cls.conf = directory/"config.json"
        cls.conf.write_text(json.dumps(cls.config))
        cls.process = subprocess.Popen([sys.executable, str(Path(bridge.__file__)), str(cls.conf)],
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        for _ in range(150):
            if Path(cls.config["socket"]).is_socket() or cls.process.poll() is not None:
                break
            time.sleep(.02)
        assert cls.process.poll() is None and Path(cls.config["socket"]).is_socket()

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        out, err = cls.process.communicate(timeout=5)
        assert cls.process.returncode == 0 and out == b"" and err == b"", (out, err)
        assert not Path(cls.config["socket"]).exists()

    def setUp(self):
        self.router.seen = []
        self.router.rows = {bridge.LEASE: (200, [dict(LEASE)]), bridge.RADIO: (200, [dict(PEER)]),
                            bridge.INTERFACES: (200, [dict(IFACE)])}

    def call(self, method="GET", path="/api/wifi-zone", trusted=(CLIENT,), extra=(), code=200):
        connection = UnixHTTP(self.config["socket"])
        try:
            connection.putrequest(method, path)
            for x in trusted:
                connection.putheader("X-Wifi-Client", x)
            for k,v in extra:
                connection.putheader(k,v)
            connection.endheaders()
            resp = connection.getresponse()
            self.assertEqual(resp.status, code)
            self.assertIn("no-store", resp.getheader("Cache-Control"))
            self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
            data = resp.read()
            self.assertNotIn(CLIENT.encode(), data)
            self.assertNotIn(MAC.encode(), data)
            self.assertNotIn(BSSID.encode(), data)
            return json.loads(data) if data else None
        finally:
            connection.close()

    def test_match_reads_only_one_client_and_checks_interface(self):
        self.assertEqual(self.call(extra=[("X-Forwarded-For","203.0.113.20")]), Z)
        self.assertEqual([p for p,_,_ in self.router.seen], [bridge.LEASE,bridge.RADIO,bridge.INTERFACES])
        a,b,c = self.router.seen
        self.assertEqual(a[1]["active-address"],[CLIENT])
        self.assertEqual(a[1]["status"],["bound"])
        self.assertEqual(b[1]["mac-address"],[MAC])
        self.assertEqual(c[1]["name"],[NAME])
        token = "Basic "+base64.b64encode(("tester:"+SYNTHETIC_SECRET).encode()).decode()
        self.assertTrue(all(auth == token and ".proplist" in q for _,q,auth in self.router.seen))

    def test_anonymous_ambiguous_wrong_ip(self):
        for addresses in [(),(CLIENT,CLIENT),(CLIENT+", 192.0.2.16",),("203.0.113.8",),("::1",)]:
            with self.subTest(addresses=addresses):
                self.assertEqual(self.call(trusted=addresses, extra=[("X-Forwarded-For",CLIENT),("Forwarded","for="+CLIENT)]),U)
        self.assertEqual(self.router.seen,[])

    def test_no_static_files_no_address_selection_no_mutations(self):
        for path in ["/", "/config.json", "/../secret", "/api/wifi-zone?ip="+CLIENT]:
            self.assertEqual(self.call(path=path,code=404),U)
        self.assertEqual(self.call(method="POST",code=405),U)
        self.assertEqual(self.call(method="HEAD",code=405),None)
        self.assertEqual(self.router.seen,[])

    def test_all_uncertain_results_are_unknown(self):
        for endpoint, alternatives in [
            (bridge.LEASE,[[],[LEASE,LEASE],[dict(LEASE,status="offered")],[dict(LEASE,**{"active-address":"192.0.2.16"})],
                           [{"active-address":CLIENT,"status":"bound","mac-address":MAC}]]),
            (bridge.RADIO,[[],[PEER,PEER],[dict(PEER,authorized="false")],[dict(PEER,interface="unmapped")],
                           [dict(PEER,**{"mac-address":BSSID})],[dict(PEER,**{"last-activity":"16s"})],
                           [dict(PEER,**{"last-activity":""})]]),
            (bridge.INTERFACES,[[],[IFACE,IFACE],[dict(IFACE,**{"mac-address":MAC})],[dict(IFACE,name="wrong")]])
        ]:
            for rows in alternatives:
                with self.subTest(endpoint=endpoint,rows=rows):
                    self.setUp(); self.router.rows[endpoint]=(200,rows)
                    self.assertEqual(self.call(),U)

    def test_backend_failure_no_redirect_or_leaks(self):
        for code,body in [(401,[]),(500,[]),(200,b"{invalid"),(200,b"z"*(bridge.MAX_REPLY+1)),(302,[])]:
            self.setUp(); self.router.rows[bridge.LEASE]=(code,body)
            self.assertEqual(self.call(),U)
            self.assertEqual([p for p,_,_ in self.router.seen],[bridge.LEASE])

    def test_invalid_certificate_not_used(self):
        cfg=copy.deepcopy(self.config);cfg["router_url"]=cfg["router_url"].replace("localhost","127.0.0.1")
        self.assertEqual(bridge.ZoneLookup(cfg).lookup(CLIENT),U)
        self.assertEqual(self.router.seen,[])

    def test_kernel_rejects_untrusted_local_peer(self):
        config = copy.deepcopy(self.config)
        config["proxy_user"] = "nobody" if os.geteuid() == 0 else "root"
        config["socket"] = str(Path(self.tmp.name)/"other.sock")
        path = Path(self.tmp.name)/"other.json"
        path.write_text(json.dumps(config))
        with subprocess.Popen([sys.executable, str(Path(bridge.__file__)), str(path)],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            try:
                for _ in range(100):
                    if Path(config["socket"]).is_socket():
                        break
                    time.sleep(.02)
                conn = UnixHTTP(config["socket"])
                with self.assertRaises((ConnectionError, http.client.RemoteDisconnected)):
                    try:
                        conn.request("GET", "/api/wifi-zone", headers={"X-Wifi-Client": CLIENT})
                        conn.getresponse()
                    finally:
                        conn.close()
            finally:
                process.terminate()
                self.assertEqual(process.communicate(timeout=5),(b"",b""))
        self.assertEqual(self.router.seen,[])

    def test_duplicate_map_is_rejected(self):
        cfg = copy.deepcopy(self.config)
        cfg["interfaces"]["other-radio"] = dict(cfg["interfaces"][NAME], floor="1")
        with self.assertRaises(ValueError):
            bridge.ZoneLookup(cfg)
        with self.assertRaises(ValueError):
            json.loads('{"a":1,"a":2}',object_pairs_hook=bridge.unique_keys)

    def test_floor_only_and_time(self):
        cfg=copy.deepcopy(self.config);del cfg["interfaces"][NAME]["room"]
        self.router.rows[bridge.RADIO]=(200,[dict(PEER,**{"last-activity":"00:00:14.3"})])
        self.assertEqual(bridge.ZoneLookup(cfg).lookup(CLIENT),{"floor":"2","status":"zone"})
        self.assertAlmostEqual(bridge.activity_seconds("2s30ms"),2.03)
        self.assertIsNone(bridge.activity_seconds("-1s"))

if __name__ == "__main__":
    unittest.main()
