# Photo selection for Nestor Famille conversations

Conversation lookup is off by default. The private instance file
`config/photo-frame.json` can select one source for explicit photo requests.
The idle slideshow keeps its existing directory and album.

| Scope | Setting in the frame file | What a pinned Family browser can display |
|---|---|---|
| Existing frame | `conversationLookupEnabled` set to `true` | The same timeline selection as the slideshow |
| Separate curated album | `conversationLookup` with `enabled: true` and an `albumId` UUID | Album members on the timeline with a known library, outside the configured private import library and without a pending review tag |
| Owner library | `conversationLookup` with `enabled: true`, `source: "owner-library"` and an `ownerId` UUID | The named account’s online timeline, archived and hidden photos, including unshared uploads and imports |

**The owner-library grant makes private photos available to people using a
pinned Family browser.** It bypasses the curated album, private import exclusion
and pending-review checks for this conversation preview only. It excludes
the locked folder, trash, offline assets and other users’ photos. Core checks
the authenticated account and asset owner when searching and delivering.
The general [Family photo APIs](PHOTOS.md#family-audience) retain their
existing restrictions.

Keep account and album IDs in private instance configuration. Use only one
of the two setting names. Including both names, mixing album and owner IDs,
or supplying an incomplete grant disables conversation lookup. The separate
album requires the private import library ID from the processing configuration.
A failed or empty lookup never broadens the selection. Search matches the
original filename. An incomplete owner scan reports unavailability.

The same verified, locked Family browser needs an active Family session to
load the two-minute receipt. Core checks the issuing selection and current
asset eligibility, then re-encodes the preview as a PNG without source
metadata. A receipt cannot be reused for another selection. A photo already
rendered can remain visible. The browser receives neither the grant nor an
Immich address.

Run `node core/tests/browser/nestorCuratedAlbumJourney.cjs` and
`node core/tests/browser/nestorFrameLookupJourney.cjs` with Core dependencies
and Playwright. Both use loopback providers, synthetic pictures and synthetic
device records. Set `AGENTX_PLAYWRIGHT_MODULE` or `AGENTX_BROWSER_EXECUTABLE`
for separately installed browser tooling.
