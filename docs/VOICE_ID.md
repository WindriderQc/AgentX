# Voice access on a family device

Core supports a temporary owner unlock by **spoken phrase** on a browser
pinned to Famille. A person who knows the phrase can repeat it. The unlock
identifies the device and the accepted phrase, without verifying the speaker.

- The speech proxy processes the attempt. Typed text cannot unlock the device.
- An accepted attempt opens an expiring window for that pin. Relock ends it.
- The audit records the device and outcome. It excludes the phrase, transcript
  and audio. Audio evidence submitted separately does not enroll a speaker.
- Core has no voiceprint enrollment, speaker classifier or identity grant
  based on voice similarity. A persona, voice selection or transcript cannot
  grant access to owner memory.

See [family device setup and relocking](PARENTAL_ACCESS.md#family-pinned-devices-and-owner-unlock)
and the [access boundaries](LAN_ACCESS_SCOPE.md). The implementation lives in
`core/surfaces/household/owner-unlock.js` and `family-device.js`.
