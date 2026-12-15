# Famille tidying sessions

A retained Famille conversation can guide a timed activity using its existing Kids Room tasks. A parent can assign a reference picture in the task editor by entering the Immich asset ID from the device's approved family photo frame. The same optional field, `referencePhotoId`, is available on the family chore create and revision-bound update APIs. Clear the field to remove the association.

Enable `family_cards_read` and `family_tidy_session` in `HOUSEHOLD_FAMILY_TOOLS` alongside the instance's existing grants. The household context preference applies. The tool-capable AgentX Famille turn binds the current conversation and turn ID. Nestor can use these requests in the same conversation.

- “Commençons dix minutes de rangement avec les jouets.” Nestor reads the available tasks, obtains the participant and task IDs, and starts one shared countdown.
- “Maintenant, on range le sac d’école.” Nestor selects that chore for the participant. Each participant has a current chore and the original deadline applies to everyone.
- “Dessine un dinosaure.” The ordinary drawing request can finish while the family continues tidying.
- “On reprend le rangement.” Core reads the current occurrence and instructions, checks the attached picture against the family frame and computes the seconds left. When several participants have a selection, Nestor asks whom to help.
- “On a fini le rangement.” Ending the session clears its selections. Check-in and parental approval use the existing Famille task workflow.

The deadline continues through interruptions. The conversation stores its deadline, revision and the selected occurrence for each participant. The occurrence includes the task ID, due day and completion count. The current photo comes from the task. If the picture is unavailable, Nestor can still give the instructions and time. A task awaiting parental approval or rolled over to its next occurrence gets its own outcome on resume. A finished drawing updates its own card and the family frame checks access again when serving a photo.

## Reproduce the prototype

From the product root with Core's test dependencies and Playwright/Chromium installed, run the following commands. The browser fixture controls recognition, synthesis, model decisions, the clock and image delivery. It checks the speech sent for playback, the tool receipt and the decoded pixels in the Famille page. The Core tests exercise persistence, repeated turns and concurrent selections on a disposable MongoDB.

```sh
npm test --prefix core -- --runInBand --runTestsByPath tests/services/familyTidySession.test.js
FAMILY_REPAIR_BROWSER_SCENARIO=tidy-session FAMILY_REPAIR_BROWSER_OUTPUT="$(mktemp -d)" \
  node core/tests/browser/nestorFamilyRepairJourney.cjs
```

The browser produces a `result.json` in the selected output directory. Its three cases use toys, a school bag and a lunch box, each with distinct fixture pixels. Each drawing is released only after the resumed task photo has loaded. Use `AGENTX_PLAYWRIGHT_MODULE` or `AGENTX_BROWSER_EXECUTABLE` for non-default browser installations.
