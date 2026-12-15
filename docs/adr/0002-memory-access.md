# Memory classification and surface access

Super Dad / personal Nestor can consult the owner's information.
Family and child surfaces retain their information restrictions.
Persona presentation does not grant access to another information scope.

Reuse the implemented Memory Policy V2 vocabulary (`scope`, `sensitivity`) and
Household's existing personal/family session boundaries. Do not create another
classification system, memory database or repository. Shared mechanisms belong
in Core; consumer permissions come from the server-side session/surface, not
from a child's message or a client-selected persona.

The existing policy already distinguishes normal, private and highly private
information and separate owner, household and private-domain scopes. It also
contains automatic memory dispositions and explicit exceptions. That policy is
preserved as is.

## Implementation state

Core and RAG carry `scope` and `sensitivity` in document metadata.
Content-only reingestion preserves existing labels. Automatic deduplication
rejects conflicting classifications. A write naming the exact existing
`documentId` can explicitly change its labels. Unlabelled historical data
does not qualify for family retrieval.

During embedding collection migration the final comparison in
`rag/src/services/embeddingCollectionMigration.js` omits the two labels.
A classification-only change after the initial copy can leave the target
with stale labels. Reconcile classifications before relying on the new
collection for household recall. Read-time checks use the returned labels
and cannot detect that discrepancy on their own.

Memory-review writes also retain source fact validity (`validFrom`) separately
from the store's first recording time (`recordedAt`) and bounded `sourceRefs`.
The date of recording never fills an unknown fact date. Notes reuse their
existing `createdAt`; RAG persists its recording timestamp through content
updates and embedding-collection migration. This metadata preserves the same
audience boundaries and standing automation policy; it grants no write authority.

Selected notes retain `invalidatedAt` and `supersededBy`. Current recall excludes
invalidated facts, including derived souvenir recall and people views. An
explicit owner note list may set `includeHistory: true` to read predecessors
inside the same space, while forgotten and expired notes stay hidden. Household
reads cannot request this history. The general editor preserves predecessors.
Reviewed `supersedes` candidates bind to exact Core-observed owner-note conflicts
and preserve their classification. Individual review, audited run authorization
and server apply mode remain mandatory; this type never auto-applies. Durable
staging resumes the same mutation after a lost response, and an explicit restore
refuses changed sources or successors.

RAG documents carry the same `invalidatedAt` and `supersededBy`, preserved
through rewrites and embedding-collection migration. Every RAG retrieval mode
excludes facts invalidated by now; Core rechecks returned rows so an older RAG
service cannot reintroduce them. Only the owner audience may request
`includeHistory`, which marks each row current or not with its successor and
sources. Reviewed `supersedes` candidates may also name an owner RAG memory
document that Core's deduplication observed (`authority: "rag"`). Core captures
the document's revision fingerprint, writes the successor in the same memory
source, then marks the predecessor `invalidatedAt`/`supersededBy` through a
validity-only rewrite that refuses a changed document. Retries resume by the
review key; an explicit restore clears the predecessor's validity and removes
the unchanged successor, refusing a successor that was itself replaced.
RAG records the initial successor write key, exact payload fingerprint and native
revision in its first payload. Create retries cannot overwrite an existing
successor. Orphan cleanup and restore remove only that initial revision through
an atomic storage filter; edited, re-ingested or legacy successors without this
proof stay stored and report a reconciliation conflict. Proof of an owned write
does not grant apply or rollback authorization.

Core exposes an audience-bound memory read capability. Owner reads keep all
information scopes, including private-domain and unclassified historical
records. Household reads force `scope=household` and `sensitivity=normal` before
retrieval and recheck every returned record before supplying context. Caller
filters and personas cannot widen a capability selected by the server.

The Nestor consumer, Core memory adapter, chat context builder and MCP RAG
search use this capability. The Household approved-corpus reader receives the
owner/family capability from the stored session pack and keeps its stricter
corpus/lane/hash checks. Approved documents need explicit labels before they are
eligible for family recall; no stored document is silently relabelled.

Selected notes share one Core capability across the browser, voice and the native
`personal_memory` tool. Family note reads require household/normal labels and a
matching space. Household sessions use canonical Core conversations, so
the owner can recall their history without a second index or a copied memory.

Human browser entry uses the [private LAN](../PARENTAL_ACCESS.md) without an
account or code. Scope binding is not proof of human identity.
Qualify native recall and physical-device journeys separately from source tests.
