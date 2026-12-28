"""Shared transport constraints for document workers."""

from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def supabase_origin(origin):
    url = urlsplit(origin)
    local = url.hostname in {"127.0.0.1", "localhost", "::1", "host.docker.internal"}
    if (not (url.scheme == "https" or (url.scheme == "http" and local)) or not url.hostname or url.username
            or url.password or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("SUPABASE_URL must be an HTTPS origin or a local HTTP origin")
    return origin.rstrip("/"), local
