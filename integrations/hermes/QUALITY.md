# Offline Hermes acceptance

From the product root, use Python 3.11+, PyYAML and Node on a trusted checkout.

```sh
umask 077
python3 -B integrations/hermes/quality.py > "$PRIVATE/before.json"
python3 -B integrations/hermes/quality.py --baseline "$PRIVATE/before.json" > "$PRIVATE/after.json"
```

The six groups run deterministic local exercises for history pressure,
memory isolation, consent, diagnostics, image plans and receipt correlation.
A missing or skipped check fails the run. Offline check duration measures the
test harness only. The optional network namespace and installed-engine tests
are separate. Use the deployment host for those checks.

For a controlled comparison, collect measures from an approved Core queue
run with the same cases before and after. The checker never starts live work.
Pass `--measures FILE` on both runs. Use a private JSON array, one entry per
case observation, with the following fields only.

| Field | Meaning |
| --- | --- |
| case | Stable scenario slug without user identifiers |
| channel | text, voice, telegram or terminal |
| verified | The expected result was verified by its native owner |
| privacy, consent | Both explicit boolean checks pass |
| effects, expectedEffects | Count unique confirmed effects and expected count |
| tools, retries, approvals | Non-negative execution counts |
| firstAudioMs | Measured time to first sound for voice, otherwise null |

Do not use token timing for first sound. Retain the signed or native evidence
separately. Compare matching case, channel, count, expected effects and
audio coverage. A failed privacy, consent, result or effect check blocks
acceptance. First-sound p50 and p95 use nearest rank starting at twenty
measured samples per case and channel. Counts and deltas show changes for
review. An empty measured section means there was no live qualification.
