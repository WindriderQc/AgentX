"""Closed, bounded Core evidence contract. This module never reads or dispatches images."""
import hashlib
import json
import re


def _uuid(value):
    return isinstance(value, str) and bool(re.fullmatch(
        '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', value))


def _completed(evidence):
    receipt = evidence.get('nativeReceipt')
    if (not isinstance(receipt, dict)
            or set(receipt) != {'source', 'mode', 'requestId', 'runId', 'completion', 'requested'}
            or receipt['completion'] != 'completed' or type(evidence.get('version')) is not int):
        return False
    if evidence['version'] == 2:
        return (evidence.get('source') == 'agentx-vision' and receipt['source'] == 'agentx'
                and receipt['mode'] == 'vision' and receipt['requested'] == {'model': 'agentx-primary'}
                and _uuid(receipt['requestId']) and _uuid(receipt['runId']))
    # A historical receipt cannot be presented as evidence from the new reader.
    return (evidence['version'] == 1 and evidence.get('source') == 'openclaw-main'
            and receipt['source'] == 'openclaw' and receipt['mode'] == 'agent'
            and receipt['requested'] == {'agentId': 'main'} and isinstance(receipt['requestId'], str)
            and re.fullmatch('[a-f0-9-]{36}', receipt['requestId']) and isinstance(receipt['runId'], str)
            and 1 <= len(receipt['runId']) <= 260 and not re.search('[\x00-\x1f]', receipt['runId']))


def validate(payload, request):
    evidence = payload.get('referenceInspection')
    def fail():
        raise ValueError('Invalid verified reference-inspection evidence')
    def fields(value, allowed):
        return isinstance(value, dict) and not (set(value) - set(allowed))
    def sha(value):
        return isinstance(value, str) and bool(re.fullmatch('[a-f0-9]{64}', value))
    def positive(value):
        return type(value) is int and value > 0
    if evidence is None:
        if request.get('inspectReferences') is True:
            fail()
        return False
    if (not fields(evidence, ['version', 'source', 'referenceSha256', 'references', 'analysis', 'nativeReceipt'])
            or not _completed(evidence)
            or not sha(evidence.get('referenceSha256')) or not isinstance(evidence.get('analysis'), str)
            or not evidence['analysis'].strip() or len(evidence['analysis'].encode('utf-16-le')) // 2 > 16000
            or not isinstance(evidence.get('references'), list) or not 1 <= len(evidence['references']) <= 2):
        fail()
    for position, row in enumerate(evidence['references']):
        if (not fields(row, ['kind', 'operationId', 'attachmentId', 'sha256', 'position', 'mimeType', 'byteLength', 'width', 'height', 'original', 'transform'])
                or row.get('position') != position or not sha(row.get('sha256'))
                or row.get('mimeType') not in ('image/png', 'image/jpeg')
                or not all(positive(row.get(key)) for key in ('byteLength', 'width', 'height'))
                or row.get('kind') not in ('parent', 'upload', 'sketch')):
            fail()
        if row['kind'] == 'parent':
            if position != 0 or not isinstance(row.get('operationId'), str) or not re.fullmatch('[a-f0-9-]{36}', row['operationId']):
                fail()
        elif not isinstance(row.get('attachmentId'), str) or not re.fullmatch('[a-f0-9]{24}', row['attachmentId']):
            fail()
        if row['kind'] == 'sketch' and position != len(evidence['references']) - 1:
            fail()
        if 'original' in row and (not fields(row['original'], ['sha256', 'mimeType', 'byteLength'])
                or not sha(row['original'].get('sha256')) or not isinstance(row['original'].get('mimeType'), str)
                or not positive(row['original'].get('byteLength'))):
            fail()
        if 'transform' in row and row['transform'] != 'browser-working-copy-v1':
            fail()
    if sum(row['byteLength'] for row in evidence['references']) > 3 * 1024 * 1024:
        fail()
    serialized = json.dumps(evidence['references'], ensure_ascii=False, separators=(',', ':'))
    if (hashlib.sha256(serialized.encode()).hexdigest() != evidence['referenceSha256']
            or request.get('inspectReferences') is not True or request.get('references') != evidence['references']):
        fail()
    return True
