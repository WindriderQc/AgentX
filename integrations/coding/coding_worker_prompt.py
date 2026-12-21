"""Carry worker prompts through a private read-only file, never an exec argument."""
from pathlib import Path
import importlib.util
import tempfile

SANDBOX_PROMPT = '/tmp/agentx-worker-prompt.txt'


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(r, workspace, home, prompt, seconds, progress, *, read_only, on_stop,
        harness='dsh', model='', context_size=None):
    # Keep the host file outside the worker's writable home. Bubblewrap exposes
    # only this file, read-only, for the lifetime of the supervised process.
    with tempfile.TemporaryDirectory(prefix='.agentx-worker-input-', dir=home.parent) as directory:
        path = Path(directory) / 'prompt.txt'
        path.write_bytes(prompt.encode('utf-8'))
        path.chmod(0o400)
        capture = None
        options = {}
        try:
            if harness == 'hermes':
                if not getattr(progress, 'path', None):
                    raise ValueError('Hermes requires an exact worker receipt')
                module = load('coding_opencode_history')
                capture = module.Capture(progress, home, workspace, read_only=read_only, harness='hermes')
                policy = r.harness.implementation_policy(progress, read_only=read_only)
                options = {'native_session': capture.value['nativeSessionId'],
                           'edit_paths': (policy or {}).get('read_paths')}
            adapter = (r.harness.invocation(harness, SANDBOX_PROMPT, model, context_size, r.relay_port,
                                           getattr(r, 'dsh_root', None), read_only=read_only, **options)
                       if getattr(r, 'harness', None) else {
                           'command': ['python3', '/opt/coding/model_relay.py', 'inside', '/home/agent/model.sock',
                                       str(r.relay_port), '--', 'node', '--require',
                                       '/opt/coding/coding_worker_prompt.cjs', '/opt/dsh/node_modules/.bin/dsh',
                                       SANDBOX_PROMPT, '--profile', 'headless', '--patch',
                                       '/home/agent/.dsh/agentx.patch.json', '--patch',
                                       '/opt/coding/guard.patch.yml', '--'],
                           'environment': {}, 'binds': []})
            command = list(adapter['command'])
            if harness == 'opencode' and progress and getattr(progress, 'path', None):
                module = load('coding_opencode_history')
                capture = module.Capture(progress, home, workspace, read_only=read_only)
            if capture:
                progress.native_history = load('coding_opencode_events').Observer(capture)
            sandboxed = r.sandbox(workspace, home, command, network=False, timeout_seconds=seconds,
                read_only=read_only, role_request_id=progress.request_id if read_only else '', prompt_file=path,
                environment=adapter['environment'], extra_binds=adapter['binds'])
            result = r.supervise(sandboxed, progress, home, workspace, on_stop=on_stop,
                **({'output_observer': capture.scan} if capture else {}))
            if capture:
                capture.finish(result.returncode)
            return result
        except BaseException:
            if capture:
                capture.finish(None)
            raise
        finally:
            if capture:
                progress.native_history = None
