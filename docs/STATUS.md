# AgentX capabilities and verification

Use this page to find the implementation and the checks for a capability.
A configured service, a successful test and a verified installation answer
different questions. Check the selected profile and the running revision
before diagnosing a missing feature.

## Available capabilities

| Scope | Start here | Authority and limits |
|---|---|---|
| Default installation | [Installation](INSTALLATION.md) · [Playground attachments](PLAYGROUND_ATTACHMENTS.md) | `shared/agentxRuntimeProfile.js` selects the product profile. Chat needs a reachable inference host and an available model. |
| Retrieval | [RAG API](../rag/API.md) · [Embedding migration](OPERATIONS.md#switching-the-embedding-model) | RAG owns document indexing and vector search. A healthy process alone says nothing about corpus completeness. |
| Evaluation | [Judge rubric](../benchmark/docs/judge-rubric.md) · [Profiler](PROFILER_CONTEXT.md) · [Public exports](PUBLIC_SCOREBOARD.md) | Benchmark owns runs and results. Distinguish simulated fixtures, completed evaluations and explicitly published evidence. |
| Full installation | [Architecture](ARCHITECTURE.md#surfaces) · [Operator UI](OPERATOR_UI.md) | Core mounts the household, DiskX, GraphysX and other operational surfaces. Inspect `core/src/app.js` for registration and `shared/productSpaces.js` for destinations. |
| Household | [Conversation paths](AGENTS_AND_VOICE.md#conversation-paths) · [Voice identity](VOICE_ID.md) · [LAN access](PARENTAL_ACCESS.md) | Personal Nestor (`/dad`) and Famille (`/panel`) have distinct runtime choices. A configured voice interface does not identify the speaker. |
| Personal services | [Finance](FINANCE.md) · [Photos](PHOTOS.md) · [Calendar](PERSONAL_CALENDAR.md) · [Home Assistant](HOME_ASSISTANT.md) | Check each integration's prerequisites, storage and authority. Enabling `full` does not supply accounts, media or credentials. |
| Optional Data service | [Data](../data/README.md) | Compose enables the service with `COMPOSE_PROFILES=data`. The Core toolbox also requires `AGENTX_PROFILE=full`. |
| Agents and work | [Shared capabilities](SHARED_AGENT_CAPABILITIES.md) · [Work authority](WORK_AUTHORITY.md) · [Heavy work](HEAVY_WORK_QUEUE.md) | Check the tools exposed to the selected runtime, the native owner of the action and the final receipt. Scheduling alone does not grant execution. |
| Reliability | [Operations](OPERATIONS.md) · [Recovery sets](RECOVERY_SETS.md) · [Failure diagnostics](FAILURE_DIAGNOSTICS.md) | A service response, a backup manifest and a successful restore have different scopes. Verify the affected data and native resources separately. |

## Find a guide by task

### Conversation and household

- Choose a backend and inspect continuity with [Hermes](HERMES_CONVERSATION.md),
  [conversation work](NESTOR_CONVERSATION_WORK.md), [native questions](NESTOR_NATIVE_QUESTIONS.md)
  and [context qualification](NESTOR_CONTEXT_QUALIFICATION.md).
- Check [personal history](PERSONAL_HISTORY_CONTEXT.md), [ephemeral conversations](EPHEMERAL_CONVERSATIONS.md),
  [attachment handling](api/NESTOR_ATTACHMENTS.md), [living sources](LIVING_SOURCES.md)
  and [local advisory decisions](LOCAL_DECISIONS.md).
- Follow the [web guide](NESTOR_WEB_GUIDE.md), [presentations](CONTENT_PRESENTATION.md),
  [contextual presentation](CONTEXTUAL_PRESENTATION.md), [answer blocks](ANSWER_BLOCKS.md)
  and [ArtX](ARTX.md) for what a browser or agent can show.
- Test [kitchen timers](FAMILY_KITCHEN_TIMER.md), [tidy sessions](FAMILY_TIDY_SESSION.md),
  [plant import](PLANT_IMPORT.md), [local transcription](LOCAL_TRANSCRIPTIONS.md)
  and [local images](LOCAL_IMAGES.md) independently.

### Records and recovery

- For photos follow [import](PHOTO_IMPORT.md), [processing](PHOTO_PROCESSING.md)
  and [portable registry](PHOTO_PORTABLE_REGISTRY.md). For financial corrections
  use [the repair procedure](FINANCE_REPAIR.md).
- For a household document, start with [document review](HOUSEHOLD_DOCUMENT_REVIEW.md).
  For a mail review, trace the [dossier](SECRETARY_DOSSIER_REVIEW.md),
  [human review](SECRETARY_HUMAN_SEMANTIC_REVIEW.md), [decision acceptance](SECRETARY_DECISION_ACCEPTANCE.md)
  and [preservation](SECRETARY_PRESERVATION_ACCEPTANCE.md).
- Verify [global decisions](SECRETARY_GLOBAL_DECISIONS.md), their [downstream scope](SECRETARY_GLOBAL_DOWNSTREAM.md),
  [manifest](SECRETARY_REVIEW_MANIFEST.md), [confirmation](SECRETARY_MANIFEST_CONFIRMATION.md)
  and [current validity](SECRETARY_CONFIRMATION_CURRENT.md). Compare [storage evidence](SECRETARY_STORAGE_EVIDENCE.md)
  with [Core restoration](SECRETARY_CORE_RESTORATION.md) and [packet restoration](SECRETARY_REVIEW_PACKET_RESTORATION.md).

### Operations and development

- Inspect [analytics](ANALYTICS.md), the [live ecosystem](ECOSYSTEM_LIVE.md),
  [operations jobs](OPERATIONS_JOBS.md), [recovery observations](SELF_HEALING_OBSERVABILITY.md)
  and [GPU driver transitions](GPU_DRIVER_TRANSITION.md).
- Trace [work lifecycle](WORK_LIFECYCLE.md), [relationships](WORK_RELATIONSHIPS.md)
  and [execution sources](EXECUTION_SOURCES.md). Check [coding team responsibilities](CODING_TEAM_ARCHITECTURE.md),
  [autonomy](CODING_AUTONOMY.md), [advisory perspectives](CODING_ADVISORY_LENSES.md),
  [report recovery](REPORT_CLOUD_RECOVERY.md), [DSH resumption](DSH_RESUMPTION.md)
  and [OpenCode migration checks](OPENCODE_MIGRATION.md) for the selected runtime.
- Review [network scope](LAN_ACCESS_SCOPE.md), [trusted extensions](TRUSTED_EXTENSIONS.md)
  and decisions on [repository boundaries](adr/0001-one-repository.md),
  [memory access](adr/0002-memory-access.md) and [ingested content](adr/0003-ingested-content.md).
- For island workloads see [the island guide](ISLAND.md) and
  [runner integration](../integrations/island/README.md).

## Open

Consult the [open issues](https://github.com/WindriderQc/AgentX/issues?q=is%3Aissue+is%3Aopen)
for outstanding work. Check linked pull requests and their merge commits before
assuming a change is available on a particular revision. The repository history
preserves earlier snapshots of this page. Keep host receipts in the instance
and proposals in the issue tracker.

## What a green result means

1. Record the revision, profile, command and selected jobs. [Tests](OPERATIONS.md#tests)
   describes the difference between local suites and CI selection.
2. For a deployment, check the actual service versions, loaded configuration
   and route availability. A merged change may still be absent from that host.
3. For a live capability, verify the intended user journey, observable effect
   and any required restoration. A mocked response cannot establish these.
4. For data changes, compare the source inventory, destination and restore
   result. Preserve any unresolved discrepancy with its owner and next check.
