# AutoResearch and OpenUI in AgentX

The offline experiments use fixed inputs, an incumbent, a measurable
objective and a single held-out check. AgentX owns the evaluator and the decision.
A candidate can earn review. The evaluators leave live settings unchanged.

## Personal review

Set `AGENTX_EXPERIMENT_REVIEW=true` in a full-profile Core environment to
enable **AutoResearch · Comparer les résultats**. The default is off. In a
personal Nestor session, say **Ouvre AutoResearch** or select the page.
Core answers an explicit, attachment-free command locally, including in a
Hermes session. It speaks the decision and the lost evidence without waiting
for a model or the browser. The reply requests a page by its catalog ID
`experiment-review`. The browser supplies its own display receipt.

The [screen catalog](../shared/screenDestinations.js) and
[read-only route](../core/surfaces/household/experiment-review.js) share
the same grant. The route is unavailable to Family-pinned devices. Family
and demo catalogs omit the ID. The only report available at
`/dad/experiments` is the four-case synthetic control. The page cannot
read files, resolve arbitrary URLs or select the latest job. Use the CLI to
inspect the separate exploration and validation series.

| Presentation | What changes |
| --- | --- |
| Tableau | Native HTML tables, the default |
| Vue d’ensemble | Scores first, with comparison bars |
| Cas en premier | Case table and decision first, followed by scores |
| Texte | The full French summary in a selectable text block |

All views show the same decision and the loss of critical evidence above
the content. The [result contract](../shared/experimentResult.js) checks
the complete record against a reviewed control, including three digests.
A malformed result blocks the report. These hashes support reproducibility
and do not authenticate third-party reports.

Core parses two reviewed OpenUI programs on the server. Only the order of
the three typed panels can change. EJS renders escaped values from the
verified result. The page uses local CSS and no client script. If the parser
is unavailable, an unexpected node appears or runtime telemetry is enabled,
Core shows the complete native table with a notice. The parser receives no
content, actions, HTML, links or instructions from a model. Its separate
lockfile pins Lang Core and Zod. The installation disables lifecycle scripts
and normal Core startup loads no parser.

## Replay search ranking

Run these commands from the repository root with Node.

```sh
node rag/scripts/evaluate-fusion.js --text
node rag/scripts/evaluate-fusion.js --json
node rag/scripts/evaluate-fusion.js --search
```

The [replay](../rag/src/evaluation/fusionReplay.js) uses the production
reciprocal rank fusion function on two ordered lists of up to ten chunks.
The only variable is the fusion constant `k`. Top 5 counts questions where
the expected chunk appears in the first five results. MRR@5 averages the
reciprocal rank, assigning zero when the expected chunk is absent from the
first five. Case D demonstrates a retrieval gap that ranking cannot repair.

The control compares 60 and 5. Case A improves from fourth to first but
case B drops out of the top five. MRR@5 rises from 0.396 to 0.500 while
coverage falls from three to two of four. The correct verdict is rejection.
A changed input, evaluator or result breaks the control. Review those
changes together before revising the pinned record.

The [bounded search](../rag/src/evaluation/fusionSearch.js) evaluates
1, 2, 4, 5, 6 and 12 on four different cases. A candidate must improve MRR@5
by at least 0.03 over the incumbent and the better single channel, keep
top-five coverage and preserve every previously found critical result.
The highest eligible score wins, with larger k breaking ties. Only that
candidate sees the two validation cases. The protocol ends there. The data
are too small and artificial to infer production quality. The runner holds
no durable campaign state and performs no model, index or service calls.

## Measure kiosk layouts

Install Core dependencies and the isolated parser. The root setup and Core
image also install the parser. Browser journeys require Playwright with
Chromium available through Node module resolution.

```sh
npm ci --prefix core
npm ci --prefix core/openui --ignore-scripts
npm test --prefix core/openui
node --test core/surfaces/household/test/experiment-review.test.js
node core/tests/browser/experimentReviewJourney.cjs
KIOSK_LAYOUT_STUDY=1 node core/tests/browser/nestorFamilyViewsJourney.cjs
```

The [study](../core/tests/browser/fixtures/kioskLayoutStudy.cjs) uses the
actual Family shell and a synthetic observation page containing a diagram
and checklist. A separate OpenUI vocabulary limits proposals to 62, 64
or 66 vh. The ordinary journey and installed kiosk keep their native styles.
Every trial restores the inline style and checks the same document and geometry.
The objective is the largest minimum height gain at 1920 and 2560 pixels
wide, with the first candidate winning a tie. One finalist faces 1280 pixels
wide. All three viewports are 1080 pixels tall.

A clipped frame, hidden controls, avatar overlap, lost selection, clipped
reading content or a narrower frame vetoes the gain. Failure to restore,
an invalid incumbent or an unavailable parser aborts the study. The journey
prints the location of its JSON report outside the checkout. Keep evidence
and screenshots outside public Git. Use new cases for a new experiment.
Neither a rendering test nor a higher score measures human preference.

The [personal browser journey](../core/tests/browser/fixtures/replyOverview.cjs)
exercises the responsive overview independently. The native browser owns
layout, list state, pinned selection and embedded pages. ArtX and the
Family screen permissions retain their existing owners.

## Measure Nestor content layouts

Run the [content journey](../core/tests/browser/nestorContentJourney.cjs)
with the same dependencies. Both surfaces use simulated sessions, voice,
visuals and pages. Without the flag the journey exercises the installed
defaults without trying other layouts.

```sh
CONTENT_LAYOUT_STUDY=1 node core/tests/browser/nestorContentJourney.cjs
```

The [evaluator](../core/tests/browser/fixtures/contentStudy.cjs) compares
OpenUI caps of two, three and four columns against a single column for the
same 18-item checklist. At 1920×1080, 3840×1600 and 3840×2160 it maximizes
the smallest reduction in list height, then total reduction, then prefers
the lower cap. Clipping, a column narrower than 310 px, a row shorter than
44 px, overflow, reordered items or lost state veto a proposal. Only the
winner runs at 1200×1080. Every trial restores the original styles.

A separate paired comparison measures total height for a list, image,
table and page in one reply, with and without the shared table and page
row. Both wide formats must improve before a check at 2560×1080. A follow-up
puts the comparison and page first, with a separate check at 2160×1200.
The next answer reverses the pair after a single list, then narrows to a
checklist and comparison (validated at 1920×1080) and finally one list.
The journey checks visual order, reader height, overflow, checkbox,
highlight and form state. It counts simulated turn requests. Model choices
and inference latency require a separate evaluation. The report
includes measurements and a review decision. No trial edits a production
layout, changes a model or publishes a winner. Keep new validation examples
separate from cases used to design the next change.

## Reading from the full-screen voice scene

```sh
VOICE_LAYOUT_STUDY=1 node core/tests/browser/nestorContentJourney.cjs
```

This opt-in [voice study](../core/tests/browser/fixtures/voiceStudy.cjs)
uses the ordinary browser conversation loop with simulated audio, recognition
and replies. It opens the scene on both surfaces, delivers a list followed
by a comparison and measures the current card in place. The Family fixture
uses Markdown. The personal fixture sends explicit content blocks with
one entry per line and plain pipe-separated rows without a separator.
Both must expose the same controls and layouts. The study does not contact
Hermes or measure microphone and speech quality. The earlier content study
runs separately.

For each card, try 1.5, 1.75 and 2 rem against the unmodified size at
1920×1080 and 3840×2160. Maximize the smallest font gain in CSS pixels.
Reject clipping, overlap with the avatar, loss of focus or changes to the
highlight and controls. Only the winner runs at 2560×1080. The report
keeps geometry and a review decision without conversation text.
The installed style targets short cards at least 80 rem wide on large
screens. Shorter screens use less vertical cell padding to keep wrapped
comparisons in view. The baseline restores both the original padding and
the original font size. Long lists and dense tables keep the usual scale.

For live acceptance, use an admitted [operator diagnostic](HEAVY_WORK_QUEUE.md).
Check the actual voice turn, successful recognition, native engine receipt,
visible cards, audio signal and return to listening. A session preference
alone cannot distinguish a native response from a local command. Keep
utterances, machine details and private receipts outside the repository.

## Compare paired French transcriptions

Run the [recognition evaluator](../core/scripts/evaluate-voice-recognition.js)
from the repository root with Node. It reads one UTF-8 JSON document from
standard input. It never opens a microphone, calls a model or changes a kiosk.

```sh
node core/scripts/evaluate-voice-recognition.js < "$PRIVATE_STUDY"
node --test core/surfaces/household/test/voice-recognition-study.test.js
```

Choose distinct search and holdout prompts before collecting any results.
Use the same audio for every hypothesis in a case. Include ordinary speech
that must leave the kiosk asleep, commands and short answers. Mark critical
phrases such as negations and quantities in `required`. Keep inputs outside
Git and use the [work queue](HEAVY_WORK_QUEUE.md) for live recognition.

```json
{
  "incumbent": "fr",
  "cases": [
    {"id":"a","split":"search","reference":"Lis douze titres","required":["douze"],"hypotheses":{"fr":"Lis deux titres","mixed":"Lis 12 titres"}},
    {"id":"b","split":"holdout","reference":"Dors Nestor","required":[],"hypotheses":{"fr":"Or Nestor","mixed":"Dors Nestor"}}
  ]
}
```

Provide 2–256 uniquely identified cases within 2 MiB, both splits and the
same two or more profiles throughout. A normalized reference cannot occur
in both splits. Allowed profiles in tie-breaking order
are `fr`, `mixed`, `fr-en`, `auto`, `gain`, `trimmed`, `normalized`, `filtered`
and `clean`. Each text allows 1,024 characters and 128 tokens. References
must contain words. Empty hypotheses count as deletions. Each of up to 16
distinct required phrases must occur in the normalized reference.

The report contains aggregate counts only. Word error rate (`wer`) divides
total word edits by total reference words after folding case, accents,
punctuation and simple French numbers from 0 through 100. The production
wake and control rules compare the original text in French standby mode.
A case regresses if word errors increase, a previously matched phrase is
lost or an address, stop or standby decision changes incorrectly.

The lowest search WER with a strict gain and zero regressions wins. Only
that finalist faces the incumbent on the holdout. The same criteria must
pass again for `review`. A tie with the incumbent yields `keep`. Without
a finalist, `holdout` stays null. Use fresh held-out material for another
study. A recognition gain still requires separate live acceptance.

## Measure the return to native voice

[Voice cache trial](../core/scripts/voice-cache-trial.cjs) provides two
research helpers. Run their offline checks from the repository root with
`node --test core/scripts/voice-cache-trial.test.cjs`.

- `classifyReturn` takes the observed common prefix length in tokens, the
  discarded checkpoint positions, the restored position or null, and the
  runner's explicit full-read flag. Match the request, host and time first.
  Core's estimated shared character count cannot establish a restore.
- `prepareTrial` sends one fixed, synthetic typed request in a separate
  session through the operator's native adapter. The session can remain
  in native storage. No personal content is required. A successful answer
  does not establish that a checkpoint survived.

A live operator must follow the [compute queue](HEAVY_WORK_QUEUE.md).
Supply `checkAdmission` to verify the current dispatch, `claimOnce` to
record unique pilot and turn identities durably before submission, and
`journal` to record the run identity and state outside Git. The `native`
adapter forwards the exact typed input without voice instructions and
reports journal events, terminal metrics and the completed answer. Stop on
missing evidence or an unexpected tool. Reconcile any lost response by its
original identity. Never insert this trial into a user conversation.

Compare identical long jobs and voice questions, including a return after
release. Count preparation time, all calls, failures and resource consumption
separately. Report prefill, generation, scheduled useful audio and playback
completion. A checkpoint can carry over between experiments or disappear
with another workload. Do not infer a cold-start benefit from warm runs.

## Check voice delivery offline

For a functional check without timing, run
`node core/scripts/evaluate-voice-delivery.cjs --fidelity`. Both fixed splits
pair the same six completed synthetic receipts with two acceptance rules.
Completion alone admits all six. Exact spoken choice, revised duration,
remaining items and card order admit only the intact receipt. Each split
also rejects a contradictory stream without resubmission. These injected
faults exercise the evaluation rule and actual channel projection. They
cannot estimate the error rate of a model or assess its reasoning.

For the separate transport and interruption study, run
`node core/scripts/evaluate-voice-delivery.cjs` from the repository root.
Two synthetic replies exercise the actual Hermes transport against injected
events and terminal receipts. Each split tests eight cuts, including one
complete stream. The control projects the received prefix alone. The
candidate uses existing verified suffix reconciliation. Both altered speech
and altered written data must be rejected, including a newline change.
A second read of a rejected identity must issue no new submission.

The JSON also reports process CPU, peak resident memory and software dispatch
latency for twenty interruptions during a pending local layout. Synthetic
signals bypass capture, recognition, acoustic playback and human timing.
This test measures neither transcription accuracy nor synthesis quality.
Use the paired recognition evaluator for transcription. Live comparisons
require queue admission and separate checks of spoken facts, visible order,
useful audio and completed playback. Keep live receipts outside Git.
