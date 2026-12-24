# Nestor conversational capabilities

A user can describe an outcome in their own words. A short local command saves
a round trip. Core determines the available actions from the session, grants,
installed services and current selection. The model chooses among those actions.
Only the executor validates arguments, applies policy and returns evidence.
Neither the text of an answer nor an alert can authorize work.

## Inventory

These are the names visible to a fully configured personal profile. Each row
describes an access path. The contract test compares the inventory to the
composed `tools/list` replies, turn offers and browser handlers. A deployment
may install fewer tools. The buses are separate. A local voice turn receives
only its own grants, even when the native profile has more tools.

| Path | Domain and boundary | Names |
| --- | --- | --- |
| General | Retrieval, durable notes and owner-requested saves | rag_search memory_search memory_remember write_vault_note |
| General | Service or host observations and routing advice | check_health ecosystem_snapshot get_escalation_recommendation network_devices gpu_status storage_summary |
| General | Measurement evidence and planning with native admission | benchmark_coverage benchmark_results benchmark_request_measurement |
| General | Household media, catalogue sounds, sky and display | photo_search photo_count photo_details photo_names get_sound read_presentation iss_passes artx_read artx_present |
| General | Calendar and personal work, including explicit changes | personal_calendar personal_briefing create_todo add_personal_task list_personal_tasks update_personal_task complete_personal_task add_email_action |
| General | Household lists, ideas and review proposals | shopping_list add_idea get_plant draft_plant_card propose_family_chore propose_world_change world_proposal_status |
| Owner | Personal browser, single active turn and selected content | youtube_search youtube_play control_presentation |
| Owner | Current model, runtime observations, routing and planning | model_status task_route judge_calibration work_queue |
| Owner | Personal tasks, work and native delegation | personal_task_dossier pipeline_brief pipeline_executors pipeline_tasks pipeline_feedback pipeline_artifacts work_authority work_relationships consult_team |
| Owner | Private sources, personal history and suggestions | source_catalogue source_read team_brief personal_memory mail_journal mail_recall life_history context_suggestions |
| Owner | Explicit sharing, files, external research, device reads and authorized changes | screen_capture collaboration_context find_files janitor_report_view web_search home_assistant home_assistant_plug |
| Personal | Local turn, union across installed, eligible contexts | family_open_view family_kitchen_timer get_sound source_read youtube_search youtube_play control_presentation |
| Consultation | Additional reads for the verified local voice worker | personal_calendar list_personal_tasks |
| Family | Separate opt-in surface, never inherited by the personal profile | iss_passes source_catalogue source_read family_cards_read family_inbox_capture get_sound web_search network_devices family_kitchen_timer family_tidy_session family_plant_show artx_read artx_present family_open_view family_read_screen |
| Guardian | Restricted read catalogue. Web search additionally requires the Family grant | iss_passes weather math |
| Shortcut | Personal recognizers and hints disabled together in contract tests | automaticPage deviceHint video picture kidsTasks navigation page timer sound pipeline model |
| Screen | Model controls for visible content, plus two deliberate gesture boundaries | expand shrink close previous next first last textBigger textSmaller scrollDown scrollUp show openTab |

## Owner engineering requests

On personal channels with the owner grant, `pipeline_brief` captures a
development request and returns its Pipeline card or a possible duplicate.
List or read the card from either channel to continue with the same plan.
Use the same request UUID after a lost capture. Personal errands stay with
`add_personal_task`, ideas with `add_idea`. The general `create_todo` tool
records a proposal for separate triage.

The default planner is local. The owner can explicitly choose a cloud plan
or a second opinion on the current plan and approve the exact public content
to share. Both go through the installed consultation and budget checks.
Show the card, revision, scope, tests, execution limits, public draft PR and
the choice to share criteria with Codex before asking for a decision. A
separate explicit Go refers to the displayed plan and its current review key.
If the plan changes, show it again. A campaign still needs Core admission.
Merge and deployment remain human decisions.

There is no local shortcut for capture, planning or approval. The owner tool
is absent from the reduced local voice offer, Family and the general bus.

## What can bypass a model turn

- Video searches, numbered choices, sounds and timers have independent model
  paths. A selected player accepts pause, resume, seek, volume, mute, fullscreen
  and a return to the list. The browser rechecks card, revision and player
  generation. A new video in the same card invalidates a pending command.
  The personal timer needs an identified turn and verified local inference.
  Native profiles have no direct timer mutation grant.
- The local weather read is restricted to the household weather projection.
  An optional Home Assistant page suggestion no longer removes unrelated
  tools. A physical command still goes through the owner service.
- A model can present an allowed page or picture through the structured
  presentation contract. ISS and Math Lab have scoped navigation tools.
  Shortcut pictures use reviewed assets. The model cannot manufacture a
  trusted URL, choose arbitrary files or promote a proposal.
- Device hints, model and Pipeline status have independent owner tools.
  Local clock context, visible content, calculation, history and approved
  recall are supplied separately. Directly addressing a reader selects a
  recipient. Delegation remains governed by the native consultation contract.
- Wake, microphone, interruption, standby, help overlays, private photo-frame
  gestures, local editor aliases, reopening hidden content and opening a tab
  remain browser controls. Sensitive capture, consent, exact destination,
  physical actions, child boundaries and confirmation checks stay with their
  existing owners. A missing permission must remain a refusal.

## Changing a capability

1. Add the capability to its Core owner with a scoped tool or presentation
   contract. Select grants independently of the phrasing. Register optional
   personal recognizers in `personal-shortcuts.js`. Keep local matches narrow.
2. Update the audited inventory and add a functional example with shortcuts
   disabled, an indirect utterance and a negative case. Run
   `node --test core/surfaces/household/test/capability-contract.test.js`.
   The surface suite also checks receipts, changed selections, cancellation,
   family isolation and native delivery. A catalogue test checks exposure.
   Only a model trial measures actual tool choice.
3. Add a synthetic case to the [language check](../core/scripts/nestor-language-check.cjs)
   for a new intention. Use the heavy-work queue for live checks. Reconcile
   uncertain dispatches before another attempt. Check the
   [denial alerts](FAILURE_DIAGNOSTICS.md#nestor-capability-denials) after rollout.
