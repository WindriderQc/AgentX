"""Replaceable local coding harness adapters.

Core and the host controller own identity, admission, budgets, workspaces and
delivery. A harness only receives one prompt and the already bounded workspace.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re

HARNESSES = ('dsh', 'opencode', 'hermes')
IMPLEMENTATION_OUTPUT_TOKENS = 4096


def implementation_policy(progress, *, read_only=False):
    """The runner's source step owns this policy, independently of the harness."""
    step = getattr(progress, 'step', None)
    if (read_only or getattr(progress, 'report_mode', False) or not isinstance(step, dict)
            or step.get('resultKind') != 'source'):
        return None
    policy = {'max_tokens': IMPLEMENTATION_OUTPUT_TOKENS, 'reasoning_effort': 'none'}
    if step.get('sourceContext') == 'complete_pair':
        policy['tools'] = 'edit_only'
        policy['read_paths'] = ['/workspace/' + path for path in step['sourcePaths']]
    return policy


def dsh_patch(model: str, context_size: int | None = None, relay_port=8377, *, max_tokens=None) -> list[dict]:
    if context_size is not None and (type(context_size) is not int or context_size <= 0):
        raise RuntimeError('Coding context is unavailable')
    if max_tokens is not None and (type(max_tokens) is not int or not 1 <= max_tokens <= 32768):
        raise RuntimeError('Coding output allowance is invalid')
    model_config = {'id': model, 'maxTokens': 32768 if max_tokens is None else max_tokens}
    if context_size is not None:
        model_config['contextWindow'] = context_size
    return [
        {'id': 'llm-pi-ai', 'config': {'providers': {'agentx-core': {
            'displayName': 'AgentX Core', 'apiKeyEnv': 'AGENTX_CORE_API_KEY',
            'api': 'openai-completions', 'baseURL': f'http://127.0.0.1:{relay_port}/v1',
            'compat': {'supportsDeveloperRole': False, 'maxTokensField': 'max_tokens', 'thinkingFormat': 'deepseek'},
            'models': [model_config],
        }}}},
        {'id': 'agent-default-model', 'config': {'provider': 'agentx-core', 'model': model}},
    ]


def selected() -> str:
    value = os.environ.get('AGENTX_CODING_HARNESS', 'dsh').strip().lower()
    if value not in HARNESSES:
        raise RuntimeError(f'Unsupported coding harness: {value or "(empty)"}')
    return value


def dsh_command(prompt_path: str) -> list[str]:
    return ['node', '--require', '/opt/coding/coding_worker_prompt.cjs',
            '/opt/dsh/node_modules/.bin/dsh', prompt_path, '--profile', 'headless',
            '--patch', '/home/agent/.dsh/agentx.patch.json',
            '--patch', '/opt/coding/guard.patch.yml', '--']


def opencode_runtime() -> tuple[Path, str]:
    root = Path(os.environ.get('AGENTX_OPENCODE_ROOT', str(Path.home() / 'opencode'))).resolve()
    entry = os.environ.get('AGENTX_OPENCODE_ENTRY', 'bin/opencode').strip()
    if not entry or entry.startswith('/') or '..' in Path(entry).parts or not re.fullmatch(r'[A-Za-z0-9._/-]+', entry):
        raise RuntimeError('AGENTX_OPENCODE_ENTRY must be a relative executable path')
    executable = root / entry
    if not root.is_dir() or not executable.is_file():
        raise RuntimeError('The configured OpenCode runtime is unavailable')
    return root, entry


def opencode_config(model: str, context_size: int | None, relay_port=8377, *, read_only=False) -> str:
    if context_size is not None and (type(context_size) is not int or context_size <= 0):
        raise RuntimeError('Coding context is unavailable')
    limits = {'output': 32768}
    if context_size:
        limits['context'] = context_size
    value = {
        '$schema': 'https://opencode.ai/config.json',
        'model': f'agentx-core/{model}',
        'small_model': f'agentx-core/{model}',
        'enabled_providers': ['agentx-core'],
        'provider': {'agentx-core': {
            'npm': '@ai-sdk/openai-compatible', 'name': 'AgentX Core',
            'options': {'baseURL': f'http://127.0.0.1:{relay_port}/v1', 'apiKey': 'local-no-auth'},
            'models': {model: {'name': model, 'limit': limits}},
        }},
        'permission': {
            'read': 'allow', 'edit': 'allow', 'glob': 'allow', 'grep': 'allow', 'list': 'allow',
            'shell': 'allow', 'task': 'deny', 'external_directory': 'deny',
            'webfetch': 'deny', 'websearch': 'deny', 'question': 'deny',
        },
        'plugin': [],
    }
    if read_only:
        # Report tools work from their private deliverable directory. Their
        # source is a separate read-only Bubblewrap mount, outside that cwd.
        value['permission']['external_directory'] = {'*': 'deny', '/workspace': 'allow', '/workspace/**': 'allow'}
        value['permission']['edit'] = {'*': 'allow', '/workspace': 'deny', '/workspace/**': 'deny'}
    return json.dumps(value, separators=(',', ':'))


def hermes_runtime() -> Path:
    """Use a dedicated, relocatable installation. Never mount a personal home."""
    configured = os.environ.get('AGENTX_HERMES_ROOT', '')
    if not configured or not Path(configured).is_absolute():
        raise RuntimeError('AGENTX_HERMES_ROOT must name an absolute Hermes runtime directory')
    root = Path(configured).resolve()
    for name in ('venv', 'python', 'workspace'):
        directory = root / name
        if not directory.is_dir() or directory.is_symlink():
            raise RuntimeError('Hermes requires a self-contained installation')
    interpreter = root / 'venv/bin/python'
    if (not interpreter.is_file() or not os.access(interpreter, os.X_OK)
            or not interpreter.resolve().is_relative_to(root)
            or not (root / 'workspace/run_agent.py').is_file()):
        raise RuntimeError('The configured Hermes runtime is unavailable')
    return root


def invocation(harness: str, prompt_path: str, model: str, context_size: int | None = None,
               relay_port=8377, dsh_root: Path | None = None, *, read_only=False,
               native_session=None, edit_paths=None) -> dict:
    relay = ['python3', '/opt/coding/model_relay.py', 'inside', '/home/agent/model.sock', str(relay_port), '--']
    if harness == 'dsh':
        binds = [(str(dsh_root), '/opt/dsh')] if dsh_root is not None else []
        return {'command': [*relay, *dsh_command(prompt_path)], 'environment': {}, 'binds': binds}
    if harness == 'hermes':
        if not isinstance(native_session, str) or not re.fullmatch(r'hermes_[0-9a-f]{32}', native_session):
            raise ValueError('A native Hermes session identity is required')
        if context_size is not None and (type(context_size) is not int or context_size <= 0):
            raise ValueError('Coding context is unavailable')
        if edit_paths is not None and (read_only or not isinstance(edit_paths, list)
                or not 1 <= len(edit_paths) <= 2 or any(not isinstance(p, str)
                or not p.startswith('/workspace/') or '..' in Path(p).parts for p in edit_paths)):
            raise ValueError('Invalid source editing policy')
        root = hermes_runtime()
        command = ['/opt/hermes/venv/bin/python', '-IB', '/opt/coding/coding_hermes_launcher.py',
                   prompt_path, native_session, str(relay_port), str(context_size or 0),
                   'report' if read_only else 'source' if edit_paths else 'code', *(edit_paths or [])]
        return {'command': [*relay, *command], 'environment': {
            'HERMES_HOME': '/tmp/worker-hermes', 'HERMES_DISABLE_LAZY_INSTALLS': '1',
            'TERMINAL_ENV': 'local', 'TERM': 'dumb', 'SHELL': '/bin/bash',
        }, 'binds': [(str(root / d), '/opt/hermes/' + d) for d in ('workspace', 'venv', 'python')]}
    if harness == 'opencode':
        root, entry = opencode_runtime()
        # OpenCode's --file option is variadic. Keep the positional instruction
        # before it and the single prompt path last, or the instruction is parsed
        # as a second filename and the run exits before reaching the model.
        command = ['/opt/harness/' + entry, 'run',
                   'Implement the attached task. Follow its instructions exactly.',
                   '--model', f'agentx-core/{model}', '--agent', 'build',
                   '--format', 'json', '--auto', '--file', prompt_path]
        environment = {
            'OPENCODE_CONFIG_CONTENT': opencode_config(model, context_size, relay_port, read_only=read_only),
            'OPENCODE_DISABLE_AUTOUPDATE': 'true', 'OPENCODE_DISABLE_DEFAULT_PLUGINS': 'true',
            'OPENCODE_DISABLE_LSP_DOWNLOAD': 'true', 'OPENCODE_DISABLE_MODELS_FETCH': 'true',
            'OPENCODE_CONFIG_DIR': '/home/agent/.config/opencode',
            'XDG_DATA_HOME': '/home/agent/.local/share', 'XDG_CACHE_HOME': '/home/agent/.cache',
        }
        return {'command': [*relay, *command], 'environment': environment,
                'binds': [(str(root), '/opt/harness')]}
    raise RuntimeError(f'Unsupported coding harness: {harness}')
