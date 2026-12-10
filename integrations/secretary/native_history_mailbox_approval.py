"""Read the distinct owner decision on the exact selected Gmail messages."""
import json
import urllib.error
import urllib.request
import uuid

from native_history_decisions import digest, invalid_constant, pairs
from native_history_manifest_confirmation import components, date
from native_history_semantic_acceptance import require

GAP = 'native_manifest_approval_binding_unavailable'


def capture(core, manifest_id, semantic_id, saved, checks, before, manifest, restoration, semantic, *, opener=urllib.request.urlopen):
    selected, current = components(saved, checks, before, manifest, restoration)
    require(semantic['nativeValidationGaps'] == [GAP] and all(semantic.get(field) is True for field in
        ('semanticAcceptance', 'decisionReconciliationAccepted', 'preservationAccepted')))
    snapshot = manifest['snapshot']
    accounts = {row['snapshot']['mailbox']['accountSelectionSha256'] for row in snapshot['mailbox']}
    require(len(accounts) == 1 and len(selected) == len(snapshot['sources']))
    binding = {'contract': 'agentx.history-mailbox-approval/v1', 'action': 'trash_selected_messages',
        'manifestRequestId': manifest_id, 'semanticRequestId': semantic_id,
        'semanticEvidenceSha256': semantic['fingerprint'], 'manifestSha256': manifest['fingerprint'],
        'accountSelectionSha256': accounts.pop(), 'before': current['before'],
        'messages': [{k: ref[k] for k in ('messageId', 'threadId', 'sourceSha256')} for ref in snapshot['sources']]}
    body = {'checks': selected, 'before': current['before'], 'semanticRequestId': semantic_id}
    expected = {**binding, 'bindingSha256': digest(binding), 'approvalBound': True,
        'executionAllowed': False, 'mailboxEffects': 0, 'authenticatedPerson': None, 'recordedVia': 'private_lan_surface'}
    observed = []
    observation_ids = []
    for _ in range(2):
        observation_id = str(uuid.uuid4())
        require(observation_id not in observation_ids)
        observation_ids.append(observation_id)
        request = urllib.request.Request(f"{core.rstrip('/')}/api/secretary/history/manifest-confirmations/{manifest_id}/mailbox-approval/current",
            data=json.dumps({**body, 'observationId': observation_id}, allow_nan=False).encode(), headers={'x-service-caller': 'secretary-retention-review', 'Content-Type': 'application/json'})
        try:
            with opener(request, timeout=1800) as response:
                raw = response.read(32769)
        except (urllib.error.URLError, TimeoutError, OSError):
            raise ValueError('Current exact mailbox approval is unavailable') from None
        require(len(raw) <= 32768)
        envelope = json.loads(raw, object_pairs_hook=pairs, parse_constant=invalid_constant)
        value = envelope.get('data') if isinstance(envelope, dict) and envelope.get('ok') is True else None
        require(isinstance(value, dict) and set(value) == set(expected) | {'decidedAt', 'observationId'})
        require(value.pop('observationId') == observation_id)
        require(date(value['decidedAt']) <= date(semantic['observedAt']))
        require(digest({k: value[k] for k in expected}) == digest(expected))
        observed.append(value)
    require(observed[0] == observed[1])
    return {**observed[1], 'initialObservationId': observation_ids[0], 'observationId': observation_ids[1]}
