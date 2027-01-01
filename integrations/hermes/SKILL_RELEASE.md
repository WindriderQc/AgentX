# Reviewed operator skills

The Skills page at `/skills` combines the visitor's existing same-origin Hermes
catalogue with an observation from the host. The operator package is still
produced by Core. The browser never receives the host's credentials. This page
adds no server-side mutation endpoint. An authenticated user of the native
Hermes editor retains the permissions of that separate interface.

## Prepare a release

Use the reviewed product checkout and an independent operator account with
Python 3.11+, PyYAML, Git and Node. Keep the staging directory private and
outside any conversation mount. Supply absolute paths. From the product root:

```sh
umask 077
node integrations/agent-skills/build-instance.cjs "$INSTANCE_SOURCE" "$PRIVATE/package.zip"
python3 -IB integrations/hermes/skill_release.py "$PRIVATE/package.zip" \
  "$PATCH" "$DESCRIPTIONS" "$HOME_DIR/skills/agentx" "$BASELINE" "$PRIVATE/stage" "$INSTANCE_REVISION"
```

The package contains the reviewed instance sheet and the product revision.
Supply `config/operator-skill/release.json` from the previous delivery as
`BASELINE`. For the first delivery, use an independently verified backup of
the existing composed skill. Produce a private JSON object with one field,
`generated`, containing the SHA-256 of each file keyed by relative path.
The host refuses a bootstrap if the active bytes have changed. Check local
edits against the source before attesting the initial baseline.

Review `review.diff`, `candidate`, the source sheet, the one allowed external
directory and the manifest. The generated file hashes remain separate from
the merged hashes. This preserves an edit on subsequent deliveries. Changes
on both sides of the same file, new or missing files and an altered release
receipt need explicit reconciliation. An existing local edit is carried forward
as data. Its presence does not establish who approved it.

## Publish and recover

From an independent operator session, run the preflight with the digest
printed by the previous command. The deployment file names the shared root
(`externalRoot`), the one retained skill directory (`keep`) and the destination
of the operator sheet (`sheet`). The existing review policy drives the native
maintenance lease, startup verification and preservation checks.

```sh
python3 -IB integrations/hermes/skill_publish.py "$POLICY" "$DEPLOYMENT" \
  "$PRIVATE/stage" "$INSTANCE_SOURCE/config/operator-skill/instance.md" "$MANIFEST_DIGEST"
```

Review the displayed paths and digest against the approved changes. Only after
independent approval repeat the same command with `--apply-reviewed-digest`
and the exact preflight digest. Anyone running this command is acting as the
operator. Never expose the command to an agent. The operator runs it when the
gateway is idle. It takes a lease, backs up each target, stops the gateway,
compares the sources again, writes files atomically one at a time, then checks
startup. A failed restart restores only the files actually written. A concurrent
edit blocks restoration over that file. The transaction directory is single-use.
After interruption or a missing receipt, inspect `transaction/receipt.json`,
the native lease, the targets in `paths.json` and the numbered backups. Reconcile
that operation with its owner before any retry. A successful result requires
`verified` and a confirmed lease release. Check the served ZIP against the
source hashes, excluding the regenerated `references/served.md`.

## Observe and request a change

Run `skill_inventory.py CONFIG OUTPUT` from this directory on the host after
publication and periodically. The config specifies the installed `engine` and
a `profiles` map. Each profile supplies `home`, optional trusted `externalRoots`,
an `origins` map, `customDescriptions`, and optionally `manifest` and `reviews`.
Core reads the resulting `config/operator-skill/inventory.json` from its
existing instance mount. The adapter observes file hashes, distribution,
and at most 100 recent skill decisions per profile. It never exports proposals
or backups. The UI identifies stale observations. The Core package entry
is also available in the existing ZIP. Current profile text is fetched by
the browser from the native editor only on explicit comparison.

Download a draft from the comparison tab or, for a verified applied change,
request a restoration from history. Keep the downloaded file private. Import
it with `python3 -IB integrations/hermes/skill_request.py POLICY DRAFT`.
This only proposes a change in the independent [review store](profile_changes/README.md).
Verify the pending identity with the normal operator command. Reuse that
identity on reconciliation. A restoration needs a fresh decision on the
current bytes. Native activation, deactivation and explicit editing remain
in Hermes. A draft never authorizes any of these actions.

## Retire and refresh selected skills

Use an independent operator account with a verified backup and a private
transaction directory for each phase. The selection is a JSON object with
`schema` set to 1, the policy's `profile` and a list of `entries`. Each entry
pins the relative `path` ending in `SKILL.md`, its `installed` tree fingerprint
from `skill_catalog.py` and an `action`. Choose `disable` for optional skills,
`archive` for retired packages and `update` for optional single-file guides.
An update also pins the optional package fingerprint in `source`. Verify the
origin of every package before approving the plan.

```sh
python3 -IB integrations/hermes/skill_selection.py "$POLICY" "$ENGINE" \
  "$SELECTION" "$PRIVATE/first" disable
```

Review the digest, configuration delta, guide changes and backups. The
operator applies this phase with `--apply-reviewed-digest DIGEST` after
approval. This also disables the retirement candidates. Check availability,
the effective catalogue and the released transaction before proceeding.
For retirements, repeat the review with a new destination and phase
`archive`. This moves intact directories into the existing `skills/.archive`
and removes only those names from the disabled list. Preserve both receipts.
For an interrupted move, reconcile `archives.json`, the numbered archive
copies and both paths before proceeding. Restoration requires fresh approval.

## Preserve links in Office PDF exports

The Hermes exporter uses the Word character style `Hyperlink` for both web
links and citation anchors. LibreOffice can drop the links if the template
omits this style. For a private, unpooled documents environment, the operator
can inspect the selected generation and prepare a reversible template fix.

```sh
python3 -IB integrations/hermes/office_template.py "$HOME_DIR" "$PRIVATE/original.docx"
```

Use a private backup path outside the profile. Review the generation and
hashes before applying under a maintenance lease with
`--apply-reviewed-digest DIGEST`. Keep the original file and returned receipt.
The operation replaces a single data file and preserves the package cache.
The template must match the reviewed python-docx 1.2.0 distribution.
Restoring it takes separate approval and `--restore-reviewed-digest DIGEST`.
Recheck the template whenever the documents environment is rebuilt.

Run this optional round trip with LibreOffice, python-docx and pypdf installed,
using the original template. Then export a report through the dashboard and
verify the hyperlinks and repeated citations in the resulting PDF.

```sh
HERMES_OFFICE_STOCK_TEMPLATE="$PRIVATE/original.docx" \
  python3 -IB -m unittest discover -s integrations/hermes/test -p test_office_template.py -v
```
