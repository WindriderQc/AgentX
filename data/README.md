# Data

Optional AgentX service for storage/file inventory and its growth, network
observations, GPU telemetry, live feeds, database inspection, downloadable
reports, an activity log, integrations and supervised janitor operations. Source, tests and distribution belong to this repository.

Core's full profile hosts `/data-toolbox`, a UI backed by Data HTTP APIs. Its
tabs are Overview, Activity, Storage, Files, Network, GPU, Databases, IoT Devices, Live
Data, MQTT and Janitor; the GPU tab reads the four `GET /api/v1/hardware`
routes and the MQTT tab the three `/api/v1/mqtt` routes described below. The
Activity tab and the Overview's recent-activity card read `GET /api/v1/events`;
the Storage tab's Growth view reads `GET /api/v1/storage/trends` and its
Reports view the `/api/v1/exports` routes. Unless indicated otherwise these
paths refer to Data. The browser calls Core under `/api/data-toolbox`.
The Toolbox exposes these write operations.

- Update a network device's name, known flag, type, location and notes
  (`PATCH /api/v1/network/devices/:id`), or request a network scan
  (`POST /api/v1/network/scan`, followed through
  `GET /api/v1/network/scan-requests/:id`).
- Publish an MQTT message manually or request a storage scan.
- Record or remove a [duplicate-review decision](#duplicate-review-decisions)
  (`PUT` or `DELETE /api/v1/janitor/profiles/shared-drive/review-decisions/:sha256`,
  or `POST .../review-decisions/batch`). A decision deletes no file.
- Generate a report (`POST /api/v1/exports/generate` with just a type and
  format) or delete it from Data's report store (`DELETE /api/v1/exports/:filename`).
- Update [IoT device](#iot-devices-and-sensor-history) owner metadata or send
  an explicit GPIO or reboot command. Profiles can be saved and assigned.
  Profiles and daily timers require explicit application. An uncertain result
  can be reconciled against a fresh device report.

The Toolbox does not relay
`POST /api/v1/events` or the event stream. Data stores the network device fields as given, with no length limit of its own:
the Toolbox relay bounds them (name and location 80 characters, notes 500, a
fixed list of types). A collector sweep rewrites only what it observed (IP,
MAC, hostname, vendor, status, last sighting), so these fields survive it. The
Toolbox does not expose `POST /api/v1/network/devices/:id/enrich`, which needs
nmap inside the Data container.

The Storage tab sends `POST /api/data-toolbox/storage/scans` to Core. Core
checks the configured source and forwards only its name to Data via
`POST /api/v1/storage/agent-scans`. Hashing follows the defaults. The scan
reads the disks and refreshes the index without modifying scanned files.
Data serializes admission through a unique partial MongoDB index on
`nas_scans`. Keep index creation enabled. Overlapping parent and child
roots cannot run concurrently. A duplicate native request for the same
source joins the existing scan. Other overlaps conflict. Native completion
keeps the roots in `finalizing` while pruning and rebuilding rollups. Data
startup marks interrupted finalization failed. Run a single Data owner
and review any interrupted scan before starting a new one.

Core's `GET /api/data-toolbox/storage/scans/:scanId` reads Data's
`GET /api/v1/storage/status/:scan_id`. Both services list scans at
`/storage/scans` under their respective prefixes. For file browsing, Core
maps `/storage/files` to Data's `/storage/files/browse`. It also relays
statistics, the directory tree, duplicate groups, cleanup recommendations
and the directory count. The original mutation APIs remain inside Data with their
existing domain checks. Mount shared storage read-only unless a specific maintenance operation
requires an explicitly approved writable mount. No disk mount is shipped by default.

Core also projects three reads for the personal assistant: the storage summary,
a bounded file-name search and GPU status
([operations](../docs/OPERATIONS.md)). They use the `GET` storage and hardware
routes below and change nothing here.

`GET /api/v1/storage/files/browse` accepts an optional `extensions` filter:
1–20 comma-separated alphanumeric extensions, each 1–16 characters, with no dot
(for example `jpg,jpeg,png,gif,webp`). Case and surrounding whitespace are
normalized. The filter intersects existing filters and applies before sorting,
counting and pagination. Without it, browse keeps its existing behavior.
Household requests only the image formats it can serve, so newer videos in an
album do not fill its 25-candidate window. It still searches file and folder
names in the same inventory; no image content or EXIF is indexed.

`GET /api/v1/storage/files/image-identities` accepts only `root`, a normalized
absolute directory below `/`. It reads indexed image records for DiskX without
opening files or starting a scan. `total` counts indexed files before exclusions,
`skipped` counts invalid paths and Spotify caches, and `unidentified` counts
remaining files without a usable SHA-256. Each `identities` entry holds the
SHA-256, copy count with a current size and modification fingerprint, and copy
count with a stale or absent fingerprint. Core applies gallery exclusions and
matches only current identities to analysis cards. Paths stay in Data.
The read fails as a whole above 100,000 indexed files (422) or if the MongoDB
cursor fails or exceeds its five-second limit (503).

Enable Compose profile `data` when needed. Data does not read `AGENTX_PROFILE`:
it starts in either profile and reads only its own collections of the shared
database, and its database browser lists only its allowlisted collections. Core uses `DATAAPI_BASE_URL`; the
optional service defaults to internal `http://data:3083`. When Data is stopped
or not deployed, the Household panel and Agent Ops service health show its own
row `down` and marked `optional`; AgentX and the service summary are then
`degraded` ("optional Data unavailable"), never `down`. Direct native Data
defaults to loopback. Background feeds and existing janitor schedules start only
with `DATA_BACKGROUND_JOBS_ENABLED=true`; manual APIs remain available. Network
scan defaults require `NETWORK_SCAN_CIDR` or an explicit request target.

Without that setting no janitor profile timer is ever armed: a profile created
or updated with a schedule keeps it in the database and starts at the next
start with background jobs enabled. Every start, whatever the setting, repairs
what a crash left in progress: a `running` janitor run becomes `stopped`, and a
profile action left `executing` returns to `pending` with its preview
invalidated, `execution_interrupted_at` and a note. Nothing is approved or
executed by that repair; the action needs a new preview, which re-verifies
every file. A profile run fails at once, with the root named in its `error`,
when a root is missing or is not a directory.

Janitor AI advice (triage, duplicate resolution, path analysis) asks Core's
`janitor_ai` task and waits 60 seconds, with one retry. When that task is
routed to a slow CPU-resident host, raise `JANITOR_AI_TIMEOUT_MS` (up to
1200000); above two minutes a timed-out request is not retried, so a second
long request never queues behind the first.

Live feeds (ISS position, earthquakes, barometric pressure, satellite elements,
air quality, MQTT sensors) are all off until the master switch and each feed are
turned on with `POST /api/v1/livedata/config`. That call answers 409 when Data
runs without `DATA_BACKGROUND_JOBS_ENABLED=true`, since a stored switch would
start nothing. Pressure and air quality are read per location: locations live in
`weatherLocations`, seeded once from `LIVEDATA_LOCATIONS_JSON`
(`[{"name":"Home","lat":46.81,"lon":-71.21}]`) when that collection is empty.
Pressure comes from keyless Open-Meteo every 15 minutes, or from OpenWeather
when `WEATHER_API_KEY` is set. A feed that cannot run (missing key, no location,
upstream error) reports the reason as `lastError` in `GET /api/v1/livedata/feeds`.
`MQTT_BROKER_URL` (with optional `MQTT_USERNAME`, `MQTT_PASSWORD`) republishes
ISS and pressure points and feeds the `sensors` feed from the topics in
`LIVEDATA_MQTT_TOPICS`; unset, MQTT is skipped. The `sensors` feed keeps the
latest value of each topic only: one `livedata_points` document per topic
(`latest: true`, `key` = the topic), replaced at most once a minute, for at
most 500 topics, and dropped when its topic has been silent for
`SENSORS_MAX_AGE_MS` (30 days). Its `/latest`, `/history` and count show those
documents; `/stream` still pushes every message. Sensor history is kept by the
[IoT store](#iot-devices-and-sensor-history), not by this feed.

Three on-demand sources answer one question at a time, without the master
switch, and store nothing: they keep answers in memory until Data restarts.
Explicit `lat` and `lon` take priority. When both are omitted, the tides and
city-weather routes use the first registered `weatherLocations` record (ordered
by `_id`), then `OBSERVER_DEFAULT_LOCATION_JSON` if no usable record is available.
This optional instance setting is a JSON object with `lat`, `lon` and an optional
`name`. There is no built-in city and no IP/browser geolocation. Partial or
invalid coordinates return 400 instead of falling back. Each answer adds
`location: {source: explicit|known|default, label, defaulted}` without the query
coordinates; a default must be announced as such. Positions are not persisted
or included in request logs; rounded positions remain in the in-memory cache
keys and are sent to the selected upstream provider.

- `GET /api/v1/livedata/tle?norad=25544` returns one satellite's two-line
  elements (default: the ISS) with their `epoch`, `epochAgeHours`, `source`
  and `stale`. It uses the `satellites` feed's stored set when it is less
  than 12 hours old, otherwise CelesTrak's query for that catalog number,
  cached 2 hours as CelesTrak asks. When CelesTrak fails it returns the last
  set known here, marked `stale` with a `note`, or 502 if there is none.
  `stale` is also true when the epoch is more than 72 hours old.
  A MongoDB read failure still permits the CelesTrak read and cached fallback.
  `&format=tle` returns the three text lines, with `X-TLE-Epoch`,
  `X-TLE-Source` and `X-TLE-Stale` headers.
- `GET /api/v1/livedata/tides?lat=&lon=&days=2` returns WorldTides heights
  and high/low extremes (`days` 1–7) from 00:00 UTC of the current day, with
  the station, its datum and WorldTides' copyright notice. Each WorldTides
  call spends credits, so an answer is kept for `WORLDTIDES_CACHE_MS` (6
  hours) per position rounded to 0.01°, day count and UTC day. Without
  `WORLDTIDES_API_KEY` the route answers 503 (`not_configured`) and calls
  nothing; a refusal from WorldTides (no credits, bad key) is a 502 with its
  reason.
- `GET /api/v1/livedata/ec-weather?lat=&lon=&lang=fr` returns the nearest
  Environment Canada city page (MSC GeoMet `citypageweather-realtime`, keyless):
  current conditions, period forecasts, the 24-hour forecast, warnings,
  sunrise and sunset, in French or English, with the page's `distanceKm`. It is
  kept 10 minutes. Positions with no city page within about 2.5° (outside
  Canada) answer 404 (`not_found`). Missing or nonnumeric measurements remain
  `null`; a measured zero remains `0`.

Set `LIVEDATA_EC_WEATHER_PREPARE_ENABLED=true` to prepare the configured
location's French bulletin in the background. It defaults to on-demand
collection. With this setting, Data background jobs, the Live Data master
switch and the weather feed enabled, Data prepares the bulletin at startup
and refreshes it after nine minutes. This uses the same ten-minute memory
cache as interactive requests. A collection failure leaves the last good
bulletin and its original dates intact and retries after one minute. Switching
off either toggle or stopping Data stops scheduled refreshes. Other locations
and languages populate their cache entries on request.

Add `prepared=1` to read a cache entry without contacting Environment Canada.
The success response includes `data.preparedStatus`: `fresh` means retrieved
less than ten minutes ago, `stale` returns the dated bulletin, and `missing`
returns `fetchedAt: null` without measurements. `current.observedAt` and
`forecastIssuedAt` give the producer's observation and issue times.

The Toolbox Live Data tab draws these feeds on a world map with the existing
`GET` routes only (`/latest` for ISS, pressure, air quality and sensors,
`/history` for the earthquake list); Data has no map route. The ISS, the
earthquakes, the stored locations and the sensor points that carry `lat` and
`lon` are drawn; satellite elements have no position and are not. The country
outlines are a static file of the Toolbox
([credits](../core/surfaces/data-toolbox/public/geo/CREDITS.md)), so the map
needs no internet access. See [the operator guide](../docs/OPERATOR_UI.md#data-toolbox-live-data-map).

The MQTT monitor lives under `/api/v1/mqtt`. When `MQTT_BROKER_URL` is set,
Data opens a second broker connection for it at startup, with or without
`DATA_BACKGROUND_JOBS_ENABLED`, subscribes to `#` and keeps the last 500
messages in memory; nothing is stored and a restart empties the list. The
broker's own `$SYS` topics are not part of `#`. `GET /status` returns
`configured`, `connected`, `broker` (host and port only, never the URL or the
account), `since`, `received`, `lastMessageAt` and `lastError`. `GET /messages`
returns messages oldest first, each with `seq`, `ts`, `topic`, `payload`,
`bytes`, `truncated`, `binary`, `retained` and `qos`: `payload` is UTF-8 text
cut at 4 KiB, or a hex preview of the first 64 bytes when the bytes are not
UTF-8, and `bytes` is the real size. `since=<seq>` returns what came after that
sequence number, and without it the newest `limit` messages (default 100, at
most 500); `topic` is an MQTT filter with `+` and `#`, refused with 400 when a
wildcard is misplaced. `exclude` is an optional second filter with the same
rules: a message it matches is left out (the Toolbox passes `esp32/alive/#` to
hide the device heartbeats), and the answer's `excludedCount` says how many of
the messages read for it were left out, each counted once across successive
`since` reads; `exclude` echoes the filter, or `null`. The answer carries `latestSeq`, `nextSince` (what to ask
next), `more`, `dropped` with `droppedCount` when the buffer no longer holds
everything after `since`, and `epoch`, which changes when the monitor restarts
and its sequence numbers start again. `POST /publish` takes `{ topic, payload,
retain }` and publishes one message at QoS 0 on any topic: `topic` is a
non-empty string of at most 256 bytes without `#`, `+`, NUL or a leading `$`,
`payload` a string of at most 4 KiB (it may be empty), `retain` an optional
boolean, and any other field is refused. It answers 400 for an invalid body,
503 when no broker is configured or connected (the message is never queued for
later), 504 when the write is not confirmed within 5 s, and otherwise only
after the client has written the message. Data logs the topic and size of a
published message, never its payload. Like the rest of Data, these routes have
no login of their own: whoever reaches Data, or the Toolbox in front of it, can
publish to every device on the broker.

A duplicate report keeps its summary in `dedup_reports` and its groups in
chunked `dedup_report_details` documents, so a large inventory cannot exceed
MongoDB's 16 MB document limit. `GET /api/v1/janitor/dedup-report` returns one
page of `groups`, largest first: `group_offset` (default 0) and `group_limit`
(default 100, at most 1 000), with `groups_page` giving `offset`, `limit`,
`returned` and `total`. Zero-byte files are never grouped as duplicates. A
profile run stores at most 2 000 proposed actions (and 8 MiB of them) in its
`janitor_runs` document; the rest is counted in `proposed_actions_omitted` and
only appears in a later run, once the stored duplicates have been removed. `GET /api/v1/storage/files/duplicates` bounds
`limit` to 1–500. Queued network scan requests expire one day after they were
requested (TTL index). New indexes on `nas_files`, `livedata_points`,
`dedup_report_details` and `network_scan_requests` are built at the first start
after an upgrade.

### Missing image fingerprints

The native collector's `candidates` mode compares sizes to find possible
duplicates. An image with a unique size can therefore remain unidentified
after a successful scan. The Data operator command
[`scripts/image-fingerprints.js`](scripts/image-fingerprints.js) reads only
indexed images missing both SHA-256 and its fingerprint. A fresh scan is
needed for stale metadata. Existing hashes, excluded Spotify caches and
non-image files are outside this command.

Use a one-shot Data container with the same network and database as Data.
Bind the verified image directory read-only at its exact canonical indexed
path, below the configured collector root. The operator checks that the
physical and indexed roots correspond. The Linux command checks the mount,
index identity, file type, size and timestamps and refuses links. As with
the collector, the initial index records modification time in whole seconds.
Do not use a writable source or an alias for a different directory.

```sh
docker compose run --rm --no-deps -T --entrypoint node \
  -v "$VERIFIED_DIRECTORY:$INDEXED_ROOT:ro" data scripts/image-fingerprints.js < request.json
```

Keep requests and results private. Each invocation reads one JSON object
on stdin and emits one result. Follow [Core queue admission](../docs/HEAVY_WORK_QUEUE.md).

1. Prepare `{"op":"plan","root":"/example/images","host":"http://nas:11434","maxFiles":64,"maxBytes":134217728}`
   using the actual indexed root and registered NAS endpoint. This reads the
   index only. Limits are 256 files and 512 MiB. A null plan means no eligible
   row fit this budget. It does not prove complete coverage.
2. Preserve `plan` unchanged. Submit the returned `queue` fields with an
   operator executor, receipt reference, source, title and approved window.
   Reserve and begin that same request. Use `op` equal to `run`, the saved
   `plan`, `queueId`, `dispatchId`, `receiptRef` and `confirmation` equal to
   `HASH_ONLY_INDEXED_IMAGES`. The command checks Core dispatch and voice
   inactivity before each file. It takes native overlapping-root admission
   and writes only the new hash evidence and its own scan record. It never
   finalizes an external inventory, prunes a path or runs inference.
3. Reconcile with `{"op":"status","plan":...}`. Verify the scan and dispatch
   identifiers and `counts.hashed` against the plan. A completed or failed
   operation retains its recorded result. Finish the original Core operator
   receipt after confirming release. A failed prefix remains indexed. A new
   plan selects the remaining files after reconciliation. For `unknown`,
   `hashing`, an interrupted scan or a lost response, inspect the original
   attempt and its process, scan record and index rows before any further
   work. Never remove a coordination record to retry a write.

### Duplicate-review decisions

The nightly shared-drive strategy report
(`GET /api/v1/janitor/profiles/shared-drive/strategy/latest`) lists the verified
duplicate groups of `/mnt/media` and `/mnt/datalake`. The owner's decision about
a group is stored in `janitor_review_decisions`, one document per group.

**A decision is intent only.** It says what the owner wants for a later cleanup.
Storing, importing or removing one approves nothing, previews nothing and
deletes nothing: the only path that deletes a file is still
`POST /api/v1/janitor/profiles/runs/:run_id/actions/:idx/approve` on a profile
run action, with a fresh SHA-256 preview, the typed confirmations and
`JANITOR_EXECUTION_ENABLED=true`. That path does not read the decisions, and a
decision's hash, date or content is not a preview id or a confirmation.

- **Identity.** One decision per content hash (`sha256`, 64 lowercase
  hexadecimal characters, the document `_id`). A duplicate group is "every
  current file with this hash", so the hash is what stays the same from one
  nightly report to the next. The file size and the paths seen when deciding
  are kept as evidence, with the report id and date when known.
- **Decision.** `keep_all` (reject deletion), `dedupe` (accept, with
  `survivorPath`, which must be one of the evidence paths) or `defer`; an
  optional `note` of at most 500 characters; `decidedAt`.
- **Validation** (`shared/janitorReviewDecisionRules.js`, also applied by the
  Toolbox relay). Unknown fields are refused. `evidence.size` is a whole number
  of bytes from 1 to 2^53 - 1. `evidence.paths` lists 2 to 500 different paths,
  each absolute, normalized (no empty, `.` or `..` segment), at most 1 024
  bytes and under `/mnt/media/` or `/mnt/datalake/`. `survivorPath` is refused
  on `keep_all` and `defer`.

| Route (under `/api/v1/janitor/profiles/shared-drive`) | Effect |
| --- | --- |
| `GET /review-decisions` | newest first; `decision`, `pathPrefix` (a root or a path under one), `state` (`current` or `stale`), `sha256` (at most 100, comma-separated), `limit` (1-200, default 50), `offset`; answers `decisions`, `pagination` and a `summary` of every stored decision |
| `PUT /review-decisions/:sha256` | store or replace the decision of one group (201 when new) |
| `POST /review-decisions/batch` | 1 to 200 decisions, all valid and all different or nothing is stored; `mode` is `upsert` (default) or `insert_missing`, which never replaces a stored decision and answers `saved` and `skipped` |
| `DELETE /review-decisions/:sha256` | remove the decision (undo); 404 when there is none |
| `GET /strategy/latest/groups` | one page of the latest report's verified groups in the report's order: `offset`, `limit` (1-50, default 30), `review=undecided` to skip decided groups, or `sha256` (at most 50) to read named groups |

**Staleness** is computed when reading, never stored, and a stale decision is
never applied to the group's new shape. A decision is `stale` when what it was
made on no longer matches: `group_not_verified` (fewer than two current copies
carry the hash), `size_changed`, `path_missing` (a copy is gone),
`hash_changed` (a copy now has other content, or its hash is no longer current
for its size and date), `new_copies`, `survivor_missing`. Each reason gives a
count and at most three paths. `GET /review-decisions` checks against the file
index as it is now (`nas_files`, with the report's own test of a current
member), at most the 2 000 most recent decisions per request (`summary.truncated`
says when more exist; the counts by decision always cover all of them). A page
of groups checks each decision against the group that page shows.

**The report is aware of the decisions, read-only.** A generated report stores
`reviewDecisions`: counts by decision, how many still fit this report's groups,
and `dedupe.reclaimableBytes`, the duplicate bytes the still-fitting `dedupe`
decisions represent (copies minus one, times the file size; nothing is freed by
storing them). Reading the latest report returns the same summary as it stands
now (the stored one moves to `reviewDecisions.atGeneration`) and marks each
group that has a decision with `review`. Which groups are verified, the
policy's survivor and the proposals are unchanged; where the owner's survivor
differs from the policy's, `review` carries both (`survivorPath`,
`policySurvivorPath`, `survivorDiffersFromPolicy`). The stored group chunks are
not rewritten. `GET /strategy/latest/groups` reads only the chunk documents a
page needs (a chunk holds at most 100 groups or 4 MiB); with
`review=undecided` it reads at most 10 chunks per request and `nextOffset` says
where to resume.

Native collectors live in `integrations/data-collectors`. Set `DATA_URL`,
`SCAN_CIDR` (network) and `STORAGE_SOURCES_JSON` (storage) in external instance
configuration. Storage sources map explicit host roots to stable canonical paths,
for example `media` to `/mnt/media`, excluding a nested `Datalake` root counted
separately as `/mnt/datalake`. No personal physical root is inferred.

The storage collector measures the filesystem holding each source's host root
with `statfs` and sends it in `volumes` on `POST /storage/agent/heartbeat`: when
a scan starts, with each scan heartbeat, and every 10 minutes while idle. A
report names its source, canonical `root`, `hostPath`, `capacityBytes`
(blocks × block size), `freeBytes` (blocks available to unprivileged users ×
block size), the mount identity read from `/proc/self/mountinfo` (`device` as
major:minor, `mountSource`, `mountPoint`, `fsType`), `method: "statfs"` and
`measuredAt`; a source it could not measure carries `error` instead. Data keeps
the latest reports on the scanner record and on the running scan it names; a
heartbeat without `volumes` (a poll, an older collector) leaves them unchanged.
`GET /storage/summary` (filtered by `root` when given) and `GET /storage/agents`
return the read-only `volumes` array: one entry per host and mount identity, so
two sources on one filesystem make one volume, shaped `{ id, label, host,
roots, capacityBytes, freeBytes, source: "measured", method, measuredAt,
filesystem, scannerIds }`. The newest measurement wins. A collector that never
measured yields no volume. On ZFS, `statfs` reports the dataset's used plus
available space, not the pool size; such a volume carries a `note` saying so.

`GET /storage/assessment` reads only configured sources and their existing
`nas_files`, `nas_scans` and collector volume reports. It accepts no arguments,
stores no inventory or report, and never walks the vault or invokes a collector.
The read returns at most 32 sources and 64 measured volumes, with omitted
counts. Each scan and capacity observation carries its date, age and unknown
acceptable freshness: no retention, freshness or reserve policy is inferred.

A source has `complete_at_scan` coverage only when its latest scan is complete,
dated, unfiltered, limited to that one root and without an overlapping active
scan or recorded errors. Its positive native `files_seen` count must equal both
the indexed count and the count stamped by that scan. Empty, missing, partially
lost, overlapping-root and incompatible multi-root evidence stays unknown.
SHA-256 matches across qualifying configured sources are reduced in Mongo to
counts and logical bytes; no file list or hash leaves this read. The hash must
match the indexed size/mtime fingerprint and latest scan stamp. Same-source
duplicates, zero-byte files and unverified rows do not prove another copy.
These dated lower bounds establish neither current copy coverage nor an
independent or restorable backup.

The placement matrix compares each source's indexed logical bytes with each
other volume's dated free space, assuming one additional full logical copy,
without reserve, growth, compression or deduplication. Each pair is independent;
the matrix is not a simultaneous allocation plan. Unknown source coverage,
invalid capacity dates and a source's own filesystem yield unknown fit.
`fits` and `insufficient` describe arithmetic only. Recommendations stay
withheld with explicit missing freshness, reserve, retention/copy, failure-domain
and destination-policy evidence. Unregistered disks and whole-instance backup
coverage remain unknown. Core relays this read at
`/api/data-toolbox/storage/assessment` and projects a smaller view through
`storage_summary`; neither interface authorizes a filesystem action.

### Configured storage advice

The same assessment includes `advice`, a deterministic read of those observations
against optional `STORAGE_ADVICE_POLICY_JSON`. Set it in Data's external process
environment or the external instance env file used by Compose. The endpoint
accepts no caller-supplied policy and saves no settings. Missing policy reports
`policyStatus: "missing"`; malformed, oversized or unknown fields report
`invalid` and supply no defaults. An otherwise valid partial policy stays
usable, with each missing input named on the affected advice.

This synthetic policy illustrates the shape; the values are examples, not
recommended thresholds. Source keys match configured source IDs; volume keys
and `allowedVolumeIds` match exact IDs returned by the assessment. Keep real
IDs and failure-domain names outside public Git.
Configuration status reports whether this policy is set and hides its value.

```json
{
  "version": 1,
  "maxScanAgeMs": 86400000,
  "maxVolumeAgeMs": 3600000,
  "sources": {
    "example-source": {
      "growthBytes": 100000000,
      "requiredIndependentCopies": 1,
      "retentionDays": 30,
      "failureDomain": "example-primary",
      "allowedVolumeIds": ["example-host:example-disk"]
    }
  },
  "volumes": {
    "example-host:example-disk": {
      "reserveBytes": 200000000,
      "failureDomain": "example-secondary"
    }
  }
}
```

All numeric inputs are nonnegative safe integers, including explicit zero.
`requiredIndependentCopies` excludes the original source; zero explicitly
requires no independent copy and still certifies no backup coverage.
`retentionDays` is the declared retention requirement; no retention is inferred
when it is absent. `growthBytes` is the explicitly chosen growth allowance for
this comparison, not a predicted rate or a hidden planning horizon.
`reserveBytes` is free space to leave on the destination, not a percentage.
Age equal to the configured maximum is acceptable by policy. These declarations
do not certify the measurements or the physical failure domains.

- `capacity` compares a sufficiently fresh volume with its configured reserve.
  `below_reserve` advises reviewing the exact `deficitBytes`; `reserve_met`
  indicates no capacity change on this criterion alone. Missing or stale
  measurements withhold the conclusion and name the input to verify.
- `copyCoverage` advises verifying independent-copy receipts, restoration and
  retention evidence against the configured requirement. This inventory has no
  backup-receipt consumer: even full observed hash coverage leaves independent
  backup coverage `unknown`. Missing requirements are also explicit.
- `placement` evaluates only explicitly allowed destinations. A
  `candidate_for_review` advises examining an additional full logical copy
  when the source scan is complete and fresh, the target measurement is fresh,
  declared failure domains differ and `indexedBytes + growthBytes + reserveBytes`
  fits the measured free space. Each candidate carries that arithmetic and both
  observation dates. Same/overlapping source roots, equal declared failure
  domains and insufficient space block the pair. Missing, ambiguous, omitted
  or stale evidence stays unknown. An empty destination list explicitly allows
  no destination. No ranking, joint allocation, deduplication or compression
  savings are inferred. Destination access and restorable backup coverage still
  need verification before any decision to copy.

The policy is limited to 65,536 characters, 32 source rules, 64 volume rules and
64 allowed destinations per source. Advice returns at most 64 capacity rows,
32 copy rows and 64 placement rows in source/configuration order, with exact
omitted-pair counts; this order is not a priority. Core's existing
`storage_summary` projects 8 sources, 8 volumes and at most 64 advice pairs,
removing volume IDs, mount paths and configured failure-domain names. It carries
the reasons, missing inputs, arithmetic, dates and omitted count. Older Data
without advice keeps the existing observation view.
An unmeasured configured destination retains its diagnostic with `volume: null`,
without its private ID. Known volumes beyond Core's eight-volume projection
remain omitted and counted.

Advice is conditional and `executionAuthorized` remains false. The original
unreserved placement matrix and its withheld definitive recommendation remain
separate observations. Reading advice never scans, copies, moves, deletes,
changes a mount or grants cleanup permission.

A scan target is an IPv4 address or an IPv4 CIDR from `/16` to `/32`; Data
refuses anything else, and the network collector checks a queued target again
before it runs `nmap` (its own `SCAN_CIDR` may be wider). Posted scan results
keep only devices with an IPv4 `ip`, an empty or well-formed `mac` and text
`hostname`/`vendor`; the response counts the others in `rejected`. nmap XML
that does not parse is refused with HTTP 400 and changes no device. With
`pruneMissing`, a result without any valid device marks nothing offline and
says so in `pruneSkipped`. The collector gives up on a Data request after
`NETWORK_AGENT_HTTP_TIMEOUT_MS` (default 15000).

### Network identity, coverage and history

Data matches MACs case-insensitively across colon and hyphen spellings.
New MACs use uppercase with colons. An existing row keeps its original
spelling, ID, first sighting, owner fields, hardware and extensions. Multiple
existing rows matching one MAC are flagged for review and kept separately.
A MAC-less report cannot take over a MAC's alias. Use a record ID for edits.

Each row retains sightings per collector. The top-level scanSource remains
the most recent reporter for older clients. A successful scheduled sweep
carries sweepStartedAt (Unix milliseconds) and the collector's IPv4 CIDR.
Data ignores a repeated or older sweep from the same collector. Keep collector
clocks synchronized and configure distinct stable scanner IDs. A single Data
process serializes ingests per database. Do not run multiple ingestion writers.

Set NETWORK_AGENT_PRUNE=true on a collector to count missing devices. A
departure requires two consecutive eligible misses from the same collector
and no fresh positive sighting elsewhere. An address visibly reassigned to
another MAC retires that source's old claim immediately. A full sweep needs
a nonempty, valid, unambiguous report within the declared CIDR. Native XML
must also show successful completion and matching address and live-host
counts. Empty, rejected, manual and unversioned results never count as misses.
A partial read can still contribute positive evidence. A silent collector
does not generate mass departures. The existing observation windows still
age the last sighting. The API distinguishes online from confirmed for alerts.

GET /api/v1/network/devices/:id/history uses the retained Mongo record ID.
Core relays it at /api/data-toolbox/network/devices/:id/history. Optional
limit is 1–200 (default 50). Pass the returned next ID as before to continue
from newest to oldest. The network_device_history collection has no TTL.
The matching activity entries use the ordinary activity retention window.
Data commits pending transitions on the device before writing history. A
later nonempty ingest retries interrupted history writes by immutable ID.
History starts when observations arrive. No earlier events are invented.

GET /api/v1/network/changes merges first inventory records and retained
transitions in descending time order. Supply since (inclusive Unix milliseconds),
limit (1–20, default 10) and the returned next token as before, keeping since
fixed. Two bounded indexed reads use time, ID and record kind to break ties.
A first record can coincide with an IP reassignment or identity conflict.
For legacy records the original source and address can be unknown. Do not use
the latest sighting to fill them in. GET /api/v1/network/agents includes
onlineTtlMs for comparing each lastScanAt independently of the heartbeat.

Before rollout, take and verify a private database backup. Deploy Data first,
then the native collectors and Core. Existing rows are adapted on observation.
No rewrite, deletion or index replacement is needed for this change. Keep
network_device_history and network_sweep_state in backups. Before rolling
back, pause ingestion and check pendingNetworkEvents. Preserve both new
collections and the device fields even when running the previous version.

A finished scan removes the index rows it did not see, one root at a time. A
root where the scan indexed no file keeps its rows and the scan ends `partial`
with the reason in `last_error`: an unmounted or emptied mountpoint walks as a
clean, empty directory and must not erase the inventory and its hashes. The
in-container scanner also keeps existing rows when a directory could not be read
or a batch failed. A root that was really emptied keeps its last rows until a
scan indexes at least one file there.

Two scans never run on overlapping roots, since the first to finish would remove
the rows the other one stamped. `POST /storage/scan` answers 409 with the id of
the scan already queued or running there. `POST /storage/agent-scans` returns
that scan's id with `coalesced: true` when it is an external scan of the same
source, so a nightly job waits on it, and 409 when an in-container scan holds
the root. An external scan ends `failed`, with the reason in `last_error` and
no index row removed, after 10 minutes running without a collector heartbeat or
batch, or 6 hours queued without a claim; this is checked at startup, each
time scans are requested, claimed, listed or read, and every minute by the
activity watch described below. A finished external scan is
not reopened: a late batch or completion gets 409. A batch is accepted only for
a running external scan; entries outside its roots and malformed `sha256`
values are dropped and counted in `counts.rejected` and `counts.hashes_rejected`.
`POST /storage/scan` takes `batch_size` from 1 to 10000 and extension lists of
at most 200 strings. `POST /storage/stop/:scan_id` stops an in-container scan
only: a scan run by a native collector has no stop and ends on its own.
`GET /storage/scans` sorts by start date, newest first, so a queued scan, which
has none yet, comes after every other; read it by id. `GET /storage/files/tree`
returns the folders that hold files directly, largest first, each with the
count and size of its own files only, and says `truncated` when it reached its
`limit` (at most 2 000). `GET /storage/files/duplicates` returns the largest
groups only and has no offset; its `summary` describes the groups returned, the
totals of the index are in `GET /storage/summary`.

GPU telemetry lives under `/api/v1/hardware`. The native `gpu-agent` collector
posts one cycle per interval to `POST /samples` (and `POST /collector/heartbeat`
at start), unauthenticated like the network and storage collectors because Data
publishes only on loopback. `GET /latest` returns one snapshot per GPU host with
its collector, `ollamaUrl`, last error, consecutive failures, `ageMs` and
`freshness` (`fresh`, `stale` after three collector intervals with a 90 s floor,
or `no_data`); a failing host keeps its last GPUs and sample time. A host whose
Ollama service the collector reads also carries `ollamaEnvironment`: the latest
observation of its allowlisted Ollama server settings, with its own
`observedAt` (see `docs/OPERATIONS.md`). Each snapshot also carries `system`,
the host's latest processor, memory and uptime reading (`cpuPct`, `cores`,
`load1`/`load5`/`load15`, `memoryTotalMiB`, `memoryAvailableMiB`,
`swapTotalMiB`, `swapUsedMiB`, `uptimeSec`, unknown values null) with its own
`sampledAt`, or `{ ok: false, error }` when that reading failed; it keeps no
history. `GET /history`
returns bounded per-GPU samples (`hostId`, optional `gpuIndex`, `from`, `to`,
`limit` up to 2 000). History expires through a TTL index,
`DATA_HARDWARE_HISTORY_TTL_DAYS` (default 7, at most 90); a changed value is
applied to the existing index at startup. `GET /collectors` lists heartbeats.
`GET /occupancy` aggregates the history per physical GPU (collector host and
GPU UUID, or index when no UUID was read) over `from`/`to` (default the last
24 h, at most 90 days), optionally for one `hostId`, with `busyAtPct` (default
10) as the busy threshold. Each sample stands for the time since that GPU's
previous sample, up to 1.5 collector intervals, else for one interval; what no
sample covers is `missingMs`, and `coverage` is the observed share of the
window. Per GPU it returns `samples`, the first and last sample times, `busy`
(time at or above the threshold and its share of the time utilization was
read), time-weighted mean and p50/p95 utilization, VRAM used p50/p95/max and
total, mean/p95/max power and the limit, and `throttled` time (power cap,
thermal, hardware slowdown) with its share of the time throttle reasons were
read. The power cap counts only while the GPU is busy: the driver also raises
that flag on a card at rest, where it limits nothing. A GPU the host last reported with no sample in the window has coverage 0.

`DATA_COLLECTOR_PLACEMENT_JSON` may provide the Toolbox's operator display map:
`{"network":{},"storage":{}}`, with rows keyed by configured collector ID and
`host`, `supervisor`, `runtime`, `cadence` text. Without it, registrations and
observed health remain visible, but configured supervisor placement is unknown.

`npm test` runs existing unit tests and actual Mongo index tests in a disposable
database using the shared test launcher. It cannot use a production URI. Native
collector, real filesystem, scheduler and live-data acceptance remain separate.

## Reports

Reports of the file inventory live under `/api/v1/exports`. `POST /generate`
takes `{ type, format }` (`full`, `summary`, `media`, `large`, `stats`; `json`
or `csv`, `full` in JSON only) and answers `202` at once with the report's
`filename` and `status: "running"`: a full report sorts every indexed file
without an index, so its duration grows with the inventory and no request waits
for it. At most two reports are generated at a time; a third request gets `429`.
`GET /` returns `{ reports, totalSize, limits }`, newest first, each report with
`filename`, `type`, `format`, `status` (`running`, `ready` or `failed`), `size`,
`sizeFormatted`, `createdAt`, `requestedAt`, `recordCount`, `skippedCount` and
`error`. `GET /:filename/download` streams a `ready` report as an attachment
(`application/json` or `text/csv`), and `DELETE /:filename` removes one, or
clears a failed generation from the list. Both accept only a name the exporter
creates (`export_<type>_<date>_<time>_<6 hex>.<format>`): anything else is
refused with `400`, a symbolic link is never followed, and other files in the
directory are neither listed nor touched. The Toolbox relays the list, the
generation, the deletion and the download; its download relay pipes the file
to the browser as Data sends it, so a large report is never held in Core's
memory.

Reports are written to `DATA_EXPORT_DIR`. In Compose that is `/data/exports`,
the mount point of the `${project}_canonical_data_exports` named volume, so
reports survive a recreated container; a native run defaults to `exports`
beside the service code. A report is written as `<name>.part` and takes its name
only when complete, so a listed report is never partial; a failed generation
leaves no file, and a `.part` file left by a crash is removed by the next list
or generation. The store keeps at most 20 reports and 1 GiB: when a new report
brings it over either bound, the oldest are removed, never the new one. The
state of running and failed generations is kept in memory: a restart ends a
running generation and forgets it.

## IoT devices and sensor history

Data keeps a registry of the devices that speak on the MQTT broker and a
sampled history of their readings, under `/api/v1/iot`. Devices publish as fast
as they like; Data does not store every reading.

```mermaid
flowchart LR
  D[Device] -->|every few seconds| B[MQTT broker]
  B --> M[Minute being built<br/>memory]
  M -->|when the minute ends| MB[(iot_minute_buckets<br/>kept 90 days)]
  MB -->|closed hours| HB[(iot_hour_buckets<br/>kept without limit)]
  B --> R[(iot_devices<br/>registry)]
```

### Topics consumed

Ingestion listens on the MQTT monitor's broker connection (no third
connection): it starts when `MQTT_BROKER_URL` is set, with or without
`DATA_BACKGROUND_JOBS_ENABLED`, and never in a test process. No list of
measures or devices is configured; a new one appears by publishing.

| Topic | Payload | Effect |
|---|---|---|
| `sensors/<device>/<measure>` | a plain number (`27.2`, `-73`) | one reading: aggregated into the minute, latest value, live ring, "last seen" |
| `sensors/<device>/availability` | `online` or `offline` | availability of the device, recorded when it changes; `online` published live also refreshes "last seen" |
| `esp32/alive/<device>`, `esp32/data/<device>` | legacy JSON, up to 8 KiB | "last seen" plus recognized finite numeric telemetry |
| `esp32/register`, `esp32/config` | the device id | "last seen"; `register` sets `registeredAt` |
| `homeassistant/device/<device>/config` | Home Assistant device discovery JSON | optional: maker, model, versions, and the name, unit and device class of each component whose `state_topic` is `sensors/<device>/<measure>` |

Legacy bundles accept known numeric keys at the root or in `payload`.
`wifi`, `CPUtemp`/`cpu_temp_c`, `battery`, `airHumid` and
`tempBM_280`/`bmx_temp_c` normalize to `wifi_rssi`, `cpu_temperature`,
`battery_voltage`, `humidity` and `temperature`. CPU frequency, heap, DHT
temperature, pressure, altitude, gas, light and soil fields are also recognized.
Canonical keys win over aliases. Strings, configuration and device clock fields
are ignored; an explicit `sender` must match the topic's device. Malformed,
oversized or mismatched bundles count as `legacy_payload` refusals.

For each measure-minute, sensor-topic readings take precedence over data
bundles, which take precedence over heartbeat bundles. Only one source's
samples enter history, so a device publishing all formats does not inflate
sample counts. A bundle-only device gets both live readings and history.
Latest values and live rings prefer the same sources while fresh (60 seconds);
switching sources clears that measure's ring to avoid mixing duplicates.
All measurements use reception time. Retained bundles are ignored.
Retained messages are the broker's memory, not the device speaking: a retained
availability sets the state, a retained reading is refused, and neither
refreshes "last seen".

Refused and counted in `GET /status` (`readings.refusedByReason`), never
stored: a payload that is not a finite decimal number of at most 32 bytes
(`not_numeric`: no JSON, `NaN`, hexadecimal or text), a topic over 200 bytes
(`topic_too_long`) or without exactly three levels (`topic_shape`), a device
name outside `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` (`device_name`) or a measure
name outside `[A-Za-z0-9][A-Za-z0-9_-]{0,47}` (`measure_name`), a 101st device
(`device_limit`), a 33rd measure on one device (`measure_limit`), an
availability other than `online`/`offline` (`availability_value`), a retained
reading (`retained_reading`), and a discovery payload over 32 KiB, not a JSON
object, or describing nothing (`discovery_payload`).

### What is stored, and for how long

| Collection | One document per | Kept |
|---|---|---|
| `iot_minute_buckets` | device, measure and minute | 90 days (TTL on `ts`) |
| `iot_hour_buckets` | device, measure and hour | without limit |
| `iot_devices` | device (`_id` = device id) | until removed by hand |
| `iot_state` | the rollup position (`rollup`) and the backfill state (`backfill_livedata_sensors`) | — |

Both bucket collections have a unique index on `{ device, measure, ts }`.
Heartbeats are never stored. The last 60 readings of each measure are kept in
memory only, for `GET /devices/:id/live`.

A bucket holds `device`, `measure`, `ts` (the start of its minute or hour,
UTC) and:

| Field | Meaning |
|---|---|
| `count` | number of readings |
| `min`, `max` | the true extremes: a real peak stays visible |
| `mean` | arithmetic mean, rounded to 6 decimals |
| `median` | the central value: a stray glitch does not move it |
| `first`, `last` | times of the first and last reading |
| `parts` (minute) | number of writes the bucket was made of: 1, or more after a late reading or a restart inside the minute |
| `minutes` (hour) | number of minute buckets the hour was made from |
| `partial` (hour) | `true` when the hour was built from an incomplete set of minutes (see below) |

Readings are stamped with Data's clock at reception; a device's own clock is
not used. A minute is written five seconds after it ends, and the open minute
at orderly shutdown. A crash can lose the open minute and pending retries. Readings may arrive in
any order inside their minute. A reading whose time is more than two minutes
old is refused (`late`); one for a minute already written is merged into the
stored bucket: `count`, `min`, `max`, `mean`, `first` and `last` merge exactly,
and since the earlier readings are gone, the `median` kept is that of the part
with more readings. The same merge joins the part written at shutdown with the
rest of that minute after a restart. Beyond 600 readings in one minute the
median is taken on the first 600; the other fields stay exact. A minute bucket
whose write fails is kept in memory and retried at the next tick (at most
20,000 buckets). Each contribution keeps its identity across retries. A
committed prefix is acknowledged before the next batch. Retrying a partial
batch or a lost acknowledgement does not increment the same contribution
twice. Late retried writes can reopen the affected hourly rollup.

Every five minutes, and at startup, the rollup writes the hour buckets of
every hour that has been closed for five minutes. An hour bucket is derived
from that hour's minute buckets: `count` is their sum, `min`/`max` the true
extremes, `mean` is weighted by `count`, and **`median` is the median of the
minute medians**, not the median of the raw readings, which are no longer
there. The rollup replaces what it wrote, so running it again changes nothing;
it resumes from its stored position, skips stretches without data, and catches
up after any downtime shorter than the minute retention. An hour within two
days of leaving the minute tier may already have lost minutes to the TTL: it
never replaces a stored hour bucket and, if none exists, is written with
`partial: true`.

### Devices

A device document holds its id, `firstSeenAt`, `lastSeenAt` (the last message
the device itself sent on any topic above), `availability` (`online`,
`offline` or `unknown`, with `since`), `registeredAt`, `discoveryAt`, `info`
from discovery, its measures (`key`, `name`, `unit`, `deviceClass`, `source`,
latest `value` and `at`), and the owner's `displayName`, `location` and
`notes`. Without discovery a measure gets a name from its key and a default
unit by name: `temperature` and `cpu_temperature` °C, `pressure` hPa,
`altitude` m, `humidity` %, `battery_voltage` V, `wifi_rssi` dBm; any other
measure has no unit. "Last seen" and latest values are written to MongoDB once
a minute; a new device, a change of availability, discovery or staleness
within five seconds.

`status` is what a page should show:

| `status` | When |
|---|---|
| `online` | availability is `online` and the device spoke in the last 5 minutes |
| `offline` | availability is `offline` (the broker published the device's last-will) |
| `stale` | availability is not `offline`, but the device has been silent for more than 5 minutes (heartbeats stopped while the broker still holds `online`) |
| `unknown` | the device speaks but never published an availability |

Silence is counted from the later of the device's last message and the moment
Data's broker connection came up, and is not judged while that connection is
down, so a restart of Data or of the broker is not a silence. A device stays
`offline` until it publishes `online` again, even if other messages arrive.

### API

All routes answer `{ status: "success", ok: true, data }`, or `{ status:
"error", ok: false, message, error }` with 400 (invalid request), 404 (unknown
device), 503 (no database, or no broker link for a command) or 504.

`GET /api/v1/iot/status` — `data`:

```json
{
  "consumer": { "running": true, "configured": true, "connected": true, "broker": "host:1883", "connection": "mqtt-monitor", "startedAt": "ISO" },
  "devices": { "tracked": 1, "limit": 100, "measuresPerDeviceLimit": 32, "online": 1, "offline": 0, "stale": 0, "unknown": 0 },
  "messages": { "received": 1200, "heartbeats": 600 },
  "readings": { "accepted": 600, "refused": 0, "refusedByReason": {}, "lastAt": "ISO" },
  "buckets": { "written": 60, "open": 6, "pendingRetry": 0, "dropped": 0, "lastWriteAt": "ISO", "lastError": null },
  "rollup": { "through": "ISO", "lastRunAt": "ISO", "lastHours": 1, "lastBuckets": 6, "more": false },
  "backfill": { "state": "done", "points": 40000, "buckets": 3400, "skipped": 0, "removed": 40000, "startedAt": "ISO", "finishedAt": "ISO" },
  "settings": { "minuteRetentionDays": 90, "staleAfterSeconds": 300, "liveRingSize": 60 }
}
```

Counters start at zero with each start of Data. `rollup` and `backfill` are
`null` until they have run; `rollup.through` is the start of the first hour
not rolled up yet.

`GET /api/v1/iot/devices` — `data: { devices: [device], count }`, sorted by id.
`GET /api/v1/iot/devices/:id` — `data: device`:

```json
{
  "id": "SENSOR_01", "displayName": null, "location": null, "notes": null,
  "status": "online",
  "availability": { "state": "online", "since": "ISO" },
  "staleSince": null,
  "firstSeenAt": "ISO", "lastSeenAt": "ISO", "lastSeenAgeMs": 420,
  "registeredAt": null, "discoveryAt": "ISO",
  "info": { "name": "SENSOR_01", "manufacturer": "Maker", "model": "Sensor node", "swVersion": null, "hwVersion": null, "origin": "Firmware" },
  "measures": [
    { "key": "temperature", "name": "Temperature", "unit": "°C", "deviceClass": "temperature", "source": "discovery",
      "firstSeenAt": "ISO", "value": 27.2, "at": "ISO", "ageMs": 1200 }
  ]
}
```

`source` is `discovery` or `default`. A measure announced by discovery and
not read yet has `value`, `at` and `ageMs` null. Ages are computed at the time
of the request.

`PATCH /api/v1/iot/devices/:id` — body with one or more of `displayName` (at
most 80 characters), `location` (80) and `notes` (1,000); each is a string, or
`null` or an empty string to clear it. Any other field is refused with 400.
Returns the device.

`GET /api/v1/iot/devices/:id/history` — query:

| Parameter | Value | Default |
|---|---|---|
| `measure` | one measure or several separated by commas (`temperature,pressure`), at most 12, each known for the device | every measure of the device (400 when it has more than 12) |
| `from`, `to` | ISO 8601 or epoch milliseconds; `from` is inclusive and moved back to the start of its bucket, `to` is exclusive | `to` = now, `from` = `to` − 24 h |
| `resolution` | `auto`, `minute`, `5min`, `30min`, `hour`, `2hour`, `day` | `auto` |

`auto` picks the smallest bucket that keeps each measure at 1,500 points or
fewer: `minute` up to 25 hours, `5min` up to about 5 days, `30min` up to about
31 days, `hour` up to about 62 days, `2hour` up to 125 days, `day` beyond.
`minute`, `5min` and `30min` are computed from the minute tier and so reach
back 90 days; for a range starting earlier, `auto` chooses among `hour`,
`2hour` and `day`. `hour` and above come from the hour tier; hours of the last
48 hours that the rollup has not written yet are derived on the fly from
minute buckets, and a point containing an hour still open carries `partial:
true`. A larger bucket combines stored buckets exactly like the rollup (sum of
`count`, true `min`/`max`, weighted `mean`, median of the stored medians).
Buckets are aligned on UTC. A request for more than 5,000 points per measure
is refused with 400. `data`:

```json
{
  "device": "SENSOR_01", "from": "ISO", "to": "ISO",
  "resolution": "auto", "bucket": "5min", "bucketSeconds": 300, "source": "minute",
  "measures": {
    "temperature": { "name": "Temperature", "unit": "°C", "points": [
      { "ts": "ISO", "count": 60, "min": 26.9, "max": 27.4, "mean": 27.18, "median": 27.2,
        "first": "ISO", "last": "ISO", "buckets": 5 }
    ] }
  }
}
```

`bucket` is the size used, `source` the tier read (`minute` or `hour`),
`buckets` the number of stored buckets of that tier a point combines. Points
are oldest first; a span without readings has no point; every asked measure is
present, with an empty list when it has no data. The minute still being built
is not in history: use `/live` for it.

`GET /api/v1/iot/devices/:id/live` — optional `measure` (as above, default
all). The last readings held in memory, at most 60 per measure, oldest first;
empty after a restart of Data. `data`:

```json
{ "device": "SENSOR_01", "status": "online", "ringSize": 60,
  "measures": { "temperature": { "name": "Temperature", "unit": "°C", "points": [ { "ts": "ISO", "value": 27.2 } ] } } }
```

`POST /api/v1/iot/devices/:id/commands` — body `{ "command": "io_on" | "io_off"
| "reboot", "gpio": 0–48 }`; `gpio` is a required integer for `io_on` and
`io_off`, and refused for `reboot`, as is any other field. It publishes
`esp32/<device>/io/on` or `esp32/<device>/io/off` with the GPIO number as
payload, or `esp32/<device>/reboot` with an empty payload, through the MQTT
monitor's publish: QoS 0, not retained, never queued. 400 for an invalid body,
404 for a device the registry does not hold, 503 when the broker is not
configured or not connected, 504 when the write is not confirmed within 5 s.
Each valid command adds `iot.command_sent` or `iot.command_failed` to the
activity log. `data`:

```json
{ "device": "SENSOR_01", "deviceStatus": "online", "command": "io_on", "gpio": 5,
  "topic": "esp32/SENSOR_01/io/on", "qos": 0, "retain": false, "publishedAt": "ISO" }
```

A published command is not a confirmed action: the device answers nothing,
only switches a GPIO configured as a digital output, and an offline device
never receives it. Like the MQTT routes, these have no login of their own.

### Profiles and daily output timers

Data owns versioned profiles, device assignments and publication receipts. The
firmware owns execution of daily timers; Data has no output scheduler. Core
relays the bounded HTTP routes and shows desired settings separately from the
latest firmware report. Existing devices are not enrolled automatically.

The wire contract below is shared with iYak32. All control publications are
QoS 0 and **not retained**. A disconnected broker refuses immediately, with no
queue or reconnect retry. Saving a profile, assignment or timer sends nothing.
Editing a profile never changes an assignment: assignments freeze its version.

| Topic | Sender → receiver | Payload and behavior |
|---|---|---|
| `esp32/config` | device → Data | device ID alone, not JSON; Data answers only an explicitly enrolled assignment, once per reported boot, with fresh version-1 state and an online device; firmware requests only when its local `isConfigFromServer` flag is enabled; retained requests are ignored |
| `esp32/<device>/configIOs` | Data → device | legacy JSON array `[{io, mode, lbl, isA, name}]`; validate the whole patch before saving/applying; preserve unrelated local pins and polarity; `io` integer 0–48, `mode` IN/OUT/INPULL/INPULLD, `isA` boolean; firmware refuses unavailable or incompatible GPIOs |
| `esp32/<device>/io/sunrise` | Data → device | `GPIO:HH:mm:ss`, daily start, in the device's configured local timezone |
| `esp32/<device>/io/nightfall` | Data → device | `GPIO:HH:mm:ss`, daily stop; both start/stop messages must arrive within 20 seconds for that GPIO, in either order; incomplete pairs expire without changing the saved schedule |
| `esp32/<device>/io/timer/disable` | Data → device | decimal GPIO; persist cancellation and turn the timed output OFF; no deferred action |
| `esp32/<device>/state` | device → Data | version-1 report below, at connection, after configuration/timer changes, and periodically; reports are not retained and never treated as numeric sensor readings |

A profile has a name of at most 64 characters and at most 32 unique pins.
`lbl` and `name` are strings of at most 64 characters (empty is allowed);
analog pins must use IN. The sorted JSON array is at most 3,800 UTF-8 bytes.
A legacy patch may omit unrelated pins; the report describes the full effective
configuration. Firmware must own label/name strings after parsing.

A device report is at most 8 KiB. It contains exactly these fields:

```json
{
  "version": 1, "bootId": "abcdef01", "serial": 1,
  "config": [{"io": 15, "mode": "OUT", "lbl": "D15", "isA": false, "name": "Lamp"}],
  "timers": [{"io": 15, "tStart": "23:00:00", "tStop": "06:00:00", "enabled": true, "nextStart": "2026-01-02T04:00:00Z"}],
  "outputs": [{"io": 15, "active": false, "available": true, "inverted": false}],
  "clockValid": true, "timezone": "UTC-0500", "localTime": "2026-01-01 07:00:00", "lastError": null
}
```

`bootId` is a fresh 8–32 hexadecimal character identity for each device boot.
`serial` is a monotonically increasing non-negative integer within that boot.
`config` retains the five historical fields; `outputs` separately reports the
logical ON/OFF state, availability and polarity of configured digital outputs.
`lastError` is null or a bounded 180-character refusal reason. A report is fresh
for 60 seconds. Old serials and retained reports cannot acknowledge an action.
`nextStart` is the next daily start as UTC ISO seconds, or null when disabled,
clock-invalid or unavailable; the page also shows the device's local timezone.

Timers keep the `{io,tStart,tStop}` shape, adding an explicit `enabled` boolean.
Times are daily wall-clock times, not calendar dates; equal start/stop is refused.
Start after stop crosses midnight. The firmware persists complete schedules
before acknowledging them. A new or changed schedule waits for its next start;
restoring a schedule after reboot keeps its output OFF until the next start,
even if boot occurs inside an active interval. An invalid clock never activates
an output; a running device can continue its clock and saved timers without
MQTT. Power loss without a valid time source cannot establish the current hour.
An unavailable/reconfigured GPIO cannot execute a timer. Default form values
06:00:00 and 23:59:59 do not activate anything by themselves.

Daily starts respect the firmware's native global automation pause and the
selected output's manual priority. The native GPIO lock covers both the gate
and the logical write; a missing pause setting is paused, matching local
automation defaults. A blocked start is consumed once: releasing pause or
letting manual priority expire never replays it within that interval. The next
daily start may run normally. These gates do not suppress the independent
daily OFF, explicit timer cancellation or ordinary manual commands. Firmware
reports a skipped start through the existing `lastError` field; the wire schema
and publication/acknowledgment meanings are unchanged. Pause and manual
priority are configured on the device, not by saving a timer in Data.

HTTP under `/api/v1/iot` (Core exposes the same suffix under
`/api/data-toolbox/iot`):

| Method and suffix | Body / result |
|---|---|
| GET `/profiles` | bounded profiles list: ID (name), revision, config, updatedAt |
| PUT `/profiles/:name` | `{revision,config}`; revision 0 creates, existing saves compare the current revision; conflict 409 |
| GET `/devices/:id/controls` | desired profile snapshot and timers, revision, restoreOnBoot, latest observed report and its freshness, current/last operation |
| PUT `/devices/:id/profile` | `{revision,profileName,profileRevision}`; null name unassigns; resets automatic boot replies; sends nothing |
| PUT `/devices/:id/timers/:io` | `{revision,io,tStart,tStop,enabled}`; stores one daily schedule per output; sends nothing |
| POST `/devices/:id/profile/apply` | `{requestId,revision,restoreOnBoot}`; UUID identifies this exact attempt; successful publication can explicitly enroll future boot replies |
| POST `/devices/:id/timers/:io/apply` | `{requestId,revision}`; sends the saved pair, or one disable message |
| POST `/devices/:id/operations/:requestId/resolve` | `{observedBootId,observedSerial}`; explicitly reconciles the current attempt against the latest fresh report after the staging/publication window; sends nothing |

Applications require an online device, a connected broker and fresh version-1
firmware state. Timer activation also requires a reported available output.
The persistent per-device fence stores the complete attempt before receipt insertion or publication. An interrupted receipt insertion keeps that identity available for explicit reconciliation; a running publication cannot be reconciled concurrently. The original
UUID recovers the same receipt after a lost HTTP response and never republishes;
using it for different intent is refused. No new application or settings edit
can replace an unresolved attempt. Publication is `published`, a refused send is
`not_sent`, a timed-out/partial publication is `uncertain`. Only a later firmware
report matching the target establishes `acknowledged` (configuration applied,
not physical relay/motor acceptance). An incomplete timer pair can remain
uncertain; reconciliation needs a fresh report received at least 25 seconds
after dispatch and a 30-second elapsed window before releasing its fence.

Collections: `iot_profiles`, `iot_controls`, `iot_control_operations`, each with
its native unique `_id`. Application receipts and unresolved fences survive
Data restarts. Only synthetic fixtures qualify automatic tests; deployment
and a separately authorized physical-device trial are separate acceptance.

The browser journey uses actual Toolbox assets, Core relays, Data HTTP routes
and disposable Mongo with a synthetic device. Run `npm run test:iot:browser`
in Core with Playwright available in `NODE_PATH` and `IOT_REPORT_DIR` outside
the checkout. It checks desktop/mobile layout, preview/confirmation, canceled
and expired actions, CAS conflicts, disconnection and a lost HTTP reply.

### Backfill of the former raw points

Data converts any remaining raw `livedata_points` sensor messages (`feedId: "sensors"` without `latest: true`) into minute
buckets, one hour of points at a time, oldest first, and deletes each hour
once its buckets are written. A minute that already has a bucket is left as it
is, so the conversion can be interrupted and resumed at the next start without
damage; the rollup then redoes the hours concerned. Points that are not a
numeric `sensors/<device>/<measure>` reading are counted as `skipped` and
deleted. When no raw point is left the state becomes `done` and the conversion
never runs again; `GET /status` shows its counters. Devices found this way are
added to the registry without a "first seen" event.

There is no environment variable for the IoT store: it follows
`MQTT_BROKER_URL`, `MQTT_USERNAME` and `MQTT_PASSWORD`.

## Activity log

Data records what it does and notices in `appevents`, kept 30 days.
`GET /api/v1/events` returns `{ events, pagination, filters }`, newest first;
each event has `id`, `type`, `severity` (`info`, `warning`, `error`), `message`
(one English sentence, at most 300 characters), `meta` (a small structure, at
most 4 KiB, never file contents) and `at`. Filters: `type` (a type or the
beginning of one, such as `storage` or `storage.scan_`), `severity`, `since`,
`until` (ISO dates or epoch milliseconds), `page` (at most 500) and `limit`
(default 50, at most 200); an invalid filter gets `400`. `GET
/api/v1/events/stream` pushes the same events as server-sent events, with the
same `type` and `severity` filters. `POST /api/v1/events` lets a trusted caller
add an event of its own: `{ message, type, severity, meta }`, where `type` is
`external.<name>` (default `external.note`); Data's own types, an unknown
field, a message over 300 characters or a `meta` over 4 KiB are refused.

| Type | Recorded when | Severity |
|---|---|---|
| `storage.scan_queued` | a scan is queued for a native collector (not when a request joins a scan already queued) | info |
| `storage.scan_started` | a collector claims a queued scan, or `POST /storage/scan` starts one in the container | info |
| `storage.scan_finished` | a scan ends; `meta.outcome` is `complete`, `partial`, `failed` or `stopped`, with `meta.reason` and the headline `meta.counts` | info, warning (`partial`, `stopped`), error (`failed`) |
| `storage.scan_expired` | the reaper fails an external scan: no collector heartbeat for 10 minutes, or no claim for 6 hours | error |
| `collector.first_seen` | a storage, network or GPU collector creates its registry row (`meta.kind`, `meta.collectorId`) | info |
| `collector.silent` | a collector that was reporting has not reported for 5 minutes (or three of its intervals when that is longer) | warning |
| `collector.back` | a collector reported silent reports again | info |
| `gpu.host_stale` | a GPU host that was sampled has had no successful sample for 5 minutes; `meta.lastError` says why when the collector reported an error | warning |
| `gpu.host_recovered` | a stale GPU host is sampled again | info |
| `network.device_ip_changed` | a stable MAC moves to a different IP, with previousIp | info |
| `network.ip_reassigned` | a known address has a new MAC owner, with previousMac | info |
| `network.device_offline` | a confirmed departure or address reassignment leaves no fresh observer | info |
| `network.device_returned` | an offline identity is seen again | info |
| `network.device_identity_conflict` | contradictory sightings or ambiguous historical identities need review | warning |
| `network.device_first_seen` | a sweep inserts a device the inventory did not hold (`meta.ip`, `meta.mac`, `meta.vendor`, `meta.hostname`); more than 25 new devices in one sweep make one summary event with `meta.count` | info |
| `janitor.run_finished` | a janitor profile run ends; `meta.status` is `complete` or `failed` | info, error |
| `livedata.feed_failing` | a live feed fails three runs in a row (one run for a feed fetched less often than every 5 minutes) | warning |
| `livedata.feed_recovered` | a failing feed fetches again | info |
| `mqtt.monitor_disconnected` | the MQTT monitor loses, or cannot open, its broker connection | warning |
| `mqtt.monitor_connected` | the MQTT monitor connects again after a disconnection | info |
| `iot.device_first_seen` | a device speaks on the broker for the first time (`meta.deviceId`); a device found only by the backfill of old points is not announced | info |
| `iot.device_online` | a device publishes `online` on its availability topic | info |
| `iot.device_offline` | the broker publishes `offline` for a device (its last-will); `meta.learnedFromRetained` is true when Data learned it from the retained message at connection | warning |
| `iot.device_stale` | a device not reported offline has been silent for 5 minutes | warning |
| `iot.device_recovered` | a stale device speaks again | info |
| `iot.command_sent` | a command was published to a device (`meta.command`, `meta.gpio`, `meta.topic`) | info |
| `iot.profile_saved`, `iot.profile_assigned`, `iot.timer_saved` | desired profile/version assignment or timer saved; no MQTT publication | info |
| `iot.control_published`, `iot.control_acknowledged` | publication receipt, then separately a later matching firmware report (`meta.deviceId`, `requestId`, `kind`, `io`) | info |
| `iot.control_not_sent`, `iot.control_uncertain`, `iot.control_receive_failed` | refused/uncertain publication or failed report/boot-request processing | warning |
| `iot.control_resolved` | explicit reconciliation against a later fresh report, with `meta.outcome`; no new send | info |
| `iot.command_failed` | a valid command could not be published (no broker link, or unconfirmed write) | warning |

Only changes are recorded: a feed that keeps failing, a broker that keeps
refusing or a device seen at every sweep adds nothing. The last state reported
for each collector, GPU host, feed, IoT device and the MQTT monitor is kept in
`activity_state`, so a restart reports nothing twice; "first seen" comes from
the creation of the registry row or device row itself. A collector or host that
was already away when its state was first recorded is not announced. Silence is
the absence of a request, so one check runs every minute from startup, with or
without `DATA_BACKGROUND_JOBS_ENABLED`: it reads Data's own records only, fails
dead external scans, and counts a silence from the later of the last report and
Data's own start, so a restart of Data is not a silence. Writing an event never
fails the operation it describes: an error is logged and the operation goes on.
The scans a janitor profile runs itself are not in the log, nor is a janitor
run that a restart stopped.

## Storage growth trends

When a scan ends `complete`, Data stores one snapshot per scanned root in
`storage_trend_snapshots`: the root's files and bytes, and those of its
folders, read from the directory rollups the scan has just rebuilt. A scan that
ends `partial` (rows kept because the scan indexed nothing under a root, or
folders it could not read), `failed` or `stopped` stores nothing, and neither
does an in-container scan limited to some extensions or whose rollups could not
be rebuilt. There is one snapshot per root and UTC day: a later complete scan
of the same day replaces it. Snapshots are kept 800 days.

A snapshot holds every top-level folder of the root, or the 40 largest by bytes
with the rest summed in one `other` entry. When the root has at most 5
top-level folders, it also holds the 20 largest subfolders of each, the rest
again as `other`. Files that sit directly in the root or in a top-level folder
are a `files` entry, so the entries of a level add up to its total. A folder is
named by its `key`: `Movies`, `Movies/Action`, and `/other`, `/files`,
`Movies//other`, `Movies//files` for the summed entries.

`GET /api/v1/storage/trends?root=&from=&to=&folder=&limit=` returns `roots`
(every root with snapshots, its first and last day and last totals) and, for
`root`, `totals` (one point per snapshot: `day`, `at`, `scanId`, `files`,
`bytes`), `folders` (one series per folder of the newest snapshot in the
window, largest first, at most `limit`: default 12, at most 42) and `growth`
(files and bytes added between the first and last snapshot of the window, and
the 5 folders that grew the most). With `folder`, the series are that folder
and its subfolders, and `growth` is the folder's own. `from` and `to` are dates
(default the last 90 days, at most 800 days); an invalid or oversized parameter
gets `400`. A folder that was inside `other` on some days has no point for
those days, and is counted in `growth` only when the first snapshot listed it.
`scanHistory` gives, apart from the totals, the `files_seen` counter of
completed collector scans of that root found in `nas_scans`, one point per day:
it is what a collector walked, not index rows, and scans kept no byte total, so
it is never merged into `totals` or `growth`.
