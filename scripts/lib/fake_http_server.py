#!/usr/bin/env python3
"""Tiny fake HTTP endpoint for the deploy-script regression tests (#2309, #2310, #2311).

Usage: fake_http_server.py <mode>

Modes (every path responds the same way):
  healthy   200, JSON with every field the smoke/health checks look for
  fail500   500, same body: the error response still contains the expected text
  degraded  200, top-level status "degraded" with a nested "status":"ok" substring
  (healthy also serves an HTML document at "/" for the dashboard check)
  hang      sleeps long enough that any bounded client must time out
  metrics-down  500 with an empty body (failed metrics backend)
  metrics-ok    200 with a Prometheus-style result containing value "1.5"
  metrics-empty 200 with a result list that has no samples

Prints the bound port on stdout, then serves until killed.
"""
import http.server
import sys
import time

MODE = sys.argv[1] if len(sys.argv) > 1 else "healthy"

HEALTHY_BODY = (
    b'{"status":"ok","version":"1.0.0","uptime":1,"authenticated":false,'
    b'"synced":true,"ledger_number":1,"apiEndpoint":"http://x"}'
)
DEGRADED_BODY = b'{"status":"degraded","upstream":{"status":"ok"}}'
METRICS_OK_BODY = b'{"status":"success","data":{"result":[{"value":"1.5"}]}}'
METRICS_EMPTY_BODY = b'{"status":"success","data":{"result":[]}}'
HTML_BODY = b"<!DOCTYPE html><html><body>dashboard</body></html>"


class Handler(http.server.BaseHTTPRequestHandler):
    def _respond(self):
        if MODE == "healthy" and self.path == "/":
            status, body = 200, HTML_BODY
        elif MODE == "hang":
            time.sleep(30)
            status, body = 200, HEALTHY_BODY
        elif MODE == "fail500":
            status, body = 500, HEALTHY_BODY
        elif MODE == "degraded":
            status, body = 200, DEGRADED_BODY
        elif MODE == "metrics-down":
            status, body = 500, b""
        elif MODE == "metrics-ok":
            status, body = 200, METRICS_OK_BODY
        elif MODE == "metrics-empty":
            status, body = 200, METRICS_EMPTY_BODY
        else:
            status, body = 200, HEALTHY_BODY
        self.send_response(status)
        content_type = "text/html" if body is HTML_BODY else "application/json"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_GET = _respond
    do_POST = _respond
    do_HEAD = _respond

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    print(server.server_port, flush=True)
    server.serve_forever()
