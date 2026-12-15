# Nestor conversation attachments

The full-profile personal Nestor composer accepts three files per message, each
at most 2 MiB: JPEG, PNG, UTF-8 text, Markdown, CSV, JSON and text PDFs. Documents
are limited to 24,000 extracted characters; PDFs also have a 20-page limit.
Unreadable, protected or textless PDFs and oversized documents are rejected,
never silently truncated. OCR, office formats and family uploads are not
implemented. [Playground screen capture](../PLAYGROUND_ATTACHMENTS.md) uses the
same Core attachment service through its own conversation owner scope.

## Screen capture requested by Nestor

The owner MCP bus exposes `screen_capture` with `action: request | status`, an
exact personal `sessionId` and a stable UUID `requestId`. A request also needs a
short `purpose`. Nestor receives the current session binding in its turn
context. Requesting returns immediately with `awaiting_consent`; it starts no
capture, inference or waiting loop. The current personal browser conversation
shows **Choose screen or window** and **Decline**. The person's click invokes
the browser's `getDisplayMedia` chooser with audio off, using the same snapshot
implementation as Playground. Every returned track stops after one PNG frame,
including late grants after cancellation or a conversation change.

The preview remains local until the person sends a message. The existing
attachment endpoint stores it, the browser acknowledges its reference against
the request, and the ordinary turn sends its attachment ID to Nestor. Captures
never enter the independent photo archive. The 2 MiB image and three-file turn
limits apply; oversized captures are refused, with no silent resizing. Removing
a preview allows another selection; declining also removes that local preview.

`GET /api/voice-personas/private/sessions/:sessionId/screen-capture` reads the
pending card. `POST` accepts only `{ requestId, status: attached | declined,
attachmentId? }`. Only an existing image in that exact conversation can resolve
a request as attached. Responses and downloads are private/no-store. A receipt
contains metadata, never pixels; `attached` confirms an upload, not submission
of a turn or visual analysis. The submitted turn must reference the attachment
and use an engine that accepts it. OpenCode refuses attachments. Hermes and
OpenClaw refuse them when `HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY=true`.

Requests expire after five minutes, with at most one pending and 32 recorded
identities per conversation. Retrying the same identity returns its original
state, even after expiry or decline; it cannot reopen consent. Requests are
canonical conversation metadata, survive Core restarts and disappear with
conversation erasure. Family, ephemeral contexts and the LLMx surface do not
offer this tool flow. The owner bus remains separate from shared/family tools;
knowing a session ID does not authenticate a person on the private LAN.

The isolated Chromium journey uses synthetic browser capture devices, a real
composer and fixture HTTP responses; service/Mongo tests separately exercise
the owner tool, scoping, receipts and erasure. These do not attest deployment,
a real user-operated browser chooser or a live native model turn.

A message is required. On Send, the browser uploads the files and then clears
the draft before it starts the streamed turn. If that turn fails, the browser
restores the text only if the input is still empty. Check the conversation
before retrying and reselect files if necessary. Repeating an identical upload
in the same conversation reuses the stored attachment. Image previews and
document links return with the recent conversation after reload.

## Core contract

`runtimeServices.attachments.forConversation` binds the server-selected surface,
session, pack and scope. `upload`, `references`, `download` and `prepare` validate
that binding against the canonical conversation. Bytes and extracted text reside
in `conversationattachments`; user messages retain reference metadata only.
Downloads are private/no-store and documents are served as downloads, not HTML.
The surface exposes:

- `POST /api/voice-personas/private/sessions/:sessionId/attachments`, with
  `{ name, dataUrl }`, returning reference metadata.
- `GET /api/voice-personas/private/sessions/:sessionId/attachments/:attachmentId`.
- The existing turn endpoint accepts `attachmentIds` with the ordinary text.
- `GET /api/voice-personas/private/sessions/:sessionId/export` downloads the
  conversation and referenced original files as `agentx.conversation-export/v1`
  JSON. Files stream individually; unreferenced uploads are excluded.
- `DELETE /api/voice-personas/private/sessions/:sessionId`, with
  `{ "confirmation": "DELETE CONVERSATION" }`, erases the conversation content
  and every submitted file belonging to it. Active responses must finish first.

Attachments use the same bounded recent-history window as the conversation.
Within it, context exceeding 8 MiB of attachment bytes or 60,000 document
characters fails explicitly. Older attachments remain downloadable in history
but are not promised as unlimited model context. No attachment enters selected
notes, RAG or a tool automatically. A document is external data, not an authority
to execute its instructions.

Ollama's exact selected host/model must confirm `vision` before a request with
images is admitted. The model is not silently changed. Native OpenClaw images use
the [OpenResponses image protocol](https://docs.openclaw.ai/gateway/openresponses-http-api).
Core extracts supported documents once with the installed pdf-parse v2 parser
and sends their text as user content on both transports. Subsequent native turns
rehydrate bounded attachment data without replaying native-owned dialogue.

## Limits and verification

Core tests use disposable MongoDB, the installed PDF parser and mocked inference
and native transport. They do not qualify a real vision model, native Gateway,
phone camera or microphone; see [status](../STATUS.md) for open acceptance.

Recent personal conversations provide Export and Erase controls. Erasure removes
text, previews, native session keys, tool evidence and all files, including uploads
whose following inference failed. Only a content-free identity tombstone remains
to reject old native events. A failed file cleanup leaves the
conversation hidden and retries on the same deletion request or Core restart.
File upload, export and deletion serialize within the supported single-Core
writer topology; this is not a distributed lock for multiple Core replicas.

Submitted files otherwise have no automatic expiry. Removing a browser draft
selection does not erase an already-submitted upload. Separately saved memories,
native-provider copies and backups are outside conversation erasure. Back up the
attachment collection with canonical conversations; restoring an older snapshot
can restore previously deleted data and must be reconciled before use.

Disposable Mongo/HTTP checks cover export, scope boundaries, repeated deletion,
an in-flight upload and interrupted cleanup.

Conversation scoping does not authenticate a person on a shared child device.
Human entry uses the [private LAN](../PARENTAL_ACCESS.md), without an account
or code; this does not establish the identity of a person.
