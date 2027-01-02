# Ecosystem observations

The owner ecosystem view polls `/api/nerve-center/ecosystem/live` every ten
seconds while visible. Core publishes the same bounded, dated observation to
`read_presentation`. GraphysX binds its reference after rendering. A refresh
can run the configured read-only observer over SSH and query Data inventory.
It starts no model, network scan or scheduler job. Locked family devices
retain the static tour without access to this owner endpoint.

`AGENTX_INSTANCE_ROOT/config/ecosystem-live.json` maps scene IDs to existing
Nerve Center `hosts` or `services`. Version 1 remains supported. Version 2
supports up to 64 nodes, adds `observations: ["logical-check-id"]` and explicit
`unobserved: true`, and requires `observer: {script, config}` with absolute
native paths. Each node uses exactly one mapping kind. Source IDs cannot be
shared between map nodes. Keep actual identities and target definitions private.

The companion `config/ecosystem-observers.json` has `version: 1` and `checks`.
The installed `integrations/ecosystem/observe.py` reads this private manifest via
the existing Operations SSH target (`AGENTX_OPERATIONS_SSH_TARGET`), using strict
host verification. Core hashes its mounted manifest and requires the native
copy and response to match. The observer never reads credential files, follows
HTTP redirects, discovers machines or executes configured shell commands.

Supported checks have a logical `id`, a `kind`, and these typed fields:

| Kind | Fields | Meaning |
| --- | --- | --- |
| `docker` | `targets` (container names) | Running state and optional native health check; partial failures remain unknown/degraded |
| `systemd` | `scope` (`user`/`system`), `targets` (`.service` units) | Loaded, active and running process; an exited oneshot is not a running agent |
| `http` | `url` (literal private/loopback IP, no credentials or query) | Interface response only; redirects/auth challenges attest reachability, not functional acceptance |
| `prometheus` | `metric`, `labels`, `source` | Existing local Prometheus only: `up` for `host_collector`/`monitoring_collector`, or `node_zfs_zpool_state` with `state=online` for `storage_health` |
| `network` | `deviceId` (stable Data identity) | Existing Data inventory presence; never initiates a scan or identifies a machine by DHCP address |

For example, a synthetic private check can be
`{"id":"media-service","kind":"docker","targets":["example-media"]}`.
The observer config is limited to 64 checks and 32 KiB; process groups to eight
targets. Native transport and source reads have bounded deadlines and buffers.
Read failures affect only their source group. No native target, address, model,
credential or log is returned to the renderer or the presentation reader.

Core shares native observations for 25 seconds and live responses for five
seconds. Cache hits never renew observation dates. Prometheus dates come from
`timestamp(metric)`, not instant-query evaluation time. Native observations
expire after two minutes. Data positives retain the actual last-seen time and
Data's online window (capped at 30 minutes); an absent device is explicitly
network absence, not physical shutdown. The overall view expires after 30
seconds without renewal. Unknown/stale values lose their healthy appearance.

The view states each scope. Inference does not prove whole-machine health, an
unreachable exporter does not prove shutdown, storage exporter health does not
prove restoration, and no check proves a successful user task. Components without
a reliable probe remain explicitly unobserved. Native process groups do not
attest individual agents, voice quality, active campaigns or model readiness.

Install the script from the reviewed product revision and both private manifests
under the instance's native maintenance ownership. The Core mount and native
manifest must contain identical bytes. Roll back both manifests together, or
restore version 1. No new inbound route, Docker network or secret grant is needed.

## Automation orbits

`GET /api/nerve-center/orbits/live` is an owner-only read on the same origin.
It accepts no parameters. The success envelope's `data` contains
`contract: "agentx.orbit-live/v1"`, UTC `generatedAt` and `expiresAt`, and
up to 64 unique, enabled, non-archived `satellites` in catalogue order.
The [automation catalogue](OPERATIONS_JOBS.md) uses the existing supervisor
observation, its external declarations and Core backup state for this read.
The route projects the same placement, cadence and results as the catalogue.
Paused jobs and OpenClaw archives have no satellites. External declarations
are unobserved until the supervisor can provide execution evidence.
It never dispatches work or synchronizes calendar mirrors through this route.

Each satellite has these fields.

| Fields | Meaning |
| --- | --- |
| `id`, `name` | Owner-qualified job identity and display label. External declarations use opaque references. Unsafe labels fall back to the identity. |
| `scope`, `hostId` | A declared scope takes precedence. A unique supervisor host label in the ecosystem composition selects a host, VM or edge orbit. Without a declared scope or mapped host, placement defaults to `fleet`. Host IDs omit `eco-node:` and are null for fleet or unmapped jobs. |
| `cadenceSeconds`, `nextRunAt` | Nominal interval and next dated occurrence from the scheduler. Unknown values are null. Weekday schedules use their usual one-day gap. |
| `observed`, `lastRunAt`, `lastResult` | A dated execution yields its start and `success`, `failure` or `unknown`. A reported `missed` occurrence has no execution. A supervisor run held with an uncertain outcome is `fenced`, also without an execution, so it never reads like a job never observed. An attempt, preview, simulation or unconfirmed dispatch stays unobserved. A dedicated scheduled receipt takes precedence over a manual run. |

The cache lasts at most five seconds and preserves the original dates.
The view expires after 30 seconds or when a contributing observation reaches
two minutes, whichever comes first. A stale source cannot confirm a run or a
next occurrence. Missing or expired catalogues and out-of-order completions
return 503. Clients ignore responses older than their last `generatedAt` and
grey the view at `expiresAt` even if polling fails.

## Host inventory

`GET /api/nerve-center/inventory/live` is an owner-only read on the same origin.
It tells what runs on each configured host, as `agentx.host-inventory/v1`: UTC
`generatedAt` and `expiresAt`, and per host `id`, `observedAt`, `freshness`
(`current` or `stale` after two minutes) and up to 64 `stacks`. A stack has an
`id` (`<host>/<key>`), a `name`, a `kind` (`compose`, `container`, `native`,
`vm`), a `state` and up to 64 `members` (`name`, `state`, `health`, optional
`image`). `online` means every member runs and none is unhealthy, `degraded`
some, `offline` none; an unreadable unit leaves its stack `unknown`.

The answer holds no environment, command line, port, mount, volume, address,
credential or label other than the Compose project. The observer does not ask
Docker for them. Core copies named fields only.

`AGENTX_INSTANCE_ROOT/config/host-inventory.json` is private and declares the hosts:

```json
{
  "version": 1,
  "observer": { "script": "/path/integrations/ecosystem/inventory.py", "config": "/path/config/host-inventory.json" },
  "hosts": [
    { "id": "node-a", "docker": { "names": { "shop": "Shop" }, "hide": ["retired-project"], "ignore": ["finished-one-shot"] } },
    { "id": "node-b", "ssh": "node-b", "units": [{ "id": "engine", "name": "Engine", "scope": "system", "targets": ["engine.service"] }] },
    { "id": "node-c", "vms": { "host": "NodeC" } }
  ]
}
```

- `docker` lists the observer host's containers, grouped by Compose project.
  `hide` removes whole projects and `ignore` single containers, such as a
  one-shot that finished.
- `units` reads systemd units. `ssh` is a host name from the observer's own SSH
  configuration, with strict host verification.
- `vms` reads the Hyper-V states Prometheus already scrapes from that `host`
  label, dated by the scrape.

Core runs `integrations/ecosystem/inventory.py` like the ecosystem observer,
at most every 25 seconds and only when a page asks. A host is read whole or not
at all. A silent host keeps its last reading and date until it turns stale; a
host never read is left out. Without a manifest the route answers 503.

## Synthetic checks

```sh
python3 -m unittest discover -s integrations/ecosystem -p 'test_*.py'
node --test core/surfaces/diskx/test/ecosystem-*.test.js
npm test --prefix core -- --runTestsByPath tests/routes/orbitLive.api.test.js tests/routes/hostInventory.api.test.js
```

## WebXR station

Set `STATION_MODULE_URL` to a **trusted** GraphysX release page such as
`https://graphysx.example/station.html`. Its JavaScript runs with owner access
on Core's origin. Use the private HTTPS entry for WebXR. Only the full profile
serves the page. A locked family device retains the static ecosystem tour and
cannot reach the station or its assets.

The System menu links to **Station**. The standalone ecosystem view also offers
**Entrer dans la station** when configured and the browser reports support for
`immersive-vr`. Opening `/station` redirects locally to `/station?live=core` so
the scene reads the existing ecosystem, GPU, orbit and cloud endpoints.
For the ISS, the scene reads the latest orbital elements for NORAD 25544 from
`GET /api/data-toolbox/live-data/satellites/latest?limit=100` on Core.
The optional `intro=0` and `view=station` switches affect only the initial view.
Starting an immersive session requires a user gesture on the station page.

Core fetches the published HTML (64 KiB maximum) on each visit. It allows
only the Vite entry and modulepreloads declared by that page under
`/api/station/assets/` (6 MiB per script). Core fetches each script anew and
returns 502 if the upstream fails. Station responses use `private, no-store`.

Core relays the exact paths from GraphysX’s `STATION_TEXTURES` in
`src/station/station-assets.ts` and the XR profiles (16 MiB per asset).
The textures cover Earth’s day, night and ocean maps, 4K clouds and their
PNG fallback, the Moon and the ISS. The page policy limits scripts
and network reads to Core, permits local blob and data resources for images
and glTF, and grants spatial tracking to the same origin. Upstream requests
carry no browser credentials and refuse redirects.

Nestor answers inside the station through his own page. The station opens
`/dad?view=station` in a hidden frame of the same origin, the only page this
view allows to be framed. `station-voice.js` exposes the shipped conversation as
`AgentXStationVoice` (version 1): `read()` gives its state and sound levels,
`start()` and `pause()` press the page's own button. There is no second voice
loop, session or microphone. In that frame the microphone never starts on
arrival, the face, sky and photos are not mounted, and a hidden page does not
pause the conversation: the station pauses it when the headset comes off or the
immersive visit ends.

The station draws what he shows and what he asks, from the same bridge:

- `picture()` gives the newest picture of his board, with its address on this
  origin. The station's policy admits no other origin, so a web picture goes
  through `/api/voice-personas/private/visuals/web`, which serves only an address
  Core itself found and showed since it started, from a public host, and only if
  its bytes are a picture. Pages, lists and videos stay on his page.
- `approval()` gives the request on his page: the exact command, why, where and
  the time left. `answer(id, choice)` presses that card's own button, for
  **Refuse** and **Allow once** only, and returns false for any other request, a
  button that is not ready, or a request already answered or expired. The
  request's one-use token never leaves his page. **Always allow** is given on his
  page only. The station keeps the finger two seconds on the answer, and a
  command longer than its board must be read to its end before it is allowed.

Run the isolated browser check with `STATION_TEST_DIST` set to the release
directory and `AGENTX_PLAYWRIGHT_MODULE` pointing to Playwright:

```sh
node core/tests/browser/stationJourney.cjs
```

The check uses synthetic observations and a historical ISS element set,
verifies the computed position and intercepts the WebXR session request.
Verify immersive entry and frame rate separately on a physical headset.

## Station cloud map

Core serves the most recent verified cloud texture on the private owner
surface. The demo profile and locked family devices have no access. These
same-origin reads make no external requests and accept no query parameters.

- `GET /api/station/clouds` returns the original image. The
  `X-Clouds-Acquired-At` header dates those exact bytes if the producer
  publishes a newer map between requests.
- `GET /api/station/clouds/meta` returns `status: "success"` and `data`
  with `acquiredAt`, `expiresAt`, `stale`, `width`, `height`, `mimeType` and
  `attribution`. Display **Contains modified EUMETSAT data** with the map.
  Dates are in UTC. At six hours the image remains readable with `stale: true`.
- Without a valid map both endpoints return HTTP 503 with
  `STATION_CLOUDS_UNAVAILABLE`.

Set `STATION_CLOUDS_DIR` in the instance Compose override to an absolute
directory mounted read-only in Core. The producer writes the immutable image
under `<sha256>.img`, using the lowercase hex SHA-256 digest of its bytes.
It then atomically replaces `current.json` (at most 1 KiB) in that directory
with an object containing `sha256` and `acquiredAt` (UTC acquisition time,
e.g. `2030-01-01T12:00:00.000Z`). Keep the published pair intact on a failed
download. Core accepts a single 2:1 PNG, JPEG or WebP image up to 4096×2048
and 16 MiB. It verifies the digest and decodes the image before replacing
its in-memory copy. Invalid, older or future publications leave the previous
copy and its dates unchanged. Restarting Core requires a valid pair on disk.

### Personal gateway checks

A systemd target may also be a socket. A listening or running socket proves
availability of the listener. Map its matching service as a separate check to
distinguish a stopped relay. Keep the dashboard separate from worker checks.

For a dedicated user service, add `telegramHome` as the absolute Hermes home
on a single-service check. Install and enable the optional
`integrations/hermes/telegram-health` plugin as `agentx-telegram-health`.
The plugin samples the existing adapter every five seconds. No token, chat,
message, offset or endpoint goes into the sample. An idle successful long poll
counts as progress. The observer checks the unit PID and Linux process start
time against the native gateway writer. A network retry, unconfirmed generation
or 90 seconds without a successful response degrades the check. A disconnected
gateway is offline. Missing or stale evidence (sample over 25 seconds or
gateway heartbeat over 90 seconds) returns unknown. The observer only reports
state on refresh. There is no new scheduler, external alert or polling client.

After upgrading Hermes, verify both adapter lifecycle signatures and receipt of
fresh progress. An unsupported runtime may leave this observation unknown.
