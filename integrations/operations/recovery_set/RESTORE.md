# Restore a native recovery generation

This directory contains private data and credentials. Verify every artifact
against `manifest.private.json` before import. `recovery-config.private.json`
identifies original homes, repositories, services and external credential targets.
Its paths describe the source installation; adapt them to a fresh destination.
Keep the sibling `source-releases/` receipts with the generation. They preserve
the exact operator terminal receipt and Core acknowledgment produced after capture;
use their original identities through the native owner when reconciling a restored
Core queue. They do not authorize replaying the work.

Restore only into empty homes and isolated databases. A client-only reinstall
reconnects to the existing Core instead of importing duplicate notes or personas.

1. Check the generation type in the sealed configuration. For a generation
   with `hermesRuntimeRoot`, verify the pinned native revision against
   `hermes-coverage.private.json`. Restore the bundled Git revisions and
   installed patches privately. Use trusted, offline operations code and
   a matching Hermes runtime on the recovery host.
2. Under an admitted operator request, run `python3 -B -m recovery_set.drill`
   from the operations release with `--config`, `--generation`,
   `--manifest-sha256` and `--work`. Supply a trusted local configuration,
   the absolute generation directory, the independent receipt hash and a
   fresh private path ending in the dispatch UUID. Retain the original
   profile scope as metadata. The independent drill imports every ZIP in
   its own offline home with gateway revival blocked. Confirm the terminal
   result, counts and cleanup before releasing the request.
3. For an actual rebuild, import one native ZIP per physical root into
   a fresh offline home. Preserve each nested profile under its parent.
   Recreate reviewed aliases and external key links from
   `hermes-links.private.json` and `hermes-coverage.private.json` only
   after restoring their targets. Do not activate channels or jobs yet.
4. Restore `instance-private.tar.gz` to private staging, then map external keys,
   environments, RAG originals and service definitions to the new installation.
   Its absolute source paths are archive member names, not permission to
   overwrite destination files. No service starts automatically from extraction.
5. If Core itself needs recovery, import `mongo.archive.gz` into an empty
   isolated MongoDB, and start an isolated Qdrant with `--storage-snapshot
   <qdrant-full-storage.snapshot>`. Both must have no access to live cluster
   services. Never merge an old dump over current owner data. Full storage
   includes private recall collections as well as document embeddings.
6. Compare durable files, validity/provenance, personality versions and vectors;
   inspect `restore-validation.private.json` for the received import evidence.
   Qualify native prompt loading before activating the intended agents. Expired
   provider credentials require their provider's native login flow.

A capture spans a recorded window of native per-store snapshots, not a global
Mongo/Qdrant transaction. The recurring job rejects observed critical-source
changes and rejects any RAG vector/payload mismatch in its isolated restoration.
Later writes belong to a later generation. Historical coordination records,
write plans and old queued deliveries are never instructions to replay effects.

## Historical generations only

When the saved configuration declares OpenClaw, use its bundled package
offline. Use native `openclaw backup restore openclaw-portable.tar.gz
--target <new staging> --json`. Relocate the embedded staging path, rebase
a copy of `openclaw-original-config.private.json` and recreate reviewed
links from `openclaw-links.private.json`. Keep historical archives separate
from the active home. Older Hermes archives use native
`hermes import --force <profile.zip>` with a preprovisioned offline importer,
an empty `HERMES_HOME` and service activation disabled.
If OpenClaw exits before publishing an archive because its legacy audit lease
acquisition timed out, the same private staged copy can make up to two more
attempts. Each attempt retains its own log. Other failures end the capture.

The restoration check starts no agent, model, mail action, calendar action or
cluster controller. It restores data into empty isolated destinations, then
removes only those disposable homes/containers. Service activation remains a
separate operational step.
