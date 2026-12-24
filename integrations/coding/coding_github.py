"""Bounded exact-commit observations; external output is evidence, never commands."""
from __future__ import annotations
import re
from urllib.request import Request, build_opener, HTTPRedirectHandler, urlopen
from urllib.error import HTTPError
from urllib.parse import urlparse

STATES = {'success': 'success', 'failure': 'failure', 'cancelled': 'cancelled',
          'timed_out': 'timeout', 'action_required': 'failure', 'startup_failure': 'failure',
          'neutral': 'not_executed', 'skipped': 'not_executed', 'stale': 'not_executed'}
def observe(request, repository, task_id, expected, token):
    if task_id == '0909' or expected.get('branch') != f'agentx/coding-task-{task_id}' or expected.get('base') != 'main':
        raise RuntimeError('Unapproved PR identity')
    number = expected.get('number')
    if type(number) is not int or not 1 <= number <= 1000000:
        raise RuntimeError('Invalid PR number')
    origin = f'https://api.github.com/repos/{repository}'
    pr = request(f'{origin}/pulls/{number}', token=token)
    if pr['head']['ref'] != expected['branch'] or pr['base']['ref'] != expected['base'] or pr['head']['repo']['full_name'] != repository:
        raise RuntimeError('PR branch, repository or target changed')
    head = pr['head']['sha']
    if not re.fullmatch('[a-f0-9]{40}', head):
        raise RuntimeError('Invalid GitHub head')
    result = request(f'{origin}/commits/{head}/check-runs?per_page=100', token=token)
    if result.get('total_count', 0) > 100:
        raise RuntimeError('CI observation exceeds the bounded check budget')
    checks = []
    # GitHub may retain reruns. Only the newest record for a name is a verdict.
    latest = {}
    for check in result.get('check_runs', []):
        name = str(check.get('name', ''))[:160]
        if name not in latest or check['id'] > latest[name]['id']:
            latest[name] = check
    diagnostic_budget = 4
    # One coverage read per check: the five required checks plus core's
    # parallel jobs (three Jest shards, surfaces, Python).
    coverage_budget = 10
    for name, check in sorted(latest.items()):
        failed = check.get('conclusion') in {'failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'}
        detail = diagnostics(request, origin, check, token) if failed and diagnostic_budget > 0 else []
        if failed:
            diagnostic_budget -= 1
            if not detail:
                detail = ['No bounded diagnostic available; inspect the linked CI check.']
        coverage = check_coverage(request, origin, check, token) if coverage_budget > 0 else 'coverage read budget exceeded'
        coverage_budget -= 1
        checks.append({'name': name, 'head': check.get('head_sha'), 'coverage': coverage,
                       'state': STATES.get(check.get('conclusion'), 'pending'),
                       'diagnostics': detail,
                       'url': check.get('html_url') if str(check.get('html_url', '')).startswith('https://github.com/') else None})
    return {'head': head, 'baseHead': pr['base']['sha'], 'number': number,
            'state': pr['state'], 'merged': pr.get('merged', False),
            'mergeable': 'conflict' if pr.get('mergeable') is False else 'clean' if pr.get('mergeable') is True else 'unknown',
            'checks': checks, 'coverage': 'check-runs; unconfigured checks and native product acceptance remain unverified'}


def clean(value, maximum=1600):
    text = re.sub(r'[\x00-\x08\x0b-\x1f\x7f]', '', str(value or ''))
    text = re.sub(r'\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9]+)\b', '[redacted]', text)
    text = re.sub(r'(?i)(authorization|password|api[_-]?key|token)\s*[:=]\s*\S+', r'\1=[redacted]', text)
    return text[-maximum:]

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def job_log(origin, job_id, token):
    # GitHub's signed log redirect receives no credentials. Bound bytes/time;
    # logs stay private evidence and never enter the public PR description.
    req = Request(f'{origin}/actions/jobs/{job_id}/logs', headers={'Authorization': f'Bearer {token}'})
    try:
        response = build_opener(NoRedirect).open(req, timeout=5)
    except HTTPError as error:
        if error.code not in {302, 307}:
            raise
        target = error.headers.get('Location', '')
        parsed = urlparse(target)
        if parsed.scheme != 'https' or not parsed.hostname or not parsed.hostname.endswith(('.githubusercontent.com', '.blob.core.windows.net')):
            raise RuntimeError('Unapproved log redirect')
        response = urlopen(target, timeout=5)
    with response:
        raw = response.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024:
        return 'CI log exceeds the bounded read budget; inspect the linked job.'
    lines = raw.decode(errors='replace').splitlines()
    failures = [line for line in lines if re.search(r'FAIL|Error:|AssertionError|Expected:|Received:|●|FAILED', line)]
    return clean('\n'.join(failures[-12:] or lines[-12:]), 2000)

def diagnostics(request, origin, check, token):
    output = check.get('output') or {}
    entries = [clean(output.get('summary')), clean(output.get('text'))]
    if output.get('annotations_count'):
        annotations = request(f'{origin}/check-runs/{check["id"]}/annotations?per_page=20', token=token)
        entries.extend(clean(f'{item.get("path")}:{item.get("start_line")}: {item.get("message")}', 400) for item in annotations[:10])
    # Native check summaries may omit the failing test. Actions logs provide a
    # bounded diagnostic, labelled untrusted by the runner prompt.
    job = re.search(r'/actions/runs/\d+/job/(\d+)', str(check.get('details_url') or check.get('html_url') or ''))
    if job:
        try:
            entries.append(job_log(origin, job.group(1), token))
        except Exception:
            entries.append('Job log unavailable; inspect the linked CI check.')
    return [entry for entry in entries if entry][:12]


# Labels are evidence of coverage, not an execution trace. Match ordinary
# descriptions by word, including components of script and build task names.
VERIFICATION_STEP = re.compile(
    r'unittest|pytest|smoke|Compose renders|Scripts parse|round trip'
    r'|\b(?:tests?|testing|testsuite|testng|testcafe|testem|testr|runtests?|gotestsum|vitest|ctest|nextest|vstest'
    r'|doctests?|gtest|googletest|minitest|nosetests?|xctest)\b', re.I)
IDENTIFIER_BREAK = re.compile(r'(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])')
FILE_OPERATION = re.compile(
    r'^(?:upload|download|publish|archive|collect|copy|cp|mv|install|cache|cat|chmod|rm|mkdir|echo|tar|zip|unzip|gzip|rsync)(?:\s|$)', re.I)
PACKAGE_SETUP = re.compile(
    r'^(?:npm|pnpm|yarn|cargo|go|gem|composer|pip\d*|apt(?:-get)?|brew|uv pip|python[\d.]* -m pip)'
    r'(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+(?:install|i|add|ci|uninstall|remove|update)(?:\s|$)', re.I)
COMMAND_LABEL = re.compile(
    r'^(?:\S*[/\\]|[a-z]+tests?\d*(?:\s|$)|'
    r'(?:sudo|env|php|python[\d.]*|make|gmake|ninja|cargo|gradlew?|npm|npx|pnpm|yarn)\s)', re.I)
# Keep references to reports attached to the file operation. A second
# clause may invoke any supported runner, including through an interpreter.
CLAUSE_BREAK = re.compile(
    r'[;&|\n]+|(?:\s+(?:and(?:\s+then)?|then)|[,+])\s+'
    r'(?!tests?[-_.\s]+(?:reports?|results?|logs?)\b)', re.I)
RESULT_ACTION = re.compile(
    r'^[\w.-]+/[\w./-]*(?:publish|upload|download|report|cache)[\w./-]*@\S+$', re.I)


def operation_label(part):
    # Recognize file operations even behind a wrapper or absolute path.
    fields = iter(part.split())
    for field in fields:
        program = re.split(r'[/\\]', field.strip('"\''))[-1].casefold()
        if program in ('sudo', 'env', 'command', 'exec', 'time') or re.match(r'\w+=', field):
            continue
        if field.startswith('-'):
            if field in ('-u', '-g', '--user', '--group'):
                next(fields, None)
            continue
        return ' '.join([program, *fields])
    return ''


def is_verification(name):
    """Estimate verification from a job label, counting a mixed step once.

    The API does not say which commands actually ran. Custom names can be
    ambiguous, so this summary must never change the underlying check verdict.
    """
    command = False
    for clause in CLAUSE_BREAK.split(name):
        part = clause.strip()
        run = re.match(r'(?:run|execute)\s+', part, re.I)
        if run:
            part = part[run.end():]
        command = command or bool(run or COMMAND_LABEL.match(part))
        operation = operation_label(part)
        if RESULT_ACTION.fullmatch(part) or PACKAGE_SETUP.match(operation):
            continue
        # A suite description may start with "Cache". A file command such
        # as "mkdir -p tests" never becomes a suite based on its destination.
        cache_suite = re.fullmatch(r'cache\s+.+\s+tests?(?:\s*[\[(].+[\])])?', part, re.I)
        if FILE_OPERATION.match(operation) and not cache_suite:
            continue
        # Filter reports by operation. A JSON or XML path may be the only
        # evidence of a test collection passed to a runner.
        label = re.sub(r'[_0-9]+', ' ', part)
        words = IDENTIFIER_BREAK.sub(' ', label)
        if VERIFICATION_STEP.search(label) or VERIFICATION_STEP.search(words):
            return True
        # Project-specific commands can contain compound runner names.
        # Check identifier components here too, e.g. fetchLatestRelease.
        if command:
            for word in re.findall(r'[a-z]+', words.casefold()):
                if word.endswith(('test', 'tests')) and not re.fullmatch(r'(?:latest|contest|attest|detest|protest)s?', word):
                    return True
    return False


def verification_steps(steps):
    # A pre-hook precedes its action and a post-hook follows it. Standalone
    # checks like "Post deployment smoke tests" are also valid job steps.
    names = [str(step.get('name', '')).strip() for step in steps]
    first, last = {}, {}
    for index, name in enumerate(names):
        first.setdefault(name.casefold(), index)
        last[name.casefold()] = index
    for index, (step, name) in enumerate(zip(steps, names)):
        hook = re.match(r'(pre|post)\s+(.+)', name.casefold(), re.S)
        if hook:
            phase, action = hook.groups()
            if action in first:
                if (phase == 'pre' and index < last[action]) or (phase == 'post' and index > first[action]):
                    continue
            elif re.match(r'run\s+', action) or re.fullmatch(r'[\w.-]+/[\w./-]+@\S+', action):
                # A partial job can contain only the generated Run or action hook.
                continue
        if is_verification(name):
            yield step


def check_coverage(request, origin, check, token):
    job = re.search(r'/actions/runs/\d+/job/(\d+)', str(check.get('details_url') or check.get('html_url') or ''))
    if not job:
        return 'execution coverage unverified'
    try:
        result = request(f'{origin}/actions/jobs/{job.group(1)}', token=token)
        steps = list(verification_steps(result.get('steps', [])))
        if not steps:
            return 'no verification steps reported'
        performed = sum(step.get('conclusion') == 'success' for step in steps)
        skipped = sum(step.get('conclusion') == 'skipped' for step in steps)
        return f'{performed} verification steps succeeded; {skipped} skipped/out of scope; {len(steps) - performed - skipped} pending/failed'
    except Exception:
        return 'execution coverage unavailable; check status alone is not product acceptance'
