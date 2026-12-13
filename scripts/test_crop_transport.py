import json
from hashlib import sha256
from hmac import new as new_hmac
from http.client import HTTPConnection
from http.server import HTTPServer
from threading import Thread
from time import time
import unittest
from unittest.mock import Mock
from uuid import uuid4

from document_crop import CropUnavailable, SupabaseCropSupervisor
from serve_document_crops import CROP_PATH, SIGNATURE_CONTEXT, handler


class CropTransportTests(unittest.TestCase):
    def setUp(self):
        self.secret = bytes(32)
        self.supervisor = Mock()
        self.supervisor.crop.return_value = b"png"
        self.server = HTTPServer(("127.0.0.1", 0), handler(self.supervisor, self.secret))
        thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.grant = {
            "expires": int(time()) + 8, "nonce": str(uuid4()), "session": "student-session",
            "documentId": str(uuid4()), "page": 2, "region": 1,
            "source": {"storage_object_id": str(uuid4()), "storage_version": "v1",
                       "source_sha256": "a" * 64, "bounds": [0.1, 0.2, 0.7, 0.8]},
        }

    def request(self, payload, *, tamper=False):
        body = json.dumps(payload).encode()
        signature = new_hmac(self.secret, SIGNATURE_CONTEXT + body, sha256).hexdigest()
        if tamper:
            body += b" "
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        try:
            connection.request("POST", CROP_PATH, body, {"X-GetStudy-Crop-Signature": signature})
            response = connection.getresponse()
            return response.status, response.getheader("Cache-Control"), response.read()
        finally:
            connection.close()

    def test_signed_grant_binds_every_crop_argument_and_rejects_replay(self):
        self.assertEqual(self.request(self.grant), (200, "private, no-store", b"png"))
        self.assertEqual(self.request(self.grant)[0], 409)
        self.supervisor.crop.assert_called_once_with(
            self.grant["session"], self.grant["documentId"], 2, 1, expected=self.grant["source"],
        )

    def test_tampered_and_expired_grants_never_reach_the_supervisor(self):
        self.assertEqual(self.request(self.grant, tamper=True)[0], 403)
        self.assertEqual(self.request({**self.grant, "expires": int(time()) - 1})[0], 403)
        self.assertEqual(self.request({**self.grant, "expires": int(time()) + 50})[0], 403)
        self.assertEqual(self.request({**self.grant, "source": None})[0], 400)
        self.supervisor.crop.assert_not_called()

    def test_supabase_lookup_rejects_stale_grant_before_download(self):
        grant = self.grant["source"]
        for changed in ({"storage_version": "v2"}, {"bounds": [0.1, 0.3, 0.7, 0.8]}):
            with self.subTest(changed=changed):
                renderer = Mock()
                supervisor = SupabaseCropSupervisor("http://127.0.0.1:55421", "public", renderer)
                supervisor.read = Mock(return_value=json.dumps({**grant, **changed}).encode())
                with self.assertRaises(CropUnavailable):
                    supervisor.crop("session", self.grant["documentId"], 2, 1, expected=grant)
                supervisor.read.assert_called_once()
                renderer.assert_not_called()
