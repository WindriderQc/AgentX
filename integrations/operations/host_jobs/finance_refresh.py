"""Refresh Core's alert store once, without requesting a delivery or exporting rows."""
import http.client
import json
import os
import re
import sys


def core_port(endpoint):
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/?", endpoint)
    if not match or int(match[1]) > 65535:
        raise ValueError("A local Core origin is required.")
    return int(match[1])


def refresh(port):
    # HTTPConnection uses neither environment proxies nor automatic redirects.
    # Only this precise route refreshes without reporting pending alerts.
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        client.request("GET", "/api/finance/alerts", headers={"Accept": "application/json"})
        response = client.getresponse()
        if response.status != 200 or response.headers.get_content_type() != "application/json":
            return False
        raw = response.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            return False
        result = json.loads(raw)
        data = result.get("data")
        if result.get("status") != "success" or not isinstance(data, dict):
            return False
        rows, total = data.get("alerts"), data.get("total")
        return (isinstance(rows, list) and all(isinstance(row, dict) for row in rows)
                and type(total) is int and total >= 0 and len(rows) == min(total, 100)
                and data.get("truncated") is (total > len(rows)))
    finally:
        client.close()


if __name__ == "__main__":
    try:
        identity = os.environ["AGENTX_OPERATION_REQUEST_ID"]
        if not refresh(core_port(sys.argv[1])):
            sys.exit(3)
        print(json.dumps({"kind": "finance-alert-refresh", "requestId": identity, "verified": True}))
    except Exception:
        # A lost response may follow a successful upsert. Do not print
        # diagnostics from private data or authorize a replacement request.
        sys.exit(3)
