"""Build the same native source record for extraction and validation."""
import copy
import hashlib

import objective_attribution as attribution
import objective_grounding as grounding

CONTRACT = "secretary.objective-review/v1"


def source_record(page, manifest=None):
    source = page["source"]
    sid = "objective-" + page["pageId"]
    native = {"system": source["system"], "messageId": source["id"], "threadId": source["threadId"],
              "sourceSha256": source["sha256"], "rfc822MessageId": source.get("rfc822MessageId"),
              "direction": source.get("direction", "unknown"),
              "readerContract": CONTRACT, "representation": page["representation"],
              "offset": page["offset"], "end": page["end"], "totalChars": page["totalChars"]}
    attribution.record_context(page, native)
    if manifest and grounding.contract_for(manifest) in grounding.SOURCE_SELECTION_CONTRACTS:
        native['primarySource'] = {'identity': {k: native[k] for k in ('system', 'messageId', 'threadId', 'sourceSha256')},
            'headers': source['headers'], 'attachmentMetadata': source.get('attachmentMetadata', [])
            if 'inputContext' in page and page['representation']['representation'] == 'mime-text' else []}
    if manifest and grounding.contract_for(manifest) == grounding.CURRENT_CONTRACT:
        native['selectedInputContext'] = copy.deepcopy(page.get('inputContext'))
    return {"id": sid, "kind": "mail", "body": page["content"],
            "bodySha256": hashlib.sha256(page["content"].encode()).hexdigest(), "subject": source["headers"].get("subject", ""),
            "mailDate": source.get("mailDate"), "nativeRef": native,
            "authority": "secretary-native-objective-review", "bodyScope": "exact-reviewed-passage"}
