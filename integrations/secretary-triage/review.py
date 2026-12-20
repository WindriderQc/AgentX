"""Prepare the issued evidence page and check extraction before any proposal."""

from copy import deepcopy
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from unicodedata import category

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "secretary"))
from evidence_record import attribute_page_review
from evidence_store import load
from mail_catchup import Archive, CURRENT_DAYS, INSTRUCTIONS, REVIEW_SCHEMA, page_prompt, to_review
from quote_attribution import needs_reconciliation
from review_attempts import unsettled


SCHEMA = deepcopy(REVIEW_SCHEMA)
SCHEMA["additionalProperties"] = False
for section in SCHEMA["properties"].values():
    if section.get("items", {}).get("type") == "object":
        section["items"]["additionalProperties"] = False
ACTION = SCHEMA["properties"]["actions"]["items"]
ACTION["properties"]["propose"] = {"type": "boolean"}
ACTION["required"].append("propose")
GUIDANCE = INSTRUCTIONS + """
Set propose=true only for a distinct, explicit, recent, still-current request addressed to the owner.
The only possible consequence is a private proposal for human review. No quotes or prior findings.
Use a short neutral action title (at most 200 characters). Never supply a receipt or task ID.
"""


def check(value, schema):
    kind = schema["type"]
    if kind == "object":
        if not isinstance(value, dict) or set(value) != set(schema["required"]):
            raise ValueError
        for key, child in value.items():
            check(child, schema["properties"][key])
    elif kind == "array":
        if not isinstance(value, list):
            raise ValueError
        for item in value:
            check(item, schema["items"])
    elif kind == "boolean":
        if type(value) is not bool:
            raise ValueError
    elif kind != "string" or not isinstance(value, str) or ("enum" in schema and value not in schema["enum"]):
        raise ValueError


def blank_text(text):
    # Match String.trim() in the scheduled runner, including a byte order mark.
    return all(char in "\t\n\v\f\r\ufeff" or category(char).startswith("Z") for char in text)


def blank_body_review(archive, manifest, page):
    # A stale or truncated cursor must not turn a real page into a blank one.
    # Rebuild the page (including its content-based ID) from the archive.
    current = next((p for p in archive.review_pages(manifest) if p["pageId"] == page["pageId"]), None)
    fields = ("threadId", "messageId", "kind", "offset", "totalChars", "moreOfThisSource",
              "attachment", "externalUntrustedContent")
    if not current or any(current[key] != page[key] for key in fields):
        raise ValueError
    unresolved = []
    mime = current["sourceContext"]["mimeOverview"]
    parts = mime["declaredTextParts"]
    if mime["structureTruncated"] or len(parts) > 1 or any(not p["contentAvailable"] for p in parts):
        unresolved.append("La page de texte vide ne permet pas de vérifier toutes les versions MIME.")
    review = to_review(current, {"summary": "Cette page du corps du message ne contient aucun texte lisible.",
                                 "unresolved": unresolved})
    review["reviewedBy"] = "secretary-triage:blank-body"
    return {"local": "blank-body", "review": review, "proposed": []}


def retain_cited_findings(review, raw, content):
    """Keep the page partial when a non-proposal cites text absent from the source."""
    proposed = []
    for kind, label in (("actions", "action"), ("memories", "souvenir"), ("deliverables", "livrable")):
        kept = []
        for row, original in zip(review[kind], raw[kind], strict=True):
            propose = kind == "actions" and original["propose"]
            if row["excerpt"] and row["excerpt"] not in content:
                if propose:
                    raise ValueError
                continue
            if propose:
                proposed.append(len(kept))
            kept.append(row)
        if len(kept) != len(review[kind]):
            review["unresolved"].append(
                f"Au moins un élément de type « {label} » a été écarté. Vérifier la citation absente de cette page.")
            review[kind] = kept
    return proposed


def prepare(root, request):
    page = load(root / "native-worker.json", {}).get("issued")
    if (not page or page["pageId"] != request["pageId"] or page["evidenceHash"] != request["evidenceHash"]
            or unsettled(root)):
        raise ValueError
    manifest = load(root / "threads" / page["threadId"] / "manifest.json")
    if not manifest or manifest["evidenceHash"] != page["evidenceHash"]:
        raise ValueError
    archive = Archive(root)
    if page["kind"] == "body" and blank_text(page["externalUntrustedContent"]):
        if "raw" in request:
            raise ValueError
        return blank_body_review(archive, manifest, page)
    if "raw" not in request:
        return {"instructions": GUIDANCE, "schema": SCHEMA,
                "source": page_prompt(archive, page, page.get("namedCorrespondence", False))}

    raw = request["raw"]
    check(raw, SCHEMA)
    review = to_review(page, raw)
    review.pop("reviewedBy", None)
    if not review["summary"]:
        raise ValueError
    proposed = retain_cited_findings(review, raw, page["externalUntrustedContent"])
    # Attribute a copy before creating any task. native_record independently
    # rechecks the issued page and computes authoritative attribution at save.
    if proposed:
        actions = attribute_page_review(archive, page, deepcopy(review), manifest)["actions"]
        source = next(item for item in manifest["messages"] if item["id"] == page["messageId"])
        when = datetime.fromtimestamp(int(source["internalDate"]) / 1000, timezone.utc)
        age = (datetime.now(timezone.utc) - when).total_seconds()
        context = page["sourceContext"]
        if (context["messageDirection"] != "received" or context["containerHasNewerMessages"] is not False
                or page["kind"] != "body" or page["offset"] != 0 or page["moreOfThisSource"] is not False
                or not 0 <= age <= CURRENT_DAYS * 86400):
            raise ValueError
        for i in proposed:
            item = actions[i]
            attr = item["attribution"]
            if (attr["state"] != "container" or needs_reconciliation(attr) or item["status"] != "current"
                    or not item["owner"] or not item["excerpt"] or len(item["text"]) > 200):
                raise ValueError
    return {"review": review, "proposed": proposed}


if __name__ == "__main__":
    print(json.dumps(prepare(Path(sys.argv[1]), json.load(sys.stdin)), ensure_ascii=False))
