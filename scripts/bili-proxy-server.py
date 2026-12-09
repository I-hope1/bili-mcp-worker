#!/usr/bin/env python3
"""
极简 B 站 HTTP 转发服务（零第三方依赖，适用于 OpenWrt / kWrt / 任意 Python 3.8+ 环境）

用法：
  PROXY_TOKEN=your-secret-token PORT=8787 python3 bili-proxy-server.py
"""

import http.client
import json
import os
import re
import socket
import ssl
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# 强制走 IPv4，避免双栈/IPv6 不通时 urllib 挂起超时
_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _ipv4_getaddrinfo

PORT = int(os.environ.get("PORT", "8787"))
HOST = os.environ.get("HOST", "127.0.0.1")
PROXY_TOKEN = os.environ.get("PROXY_TOKEN", "").strip()
ALLOWED_HOSTS = re.compile(
    r"(?:^|\.)(?:bilibili\.com|bilivideo\.com|bilivideo\.cn|hdslb\.com|b23\.tv)$",
    re.IGNORECASE,
)

SKIP_REQ_HEADERS = {
    "host",
    "connection",
    "content-length",
    "accept-encoding",
    "x-target-url",
    "x-proxy-token",
    "cf-connecting-ip",
    "cf-ipcountry",
    "cf-ray",
    "cf-visitor",
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-real-ip",
}

SKIP_RESP_HEADERS = {
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "set-cookie",
    "connection",
}


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(
    NoRedirectHandler(),
    urllib.request.HTTPSHandler(context=ssl.create_default_context()),
)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # 静默常规访问日志，避免刷爆路由器闪存/内存日志
        pass

    def _send_json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _handle(self):
        if PROXY_TOKEN and self.headers.get("x-proxy-token", "") != PROXY_TOKEN:
            self._send_json(401, {"error": "Unauthorized"})
            return

        target_raw = (self.headers.get("x-target-url") or "").strip()
        try:
            parsed = urllib.parse.urlsplit(target_raw)
            if not parsed.scheme or not parsed.netloc:
                raise ValueError("invalid url")
        except Exception:
            self._send_json(400, {"error": "Missing or invalid x-target-url"})
            return

        hostname = parsed.hostname or ""
        if parsed.scheme != "https" or not ALLOWED_HOSTS.search(hostname):
            self._send_json(403, {"error": f"Host not allowed: {hostname}"})
            return

        content_len = int(self.headers.get("Content-Length") or "0")
        body = self.rfile.read(content_len) if content_len > 0 else None
        method = self.command or "GET"
        if method in ("GET", "HEAD"):
            body = None

        fwd_headers = {}
        for k, v in self.headers.items():
            if not v or k.lower() in SKIP_REQ_HEADERS:
                continue
            fwd_headers[k] = v

        req = urllib.request.Request(
            target_raw,
            data=body,
            headers=fwd_headers,
            method=method,
        )

        try:
            with OPENER.open(req, timeout=10) as resp:
                status = resp.status
                raw_headers = resp.headers
                resp_body = resp.read()
        except urllib.error.HTTPError as err:
            status = err.code
            raw_headers = err.headers
            resp_body = err.read()
        except Exception as err:
            self._send_json(502, {"error": str(err)})
            return

        self.send_response(status)
        for k, v in raw_headers.items():
            if k.lower() in SKIP_RESP_HEADERS:
                continue
            self.send_header(k, v)

        set_cookies = raw_headers.get_all("Set-Cookie") if raw_headers else None
        if set_cookies:
            self.send_header("x-bili-set-cookie", json.dumps(set_cookies))

        self.send_header("Content-Length", str(len(resp_body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if method != "HEAD":
            self.wfile.write(resp_body)

    def do_GET(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_PUT(self):
        self._handle()

    def do_DELETE(self):
        self._handle()

    def do_HEAD(self):
        self._handle()


class FastThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    server = FastThreadingHTTPServer((HOST, PORT), ProxyHandler)
    print(f"Bilibili Python proxy listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()
