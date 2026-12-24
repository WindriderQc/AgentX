"""One native Hermes turn loop in the worker sandbox, bound to a new session."""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import sys


ALIAS = 'agentx-primary'
# The native agent and its auxiliary clients never receive a callable API URL.
# Only CodingAgent's explicit, non-retrying transport can reach the worker relay.
BASE = 'http://127.0.0.1:1/v1'
FILE_TOOLS = {'read_file', 'patch', 'write_file'}


def require(value, reason):
    if not value:
        raise SystemExit('Hermes worker: ' + reason)


def check_call(call, allowed, mode, paths):
    fn = call.function
    require(fn.name in allowed, 'unexpected tool')
    args = json.loads(fn.arguments)
    require(isinstance(args, dict), 'invalid tool arguments')
    if mode == 'source' or (mode == 'report' and fn.name in {'write_file', 'patch'}):
        # No alternate multi-file patch syntax may bypass the scoped path.
        path = args.get('path')
        require(isinstance(path, str) and path and 'patch' not in args, 'expected a single path')
        target = Path(path).resolve()
        if mode == 'source':
            require(str(target) in paths, 'file outside the assigned source set')
        else:
            require(target.is_relative_to(Path.cwd()), 'file outside the deliverable directory')


def complete(port, api_kwargs, tools, mode, paths, seen):
    from openai.types.chat import ChatCompletion
    require(api_kwargs['model'] == ALIAS and api_kwargs.get('tools') == tools, 'request changed')
    body = json.dumps({'model': ALIAS, 'messages': api_kwargs['messages'], 'tools': tools, 'stream': False})
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=3600)
    try:
        client.request('POST', '/v1/chat/completions', body.encode(), {'Content-Type': 'application/json'})
        with client.getresponse() as response:
            require(response.status == 200, f'local relay returned {response.status}')
            reply = ChatCompletion.model_validate(json.load(response))
    finally:
        client.close()
    require(reply.model == ALIAS and len(reply.choices) == 1, 'unexpected completion identity')
    choice = reply.choices[0]
    require(choice.finish_reason in {'stop', 'tool_calls'}, 'incomplete response')
    allowed = {item['function']['name'] for item in tools}
    calls = choice.message.tool_calls or []
    require(calls or (choice.finish_reason == 'stop' and (choice.message.content or '').strip()), 'empty response')
    for call in calls:
        require(call.id and call.id not in seen, 'duplicate tool identity')
        check_call(call, allowed, mode, paths)
        seen.add(call.id)
    return reply


def main(prompt, sid, port, context_size, mode, *paths):
    os.umask(0o077)
    require(re.fullmatch('hermes_[0-9a-f]{32}', sid), 'invalid session identity')
    require(mode in {'report', 'source', 'code'} and bool(paths) == (mode == 'source'), 'invalid mode')
    cwd = Path.cwd()
    require((mode == 'report' and cwd.parent == Path('/home/agent/deliverables'))
            or (mode != 'report' and cwd == Path('/workspace')), 'unexpected workspace')
    os.environ['TERMINAL_CWD'] = str(cwd)
    os.environ['HERMES_SINGLE_QUERY_SESSION'] = '1'
    profile = Path(os.environ['HERMES_HOME'])
    profile.mkdir(mode=0o700)
    store = Path.home() / '.hermes'
    store.mkdir(mode=0o700, exist_ok=True)
    require(store.resolve() == store and not any((store / ('state.db' + suffix)).is_symlink()
            for suffix in ('', '-wal', '-shm', '-journal')), 'unexpected session directory')
    model = {'default': ALIAS, 'provider': 'custom', 'api_mode': 'chat_completions',
             'api_key': 'local', 'base_url': BASE}
    # Only Core admits and sizes the native run. A custom Hermes client
    # rejects explicit hints below its profile minimum. Smaller lanes use
    # the same unhinted, externally bounded transport as Benchmark.
    if int(context_size) >= 64000:
        model['context_length'] = int(context_size)
    (profile / 'config.yaml').write_text(json.dumps({'model': model, 'compression': {'enabled': False}}))
    sys.path.insert(0, '/opt/hermes/workspace')
    from persistence_assembly import open_persistence, profile_scope
    from run_agent import AIAgent

    seen = set()

    class CodingAgent(AIAgent):
        def _interruptible_api_call(self, api_kwargs):
            try:
                require(self.session_id == sid, 'session identity changed')
                return complete(int(port), api_kwargs, tools, mode, paths, seen)
            except Exception as exc:
                # No retry on a transport failure or an ambiguous model result.
                raise SystemExit('Hermes worker: unconfirmed completion (' + type(exc).__name__ + ')') from None

    with open_persistence(profile_scope(home=store), eager=True) as db:
        require(db.sessions.get(sid) is None, 'session already exists')
        agent = CodingAgent(
            model=ALIAS, provider='custom', api_mode='chat_completions', base_url=BASE, api_key='local',
            enabled_toolsets=['file'] if mode == 'source' else ['file', 'terminal'],
            session_id=sid, persistence=db, platform='cli', cwd=str(cwd),
            skip_context_files=True, skip_memory=True, skip_background_review=True, quiet_mode=True,
        )
        try:
            agent._disable_streaming = True
            wanted = FILE_TOOLS if mode == 'source' else FILE_TOOLS | {'search_files', 'terminal'}
            tools = [t for t in agent.tools if t['function']['name'] in wanted]
            agent.tools = list(tools)
            agent.valid_tool_names = {t['function']['name'] for t in tools}
            require(agent.valid_tool_names == wanted, 'native tool set unavailable')
            result = agent.run_conversation(Path(prompt).read_text(encoding='utf-8'))
            require(agent.session_id == sid and result['completed'] and not any(result[k] for k in (
                'failed', 'partial', 'interrupted', 'user_intervened', 'tool_calls_refused'))
                and result['provider'] == 'custom' and result['requested_model'] == result['model'] == ALIAS
                and result['served_model'] in (None, ALIAS), 'incomplete session')
            session = db.sessions.get(sid)
            require(session and session.cwd == str(cwd) and session.message_count > 1,
                    'native history was not persisted')
            print(result['final_response'], flush=True)
        finally:
            agent.close()


if __name__ == '__main__':
    main(*sys.argv[1:])
