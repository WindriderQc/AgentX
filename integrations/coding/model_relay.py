#!/usr/bin/env python3
"""The coding worker's only way out of its sandbox: one model route.

The worker runs with no network. The runner listens on a Unix socket placed in
the worker's home and forwards chat completions to Core, and nothing else.
Inside the sandbox, `inside` exposes that socket on loopback for the harness,
which needs an HTTP address.
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler
import http.client
import json
import os
import socket
import socketserver
import subprocess
import sys
import threading
import uuid
import time
from urllib.parse import urlsplit


ALLOWED = ("POST", "/v1/chat/completions")
MAX_REQUEST_BYTES = 64 * 1024 * 1024
UPSTREAM_TIMEOUT_SECONDS = 3600


def with_request_policy(body: bytes, policy: dict | None) -> bytes:
    """Apply runner-owned output and optional editing policy; retain context."""
    if policy is None:
        return body
    value = json.loads(body)
    if not isinstance(value, dict) or ('options' in value and not isinstance(value['options'], dict)):
        raise ValueError('Invalid source model request')
    caps = [policy['max_tokens']]
    options = value.get('options', {})
    for container, key in [(value, 'max_tokens'), (value, 'max_completion_tokens'), (options, 'num_predict')]:
        if key in container:
            item = container[key]
            if type(item) is not int or item <= 0:
                raise ValueError('Invalid source output allowance')
            caps.append(item)
    cap = min(caps)
    value['max_tokens'] = cap
    if 'max_completion_tokens' in value:
        value['max_completion_tokens'] = cap
    if 'num_predict' in options:
        options['num_predict'] = cap
    value['reasoning_effort'] = policy['reasoning_effort']
    if 'temperature' in policy:
        value['temperature'] = policy['temperature']
        if 'temperature' in options:
            options['temperature'] = policy['temperature']
    if policy.get('tools') == 'edit_only':
        tools = value.get('tools')
        if not isinstance(tools, list):
            raise ValueError('The editing phase needs callable editing tools')
        allowed = [tool for tool in tools if isinstance(tool, dict)
                   and tool.get('type') == 'function' and isinstance(tool.get('function'), dict)
                   and tool['function'].get('name') in {'edit', 'write', 'apply_patch', 'patch', 'write_file'}]
        if not allowed:
            raise ValueError('The harness has no supported editing tool')
        paths = policy.get('read_paths', [])
        if paths:
            read_tool = next((tool for tool in tools if isinstance(tool, dict)
                             and tool.get('type') == 'function'
                             and isinstance(tool.get('function'), dict)
                             and tool['function'].get('name') in {'read', 'read_file'}), None)
            if read_tool is None:
                raise ValueError('The editing phase needs read-before-edit support')
            read_name = read_tool['function']['name']
            properties = read_tool['function'].get('parameters', {}).get('properties', {})
            fields = set(properties) & {'file_path', 'filePath', 'path'}
            if len(fields) > 1 or properties and not fields:
                raise ValueError('The harness read-path argument is unsupported or ambiguous')
            field = next(iter(fields), 'file_path')
            if read_name == 'read_file' and field != 'path':
                raise ValueError('Invalid native file path argument')
            allowed.insert(0, {'type': 'function', 'function': {
                'name': read_name, 'description': 'Read an authorized file once before editing it.',
                'parameters': {'type': 'object', 'properties': {
                    field: {'type': 'string', 'enum': paths}},
                    'required': [field], 'additionalProperties': False}}})
        value['tools'] = allowed
        value['tool_choice'] = 'auto'
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def with_budget_guidance(body: bytes, guidance: str | None) -> bytes:
    """Add ephemeral runner context; preserve the harness history and model options."""
    if not isinstance(guidance, str) or not guidance or len(guidance) > 2000:
        return body
    try:
        value = json.loads(body)
        if not isinstance(value, dict) or not isinstance(value.get("messages"), list) or not value["messages"]:
            return body
        if not all(isinstance(message, dict) for message in value["messages"]):
            return body
        value["messages"].append({"role": "system", "content": guidance})
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    except (ValueError, UnicodeDecodeError, RecursionError):
        return body


def hermes_request(body, model):
    """Bind the sandbox alias to the exact model admitted by Core for this run."""
    value = json.loads(body)
    if (not isinstance(value, dict) or value.get('model') != 'agentx-primary'
            or value.get('stream', False) is not False):
        raise ValueError('Unexpected Hermes inference request')
    value['model'] = model
    return json.dumps(value, separators=(',', ':')).encode()


def hermes_reply(data, model):
    value = json.loads(data)
    if not isinstance(value, dict) or value.get('model') != model:
        raise ValueError('The reply did not match the assigned coding model')
    value['model'] = 'agentx-primary'
    return json.dumps(value, separators=(',', ':')).encode()


class ModelOnly(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # The reply ends when the connection closes, which also carries a stream.
    model_url = ""
    observer = staticmethod(lambda _event: None)
    runner_headers = {}
    drain_on_disconnect = False
    budget_guidance = staticmethod(lambda: None)
    request_policy = None
    hermes_model = None
    response_guard = None
    max_response_bytes = 2 * 1024 * 1024

    def refuse(self, status=403, message='The coding worker can reach the model route only.') -> None:
        body = json.dumps({'error': {'message': message, 'type': 'invalid_request_error'}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or -1)
        if (self.command, self.path.split("?")[0]) != ALLOWED or not 0 <= length <= MAX_REQUEST_BYTES:
            self.refuse()
            return
        body = self.rfile.read(length)
        try:
            if self.hermes_model is not None:
                body = hermes_request(body, self.hermes_model)
            body = with_request_policy(body, self.request_policy)
        except (ValueError, UnicodeDecodeError, RecursionError):
            self.refuse(400, 'A source request requires valid JSON and positive output allowances.')
            return
        body = with_budget_guidance(body, self.budget_guidance())
        if len(body) > MAX_REQUEST_BYTES:
            self.refuse()
            return
        admission = self.server.admit_request()
        if admission:
            message = json.dumps({'error': {'type': 'model_call_limit' if admission == 'limit' else 'runtime_draining',
                                           'message': 'The report session cannot start another model call.'}}).encode()
            self.send_response(400 if admission == 'limit' else 503)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(message)))
            self.end_headers()
            self.wfile.write(message)
            return
        target = urlsplit(f"{self.model_url}/chat/completions")
        connection_type = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
        connection = connection_type(target.hostname, target.port, timeout=UPSTREAM_TIMEOUT_SECONDS)
        self.observer("model_request")
        try:
            connection.connect()
            if not self.server.track(connection.sock):
                return
            upstream_socket = connection.sock
            if not self.server.dispatch(connection, target.path + (f"?{target.query}" if target.query else ""), body,
                               {"Content-Type": "application/json", "x-service-caller": "coding-run",
                                **self.runner_headers, "x-agentx-coding-call": str(uuid.uuid4())}):
                return
            with connection.getresponse() as upstream:
                if self.response_guard is not None and upstream.status == 200:
                    # Admit the whole reply before any tool instructions reach
                    # the harness. A late veto after streaming is not a fence.
                    data = upstream.read(self.max_response_bytes + 1)
                    try:
                        if len(data) > self.max_response_bytes:
                            raise ValueError('Model response exceeds its byte allowance')
                        transformed = self.response_guard(data, upstream.headers.get('Content-Type', 'application/json'))
                        if transformed is not None:
                            if not isinstance(transformed, bytes) or len(transformed) > self.max_response_bytes:
                                raise ValueError('Invalid guarded model response transformation')
                            data = transformed
                    except ValueError as error:
                        self.refuse(400, str(error))
                        return
                    self.send_response(200)
                    self.send_header('Content-Type', upstream.headers.get('Content-Type', 'application/json'))
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                disconnected = False
                try:
                    self.send_response(upstream.status)
                    self.send_header("Content-Type", upstream.headers.get("Content-Type", "application/json"))
                    self.end_headers()
                except OSError:
                    if not self.drain_on_disconnect:
                        raise
                    disconnected = True
                while chunk := upstream.read1(65536):
                    if not disconnected:
                        try:
                            self.wfile.write(chunk)
                            self.wfile.flush()
                        except OSError:
                            if not self.drain_on_disconnect:
                                raise
                            disconnected = True
        except (OSError, http.client.HTTPException):
            pass  # Stopping the worker closes its in-flight Core request too.
        finally:
            if 'upstream_socket' in locals():
                self.server.untrack(upstream_socket)
            connection.close()

    do_GET = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = refuse

    def address_string(self) -> str:
        return "worker"

    def log_message(self, *_args) -> None:
        pass


class UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def __init__(self, *args, **kwargs):
        self.upstreams, self.guard, self.closing = set(), threading.Lock(), False
        self.request_budget, self.admitted_requests = None, 0
        super().__init__(*args, **kwargs)

    def admit_request(self):
        with self.guard:
            if self.closing:
                return 'closed'
            if self.request_budget is not None and self.admitted_requests >= self.request_budget['calls']:
                return 'limit'
            self.admitted_requests += 1
            return None

    def track(self, upstream):
        with self.guard:
            if self.closing:
                upstream.close()
                return False
            self.upstreams.add(upstream)
            return True

    def untrack(self, upstream):
        with self.guard:
            self.upstreams.discard(upstream)

    def begin_drain(self):
        with self.guard:
            self.closing = True

    def dispatch(self, connection, path, body, headers):
        # Serialize the actual send with admission closure. A connected socket
        # alone is not permission to forward after the worker stop fence.
        with self.guard:
            if self.closing:
                return False
            connection.sock.settimeout(10)
            try:
                connection.request("POST", path, body=body, headers=headers)
            finally:
                if connection.sock:
                    connection.sock.settimeout(UPSTREAM_TIMEOUT_SECONDS)
            return True

    def drain(self, seconds, heartbeat=None):
        # Close admission first; keep only already tracked native requests until
        # EOF or the caller's remaining hard budget. EOF is not a success receipt.
        self.begin_drain()
        deadline = time.monotonic() + max(0, seconds)
        while time.monotonic() < deadline:
            with self.guard:
                if not self.upstreams:
                    return True
            if heartbeat:
                heartbeat()
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        with self.guard:
            return not self.upstreams

    def shutdown(self):
        with self.guard:
            self.closing = True
            for upstream in self.upstreams:
                try:
                    upstream.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                upstream.close()
        super().shutdown()


def serve(socket_path: str, model_url: str, observer=None, runner_headers=None, drain_on_disconnect=False,
          budget_guidance=None, request_budget=None, request_policy=None, response_guard=None,
          max_response_bytes=2 * 1024 * 1024, *, hermes_model=None) -> UnixServer:
    """Start the runner-side relay; the caller shuts it down."""
    if request_budget is not None and (not isinstance(request_budget, dict)
            or type(request_budget.get('calls')) is not int or request_budget['calls'] < 0
            or not isinstance(request_budget.get('key'), str) or not request_budget['key']):
        raise ValueError('A report relay budget requires a nonnegative call count and step identity')
    if request_policy is not None and (not isinstance(request_policy, dict)
            or not {'max_tokens', 'reasoning_effort'} <= set(request_policy)
            or set(request_policy) - {'max_tokens', 'reasoning_effort', 'tools', 'read_paths', 'temperature'}
            or type(request_policy['max_tokens']) is not int or not 1 <= request_policy['max_tokens'] <= 32768
            or request_policy['reasoning_effort'] != 'none'
            or ('temperature' in request_policy and (type(request_policy['temperature']) not in (int, float)
                or not 0 <= request_policy['temperature'] <= 2))
            or ('tools' in request_policy and request_policy['tools'] != 'edit_only')
            or ('read_paths' in request_policy and (
                request_policy.get('tools') != 'edit_only'
                or not isinstance(request_policy['read_paths'], list)
                or not 1 <= len(request_policy['read_paths']) <= 2
                or any(not isinstance(p, str) or not p.startswith('/workspace/')
                       or any(part in {'', '.', '..'} for part in p[len('/workspace/'):].split('/'))
                       for p in request_policy['read_paths'])))):
        raise ValueError('A source relay policy requires a bounded output allowance and disabled reasoning')
    if hermes_model is not None:
        if not isinstance(hermes_model, str) or not hermes_model.strip() or response_guard is not None:
            raise ValueError('Hermes requires the assigned Core model and native response check')
        def response_guard(data, _content_type):
            return hermes_reply(data, hermes_model)
    if response_guard is not None and (not callable(response_guard)
            or type(max_response_bytes) is not int or not 1 <= max_response_bytes <= MAX_REQUEST_BYTES):
        raise ValueError('A guarded reply requires a callable guard and a bounded byte allowance')
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    handler = type("Handler", (ModelOnly,), {"model_url": model_url.rstrip("/"),
                    "observer": staticmethod(observer or (lambda _event: None)), "runner_headers": runner_headers or {},
                    "drain_on_disconnect": drain_on_disconnect,
                    "hermes_model": hermes_model, "request_policy": dict(request_policy) if request_policy is not None else None,
                    "response_guard": staticmethod(response_guard) if response_guard is not None else None,
                    "max_response_bytes": max_response_bytes,
                    "budget_guidance": staticmethod(budget_guidance or (lambda: None))})
    if len(os.fsencode(socket_path)) < 108:
        server = UnixServer(socket_path, handler)
    else:
        # Graph/request identities make valid worker homes longer than Linux's
        # sockaddr_un limit. Bind the same filesystem node through its directory
        # descriptor; the sandbox still sees /home/agent/model.sock. No home,
        # history, permission or request identity moves to a shared short path.
        parent, name = os.path.split(os.path.abspath(socket_path))
        directory_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            server = UnixServer(f'/proc/self/fd/{directory_fd}/{name}', handler)
        finally:
            os.close(directory_fd)
    server.request_budget = dict(request_budget) if request_budget is not None else None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def pump(source: socket.socket, target: socket.socket) -> None:
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        for end in (source, target):
            try:
                end.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def inside(socket_path: str, port: int, command: list[str]) -> int:
    """Inside the sandbox: loopback port -> the runner's socket, then run the harness."""
    listener = socket.create_server(("127.0.0.1", port))

    def accept() -> None:
        while True:
            client, _ = listener.accept()
            relay = socket.socket(socket.AF_UNIX)
            relay.connect(socket_path)
            threading.Thread(target=pump, args=(client, relay), daemon=True).start()
            threading.Thread(target=pump, args=(relay, client), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    return subprocess.run(command).returncode


if __name__ == "__main__":
    if len(sys.argv) < 6 or sys.argv[1] != "inside" or sys.argv[4] != "--":
        raise SystemExit("usage: model_relay.py inside <socket> <port> -- <command...>")
    raise SystemExit(inside(sys.argv[2], int(sys.argv[3]), sys.argv[5:]))
