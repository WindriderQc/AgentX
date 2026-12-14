---
doc_type: permanent
authority: canonical
status: active
owner: rag
---

# AgentX RAG — API Contract

> Default Compose URL: `http://127.0.0.1:3182`. A direct `npm start` uses port 3082 unless `PORT` is set.
> The same routes also answer under `/rag` (`/rag/api/rag/...`, `/rag/health`): that is the form to use
> through the single LAN address, where the root paths belong to Core. The pages live at `/rag/`.

**Envelope:** `{ "ok": true, "data": { ... }, "meta": { "durationMs": 42, "observedAt": "2026-08-28T12:00:00.000Z" } }`
**Errors:** `{ "ok": false, "error": "CODE", "detail": "..." }`

All `/api/rag` success and error envelopes include a fresh `meta.observedAt`
receipt. Health and status expose dependency state but omit internal service
URLs and provider endpoints.

## Health & Status

### GET /health

Readiness check (not behind `/api/rag`). Returns 503 when MongoDB or the
configured vector store is unavailable. The embedding model remains an
optional capability and is reported by `/api/rag/status`.

```bash
curl http://127.0.0.1:3182/health
# => { "ok": true, "status": "ok", "service": "agentx-rag", "db": "connected", "vectorStore": { "healthy": true, "type": "qdrant" } }
```

### GET /api/rag/status

Read dependency evidence and cache statistics without running an embedding
probe. `serviceReady` covers MongoDB and the vector store. `queryReady` and
`healthy` additionally require healthy embedding evidence. Check the observation
time and the embedding evidence's `stale` flag separately. Corpus `freshness`
tracks the last recorded successful ingest that changed at least one document.
A repeat, an incomplete batch and a failed attempt do not advance the date.
Older successful receipts without document counters retain their original
meaning. Freshness can be stale or unknown while queries still work.

```bash
curl http://127.0.0.1:3182/api/rag/status
```

```json
{
  "ok": true,
  "data": {
    "documentCount": 12, "chunkCount": 340, "vectorDimension": 768,
    "vectorStore": { "healthy": true, "type": "qdrant" },
    "cache": { "hits": 50, "misses": 12, "size": 62 },
    "dependencies": {
      "mongodb": { "healthy": true },
      "embedding": { "healthy": true, "provider": "core-proxy", "model": "nomic-embed-text:v1.5" },
      "qdrant": { "healthy": true }
    },
    "healthy": true
  }
}
```

### POST /api/rag/status/refresh

Refresh the connection evidence and return the same status fields. This can
invoke the embedding provider. Use the [heavy-work procedure](../docs/HEAVY_WORK_QUEUE.md)
for live model checks. Use GET for routine observation.

## Ingestion

### POST /api/rag/ingest

Ingest a text document (chunk + embed + store). `POST /api/rag/documents` is an alias.

| Field | Type | Required | Default | Notes |
|-------|------|----------|---------|-------|
| text | string | yes | -- | Max 2,000,000 chars |
| source | string | no | `"api"` | For filtering |
| tags | string[] | no | `[]` | For filtering |
| chunkSize | int | no | 500 | 50-10,000 |
| chunkOverlap | int | no | 50 | 0 to chunkSize/2 |
| documentId | string | no | MD5 auto | Stable ID; re-ingest replaces |
| scope | string | no | -- | Supply together with sensitivity; see classification below |
| sensitivity | string | no | -- | Supply together with scope; see classification below |
| validFrom | ISO instant or null | no | unknown | When the fact became true; never filled from the recording time |
| sourceRefs | `{system,id}`[] | no | `[]` | At most 20 bounded source references |
| invalidatedAt | ISO instant or null | no | unknown | When the fact stopped holding; set only by an explicit correction or replacement |
| supersededBy | string or null | no | -- | Successor record id; requires `invalidatedAt` and cannot name the document itself |

Classification uses `scope`: `project`, `ecosystem`, `workflow`, `owner`,
`household`, `private_domain`; and `sensitivity`: `normal`, `private`,
`highly_private`. Both fields must be supplied together with valid values.
`invalidatedAt` and `supersededBy` survive a later rewrite that omits them; an
explicit `null` clears them. Repeating the same text with a changed value
rewrites the document and keeps its first recording time. `invalidatedAt` may
not precede `validFrom`.

An explicit `documentId` matching the stored document lets the caller update
both labels, even with unchanged text. Omitting the pair on a later rewrite
preserves that document's classification. Automatic deduplication refuses a
classification change with 409 `MEMORY_CLASSIFICATION_CONFLICT`. Changing fact
dates or provenance during automatic deduplication can return 409
`MEMORY_FACT_METADATA_CONFLICT`. These labels describe content. They grant no access.

Concurrent publications of one document may return 409
`RAG_DOCUMENT_CHANGED`. Read the current revision before retrying. Qdrant
stores the original text on the first point of each revision. Readers skip
staged points until the complete batch is published.

An explicit `chunkOverlap: 0` disables overlap. If you reduce `chunkSize`
below 100, also supply an overlap no greater than half that size.

Ingestion is idempotent at the source/content boundary:

- A supplied `documentId` is an opaque, caller-owned source identity. Repeating
  that ID with unchanged content, classification, format and fact metadata
  normally returns `status: "unchanged"` without another embedding pass.
  Replacement receipts also bind source, tags, chunking settings and hash.
  Changed content replaces that ID. Distinct supplied IDs stay separate.
- Without `documentId`, the backward-compatible automatic ID is derived from
  the supplied source spelling plus exact extracted text. Source-label identity
  additionally trims surrounding whitespace and applies Unicode NFC so an
  equivalent retry can reuse the existing automatic row. Different text creates
  a separate automatic revision, and different source labels remain distinct.
  New identity metadata uses a SHA-256 content digest; the historical automatic
  document ID format remains unchanged for backward compatibility.
- Approved filesystem ingestion may use its existing source-file hash as the
  unchanged-content proof for the same path ID. Existing rows are not merged or
  deleted by ingestion.

```bash
curl -X POST http://127.0.0.1:3182/api/rag/ingest \
  -H 'Content-Type: application/json' \
  -d '{ "text": "Content...", "source": "my-source", "tags": ["docs"] }'
# => { "ok": true, "data": { "documentId": "abc123", "chunkCount": 7, "status": "created" } }
```

A new document returns `created`, a replaced document `updated`, and an exact
repeat `unchanged`. The batch route below instead reports successful mutations
as `ok` and unchanged documents as `unchanged`.

An exact repeat returns the existing document and its passage count:

```json
{ "ok": true, "data": { "documentId": "abc123", "chunkCount": 7, "status": "unchanged", "unchanged": true, "deduplicated": false } }
```

**Errors:** 400 (validation), 409 `MEMORY_CLASSIFICATION_CONFLICT` or `MEMORY_FACT_METADATA_CONFLICT`, 503 `VECTOR_STORE_UNAVAILABLE`, 503 `EMBEDDING_SERVICE_UNAVAILABLE`

### POST /api/rag/ingest/batch

Bulk ingest up to 50 documents sequentially (configurable via `BATCH_MAX_DOCS`).

Each document uses the same fields, defaults, and validation as a single
import. Invalid input rejects the entire batch before any document is written;
the error identifies its index. Runtime failures after validation are reported
per document, so earlier successful imports may remain.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| documents | array | yes | Max 50 items |
| documents[].text | string | yes | Same validation as /ingest |
| documents[].source | string | no | |
| documents[].tags | string[] | no | |
| documents[].documentId | string | no | |

```bash
curl -X POST http://127.0.0.1:3182/api/rag/ingest/batch \
  -H 'Content-Type: application/json' \
  -d '{ "documents": [{ "text": "First...", "source": "batch" }, { "text": "Second...", "source": "batch" }] }'
```

```json
{ "ok": true, "data": { "total": 2, "succeeded": 2, "failed": 0, "results": [
  { "index": 0, "documentId": "abc123", "status": "ok", "chunkCount": 3 },
  { "index": 1, "documentId": "def456", "status": "ok", "chunkCount": 5 }
] } }
```

### POST /api/rag/ingest-scan

Async approved-corpus scan + ingestion. Returns 202 with jobId. Max 1
concurrent scan. The product policy defaults to the container-local
`/data/imports` directory, `.md` and `.txt`, and 1 MiB per file. No host path is
mounted by default. Environment/request values may narrow but cannot widen the
policy. Roots and files are realpath-checked before reads.

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| limit | int | 5000 | Capped at 5000 |
| roots | string[] | configured | Restrict to specific dirs |

```bash
curl -X POST http://127.0.0.1:3182/api/rag/ingest-scan \
  -H 'Content-Type: application/json' -d '{ "limit": 100 }'
# => 202 { "ok": true, "data": { "jobId": "uuid", "status": "running" } }
```

**Errors:** 409 `SCAN_ALREADY_RUNNING`, 400 `INVALID_ROOTS`, 503 `MONGODB_UNAVAILABLE`

### GET /api/rag/ingest-scan/:jobId

Poll scan progress. Status: `running` | `completed` | `failed` | `cancelled`.

```bash
curl http://127.0.0.1:3182/api/rag/ingest-scan/uuid
```

```json
{ "ok": true, "data": {
  "jobId": "uuid", "status": "running",
  "progress": { "scanned": 50, "ingested": 30, "skipped": 20 },
  "startedAt": "2026-04-03T12:00:00.000Z", "completedAt": null
} }
```

### DELETE /api/rag/ingest-scan/:jobId

Request cooperative cancellation of a running scan. **Errors:** 404, 400 `JOB_NOT_RUNNING`

The response is immediate, but the job keeps `completedAt: null` until the
worker exits, and `POST /api/rag/ingest-scan` returns 409 during that interval.
The document already in flight may finish and persist its result; no further
document starts. The final summary and progress keep that document's outcome. A
later failure is recorded without replacing `cancelled`, and a late worker
callback never rewrites a finished job or releases another scan's slot.
Cancellation does not roll back accepted writes.

```bash
curl -X DELETE http://127.0.0.1:3182/api/rag/ingest-scan/uuid
# => { "ok": true, "data": { "jobId": "uuid", "status": "cancelled" } }
```

### GET /api/rag/ingestion/policy

Returns the public read-only import contract: container-local root, approved
roots, extension/size limits, and deterministic exclusions. It contains no
secrets or document contents.

```bash
curl http://127.0.0.1:3182/api/rag/ingestion/policy
```

## Search

### POST /api/rag/search

Semantic vector search across chunks.

| Field | Type | Required | Default | Notes |
|-------|------|----------|---------|-------|
| query | string | yes | -- | Max 10,000 chars |
| topK | int | no | 5 | 1-20 |
| minScore | number | no | 0.0 | 0-1 |
| filters | object | no | -- | `{ source, tags }` |
| expand | bool | no | false | LLM query expansion; adds inference work; not combined with `hybrid` |
| hybrid | bool | no | false | Semantic + keyword retrieval; takes precedence over `expand` |
| rerank | bool | no | false | LLM judge re-ranking; adds inference work |
| compress | bool | no | false | Extract query-relevant sentences after retrieval; fail-soft |
| followLinks | bool or number | no | false | Follow retrieved Markdown links; true adds up to 2 notes, numeric values are truncated/clamped to 0-3 |
| includeHistory | bool | no | false | Also return facts invalidated by now, each with `metadata.current`; Core grants it only to the owner audience |

Optional search stages have variable costs depending on the corpus, model and
available inference host; these options do not promise fixed added latency.

```bash
curl -X POST http://127.0.0.1:3182/api/rag/search \
  -H 'Content-Type: application/json' \
  -d '{ "query": "How does the alert system work?", "topK": 5, "minScore": 0.3 }'
```

```json
{ "ok": true, "data": {
  "results": [{ "text": "The alert system monitors...", "score": 0.87,
    "metadata": { "source": "docs", "documentId": "abc123", "chunkIndex": 2 } }],
  "count": 1,
  "applied": { "hybrid": false, "expand": false }
} }
```

Every retrieval mode (vector, keyword, hybrid, expansion and followed links)
excludes facts whose `invalidatedAt` has passed. A missing date stays current;
a future `invalidatedAt` takes effect at its instant. Results carry
`validFrom`, `recordedAt`, `sourceRefs`, `invalidatedAt` and `supersededBy`.

`applied` reports the retrieval modes that ran. Hybrid search and query
expansion do not compose: when both are requested, hybrid runs and
`applied.expand` is `false`. When the keyword half of a hybrid search fails,
the vector results are returned and `applied.keywordSearchFailed` is `true`.

**Errors:** 400 (validation), 503 `VECTOR_STORE_UNAVAILABLE`, 503 `EMBEDDING_SERVICE_UNAVAILABLE`

When `compress` is enabled, result objects may also include `compressedText`,
`originalText`, `wasCompressed`, and `compressionRatio`. Compression falls back
to the original text when inference is unavailable.

## Documents

### GET /api/rag/documents

List indexed documents with filtering and pagination. Each row is one document,
not one source group; multiple document rows may carry the same `source`
provenance label.

| Param | Type | Default | Notes |
|-------|------|---------|-------|
| source | string | -- | Exact provenance-label filter |
| tags | string | -- | Comma-separated |
| limit | int | 50 | Max 200 |
| offset | int | 0 | Used when no cursor is supplied |
| cursor | string | -- | Opaque `nextCursor` from the previous page, with the same collection and filters |

Qdrant listings return `nextCursor` when more documents follow in source and
document ID order. An invalid cursor returns 400. Listings can reuse one
metadata projection per collection for up to a minute. Writes invalidate the
projection across processes. Cleanup always reads the index directly.

```bash
curl "http://127.0.0.1:3182/api/rag/documents?source=docs&limit=20"
# => { "ok": true, "data": { "documents": [...], "total": 1, "limit": 20, "offset": 0 } }
```

### GET /api/rag/documents/:id

Document metadata. **Errors:** 404

```bash
curl http://127.0.0.1:3182/api/rag/documents/abc123
# => { "ok": true, "data": { "documentId": "abc123", "source": "docs", "chunkCount": 7, "metadata": { "tags": ["api"], "hash": "md5" } } }
```

### GET /api/rag/documents/:id/chunks

All chunks for a document. **Errors:** 404

```bash
curl http://127.0.0.1:3182/api/rag/documents/abc123/chunks
# => { "ok": true, "data": { "documentId": "abc123", "chunks": [{ "chunkIndex": 0, "text": "...", "metadata": {} }] } }
```

### POST /api/rag/documents/:id/validity

Submit `invalidatedAt`, `supersededBy` and the reviewed document's
`revisionFingerprint` as `expectedFingerprint` (64 lowercase hex digits).
Include both validity fields even when clearing them with null. The store
checks the revision before rewriting from the stored original text. Reopen
the review on conflict. The response includes the new fingerprint.

### POST and DELETE /api/rag/documents/:id/replacement

Core uses these operations to create or resume a reviewed replacement and
conditionally remove that same write. They use the
[replacement proof](src/services/replacementDocument.js) retained by RAG.
A normal ingest or delete does not implement this recovery protocol.

### DELETE /api/rag/documents/:id

Delete a document and all its chunks. The JSON body must contain the exact
case-sensitive phrase `DELETE <full document ID>` in `confirmation`. This
destructive-action confirmation is an additional safety gate; it does not
replace or grant operator authorization at the deployment boundary.

**Errors:** 400 `CONFIRMATION_REQUIRED`, 404 when no chunk carries that ID

```bash
curl -X DELETE http://127.0.0.1:3182/api/rag/documents/abc123 \
  -H 'Content-Type: application/json' \
  -d '{ "confirmation": "DELETE abc123" }'
# => { "ok": true, "data": { "documentId": "abc123", "filesReset": 1 } }
```

Deleting a document also clears the index state of the scanned file records
(`nas_files`) that produced it; `filesReset` counts them (`null` when MongoDB
was unavailable). A file still under an ingest root is therefore ingested
again by the next scan.

To keep the file out of the index, add `"exclude": true` to the body. The
matching records are marked `indexed_status: "excluded"` (with `excluded_at`)
instead of reset, and scans skip them even when the file changes on disk. The
response carries `filesExcluded` instead of `filesReset`; it is `0` for a
document that did not come from a scanned file (upload, API ingest) and `null`
when MongoDB was unavailable.

```bash
curl -X DELETE http://127.0.0.1:3182/api/rag/documents/abc123 \
  -H 'Content-Type: application/json' \
  -d '{ "confirmation": "DELETE abc123", "exclude": true }'
# => { "ok": true, "data": { "documentId": "abc123", "filesExcluded": 1 } }
```

To exclude whole folders, use the ingestion policy instead.

When confirmation is missing or does not match the decoded route ID exactly,
the store is not called. The error includes
`confirmation: { "field": "confirmation", "expected": "DELETE abc123" }`.

### GET /api/rag/ingestion/excluded

List scanned files excluded by a delete with `exclude`, newest first (at most
200). **Errors:** 503 `MONGODB_UNAVAILABLE`

```bash
curl http://127.0.0.1:3182/api/rag/ingestion/excluded
# => { "ok": true, "data": { "files": [{ "path": "/data/notes/a.md", "excludedAt": "2026-10-02T08:00:00.000Z" }], "count": 1 } }
```

### POST /api/rag/ingestion/excluded/restore

Lift one exclusion. The record's index state is cleared, so the next scan
ingests the file again if it is still under an ingest root. The Documents page
offers the same action under **Excluded files**.
**Errors:** 400 missing `path`, 404 no excluded file at that path, 503 `MONGODB_UNAVAILABLE`

```bash
curl -X POST http://127.0.0.1:3182/api/rag/ingestion/excluded/restore \
  -H 'Content-Type: application/json' \
  -d '{ "path": "/data/notes/a.md" }'
# => { "ok": true, "data": { "path": "/data/notes/a.md", "restored": 1 } }
```

## Manifests & Cleanup

### POST /api/rag/manifests

Store a folder scan snapshot. Used by ingest-scan.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| source | string | yes | Source identifier |
| root | string | yes | Root directory path |
| scanId | string | no | Scan identifier |
| files | array | yes | `[{ path, size }]` |

```bash
curl -X POST http://127.0.0.1:3182/api/rag/manifests \
  -H 'Content-Type: application/json' \
  -d '{ "source": "local-import", "root": "/data/imports", "files": [{ "path": "/data/imports/f.txt", "size": 1024 }] }'
# => { "ok": true, "data": { "manifestId": "...", "source": "local-import", "stats": { "fileCount": 1, "totalBytes": 1024 } } }
```

### GET /api/rag/manifests/latest

Most recent manifest. Optional `?source=X` filter. Returns `data: null` if none exists.

```bash
curl "http://127.0.0.1:3182/api/rag/manifests/latest?source=local-import"
```

### GET /api/rag/deletion-preview

Compare indexed documents with the union of all manifest roots for a source.
Omit `source` for one summary per source. The single-source response includes
`roots` and a `previewToken` bound to the manifests and indexed revisions.

```bash
curl "http://127.0.0.1:3182/api/rag/deletion-preview?source=local-import"
# => { "ok": true, "data": { "source": "local-import", "manifestFiles": 50, "indexedDocs": 55, "stale": [...], "fresh": 50 } }
```

### POST /api/rag/cleanup

Dry-run by default. Review the stale set across all roots and pass its token
to confirm. If the source inventory or manifests change, review a new preview.
Avoid publishing a new manifest during a confirmed cleanup. Each deletion
checks the document source and revision, but the batch has no cross-store
transaction. Inspect individual errors before retrying.

| Field | Type | Required | Default | Notes |
|-------|------|----------|---------|-------|
| source | string | yes | -- | Source to clean |
| dryRun | bool | no | true | Set false to delete |
| manifestId | string | no | latest | Must belong to this source. All its roots remain in scope. |
| previewToken | string | when dryRun is false | -- | From the single-source preview or dry run. A missing or changed token returns 409. |
| maxDeletes | int | no | 100 | Safety cap (max 500) |
| confirmation | string | when dryRun is false | -- | Exact phrase: `DELETE STALE DOCUMENTS FROM <trimmed source>` |

Inspect `deletion-preview` and a dry-run before deleting. A dry-run needs no
confirmation and leaves documents intact:

```bash
curl -X POST http://127.0.0.1:3182/api/rag/cleanup \
  -H 'Content-Type: application/json' \
  -d '{ "source": "local-import", "dryRun": true, "maxDeletes": 100 }'
```

After reviewing that result, an explicitly confirmed deletion uses:

```bash
curl -X POST http://127.0.0.1:3182/api/rag/cleanup \
  -H 'Content-Type: application/json' \
  -d '{ "source": "local-import", "dryRun": false, "maxDeletes": 100, "previewToken": "<reviewed token>", "confirmation": "DELETE STALE DOCUMENTS FROM local-import" }'
# => { "ok": true, "data": { "dryRun": false, "deleted": ["doc1"], "errors": [], "filesReset": 1, "stats": { "attempted": 1, "succeeded": 1, "failed": 0, "elapsedMs": 150 } } }
```

## Embedding Migration

### GET /api/rag/embedding-migration/status

Check dimension mismatch between current model and stored vectors.

```bash
curl http://127.0.0.1:3182/api/rag/embedding-migration/status
# => { "ok": true, "data": { "currentModel": "nomic-embed-text:v1.5", "currentDimension": 768, "storedDimension": 768, "dimensionMatch": true, "migrationNeeded": false, "documentCount": 12, "chunkCount": 340 } }
```

### POST /api/rag/embedding-migration/reindex

Retired: it re-embedded the serving collection in place. Returns 410
`IN_PLACE_REINDEX_RETIRED`. Change the model from Core's Nerve Center →
Embeddings instead.

### GET /api/rag/embedding-profile

The profile RAG serves (model, dimension, collection, revision, previous
collection, write freeze) and the latest build.

```bash
curl http://127.0.0.1:3182/api/rag/embedding-profile
# => { "ok": true, "data": { "profile": { "revision": 0, "active": { "model": "nomic-embed-text:v1.5", "dimension": 768, "collection": "agentx_embeddings" }, "previous": null, "freeze": null }, "build": null } }
```

### POST /api/rag/embedding-profile/previous/retire

Deletes the collection the last switch replaced. The body names it and the
profile revision the caller read: `{ "collection": "...", "expectedRevision": 1 }`.
Any other collection, a stale revision or a build in progress is refused with 409.
Core's Nerve Center calls it after a typed confirmation.

### POST /api/rag/embedding-builds

Start the build of a dispatched Core `embedding-reindex` request, with its id as
`buildId`. RAG reads the request from Core and refuses any other caller; the
same `buildId` replays the same build. Returns 202 with the build.

**Errors:** 400 `EMBEDDING_BUILD_INVALID`, 409 `EMBEDDING_BUILD_NOT_QUEUED`,
409 `EMBEDDING_BUILD_ACTIVE`, 409 `EMBEDDING_BUILD_CONFLICT`, 409 `EMBEDDING_MODEL_UNCHANGED`

### GET /api/rag/embedding-builds/:id

Status `copying`, `finalizing`, `activated`, `failed` or `cancelled`, with
progress (`total`, `documents`, `migrated`, `failed`, `missingOriginalText`)
and the reason of a failure.

### POST /api/rag/embedding-builds/:id/cancel

Stops a build while it copies; the previous collection keeps serving. Refused
with 409 `EMBEDDING_BUILD_FINALIZING` during the switch.

## Metrics & Telemetry

### GET /api/rag/metrics

Totals, per-source breakdown and last ingest timestamp. The breakdown reads
up to 10,000 documents. Above that limit it can omit sources and need not
sum to the reported totals.

```bash
curl http://127.0.0.1:3182/api/rag/metrics
# => { "ok": true, "data": { "totals": { "documents": 12, "chunks": 340 }, "bySource": [...], "lastIngest": { "timestamp": "...", "source": "docs" } } }
```

### GET /api/rag/telemetry/search/summary

Aggregate search events for `?window=24h`, `7d` (default) or `30d`. The
response includes the window bounds and counts of searches and empty results.

### GET /api/rag/telemetry/ingest

Recent ingest telemetry supports `?limit=50&source=X&status=success|partial|failed`.
A single request or a validated batch records one best-effort receipt. Batch
receipts use source `ingest-batch` and omit document contents and individual
errors. The counters `documentsChanged`, `documentsUnchanged`,
`documentsFailed` and `documentsNotAttempted` account for every input.
`chunksCreated` counts chunks published by the request. A successful repeat
keeps its existing chunks and records zero created. If the telemetry store
is unavailable, use the response to determine the document outcome.

```bash
curl "http://127.0.0.1:3182/api/rag/telemetry/ingest?limit=10"
# => { "ok": true, "data": { "jobs": [{ "jobId": "...", "source": "api", "status": "success", "totalTimeMs": 230 }], "count": 1 } }
```

### GET /api/rag/telemetry/ingest/summary

Aggregate ingest stats cover recorded attempts, including successful repeats.
`last24h.partial` counts mixed outcomes. `lastAttemptAt` reports the newest
receipt of any kind. `lastIngestAt` follows the same rule as corpus freshness.

```bash
curl http://127.0.0.1:3182/api/rag/telemetry/ingest/summary
# => { "ok": true, "data": { "totalIngests": 150, "successRate": 97.33, "avgTotalTimeMs": 450, "last24h": { "total": 12, "success": 11, "failed": 1 }, "lastIngestAt": "..." } }
```

## Cache

### POST /api/rag/cache/clear

Clear in-memory embedding cache.

```bash
curl -X POST http://127.0.0.1:3182/api/rag/cache/clear
# => { "ok": true, "data": { "cleared": true } }
```

## Qdrant Snapshots

Each request uses the active embedding profile's collection. The environment
seeds the initial profile only. After a switch, snapshots from the previous
collection stay on that collection. Keep verified local copies before retiring
it. Creation and listing return an opaque `meta.snapshotProfile` derived from
the collection and profile revision. Core echoes it as
`X-AgentX-Snapshot-Profile` for download, inventory and automatic deletion.
RAG rejects a mismatched value with HTTP 409 before contacting Qdrant.
If the profile changes, reconcile the original operation first. Retention
requires a verified local copy and a matching inventory on the same profile.

Snapshot names may
contain letters, numbers, dots, underscores, and hyphens only.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/rag/snapshots` | POST | Create a snapshot of the serving collection |
| `/api/rag/snapshots` | GET | List collection snapshots |
| `/api/rag/snapshots/:name/download` | GET | Download snapshot bytes to Core |
| `/api/rag/snapshots/:name` | DELETE | Delete a named snapshot |
| `/api/rag/snapshots/:name/restore` | POST | Controlled offline rehearsal only |

Every snapshot route is an internal Core↔RAG contract.
Responses expose logical snapshot metadata only, never Qdrant URLs, storage
roots, or filesystem paths. Restore returns `OFFLINE_RESTORE_REQUIRED` by
default and remains disabled until a controlled offline rehearsal is explicitly
enabled. Snapshot operations return 502 when Qdrant cannot complete the request. Delete
returns 404 when Qdrant reports that the named snapshot does not exist.

## Error Codes

| Code | HTTP | Meaning |
|------|------|---------|
| `VECTOR_STORE_UNAVAILABLE` | 503 | Qdrant unreachable |
| `EMBEDDING_SERVICE_UNAVAILABLE` | 503 | Embedding provider (Ollama) down |
| `SCAN_ALREADY_RUNNING` | 409 | Ingest-scan already in progress |
| `EMBEDDING_BUILD_ACTIVE` | 409 | An embedding build is already active |
| `IN_PLACE_REINDEX_RETIRED` | 410 | Use a dispatched embedding build |
| `CONFIRMATION_REQUIRED` | 400 | Endpoint-specific destructive confirmation is missing or invalid |
| `MONGODB_UNAVAILABLE` | 503 | MongoDB not connected |
| `INVALID_ROOTS` | 400 | Scan roots outside configured paths |
| `JOB_NOT_RUNNING` | 400 | Cannot cancel non-running job |
| Validation messages | 400 | Missing/invalid fields |


## Owner recall corpus (`/api/rag/owner-mail`)

Private to Core: every call needs the `x-agentx-owner-mail-token` header equal to
`OWNER_MAIL_RAG_TOKEN` (503 when unset, 403 otherwise). It uses its own collection
(`QDRANT_OWNER_MAIL_COLLECTION`, default `agentx_owner_mail`, refused when equal to
`QDRANT_COLLECTION`); shared search, listing, cleanup and snapshots never read it.

- `POST /documents` `{ documents: [{ documentId: "mail:<id>", text, forceReindex? }] }` (1-50)
- `POST /search` `{ query, topK?, minScore? }` returns `{ results: [{ documentId, chunkIndex, text, score }] }`
- `DELETE /documents/:documentId`
- `GET /stats`

Core keeps provenance (message, preserved source, date, people) and decides what
is indexed or forgotten; the corpus is rebuildable from the archive.
