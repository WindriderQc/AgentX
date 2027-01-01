# Private LAN human access

Ordinary human interfaces and APIs are accessible without an account, adult code or
unlock session on the private LAN. This is a deliberate deployment model:
anyone who can reach an application entry can use its human capabilities,
including personal data and review controls. Ordinary requests do not identify an
owner, parent or child. Opening Famille does not lock other pages or tabs.

The [Nerve Center management console](NERVE_SETTINGS.md) additionally requires
a verified owner. On a household installation with SuperDad, the console
uses the existing live unlock of a pinned browser or offers a settings-only
voice unlock on an unpinned one. It uses the same expiry and owner phrase.
The host approval fallback is limited to installations without SuperDad or
a trusted resolver. Native applications retain their own access rules.

In the full profile, Core shows a small **SuperDad** badge for normal owner
access on an unpinned browser. It remains visible in Super Dad's full-screen
avatar, but not in Nestor Famille's full-screen scene. Leaving the Family
scene restores the badge. In personal Nestor, when SuperDad is configured
and no external owner resolver takes precedence, the badge opens the
[settings unlock](NERVE_SETTINGS.md#access). It does not prove identity.
The private recording uses the same settings-only session in both views.
Pinned family browsers do not show it; temporary unlocks keep their expiry
banner and **Relock** button instead.

See [access by surface](LAN_ACCESS_SCOPE.md) for service ownership and
[voice access](VOICE_ID.md) for the limits of the spoken phrase.

## Family-pinned devices and owner unlock

One exception narrows access on a chosen device. From the parent page opened
on a child's tablet, the owner pins it to Famille: it receives an HttpOnly
cookie whose SHA-256 hash Core stores, and then reaches only the family pages
and their allowed APIs. Another device can remove the server-side pin.
Clearing browser site data also removes the local pin cookie. When the
cookie is present but Core cannot check the pin, family restrictions remain.

On a pinned device, saying **"Nestor superDad"** followed by the owner's secret
phrase opens full owner access for `HOUSEHOLD_OWNER_UNLOCK_MINUTES` (default
10). Core recognizes it in its own speech-recognition proxy, from the audio the
device sent; typed text never unlocks. A transcript that starts with the
trigger reaches the page as empty text, whether the phrase matches or not. The
phrase is compared with the scrypt hash in `HOUSEHOLD_OWNER_UNLOCK_PHRASE_HASH`,
set in the instance environment and never in Git:

```bash
read -rs phrase && printf %s "$phrase" | node core/scripts/owner-unlock-phrase-hash.js
```

The unlock is a server record bound to the device's pin token. Every page of the
device then shows when it ends and a **Relock** button; at that time, or after
Relock or an unpin, the device is back to Famille. An unlock Core cannot read
keeps the device locked, and so does an unset hash. Each unlock is audited
(`household_owner_unlock_audit`, 90 days) and appears in the alert feed;
refused phrases are audited at most once a minute. No phrase, transcript or
audio is stored.

Anyone who hears the phrase can repeat it. Core does not identify the speaker.

## Current access architecture

```mermaid
flowchart LR
    Human[Browser on private LAN] -->|Private HTTPS, no account or code| Gateway[Caddy: private bind and peer IP restriction]
    Gateway -->|Loopback 3180| Core[Core: home, Nestor, Household, Toolbox]
    Gateway -->|"/benchmark → loopback 3181"| Benchmark[Benchmark]
    Gateway -->|"/rag → loopback 3182"| RAG[RAG]
    Gateway -->|Optional loopback 3183| Data[Data APIs]
    Core -->|Internal service calls| Benchmark
    Core -->|Classified retrieval| RAG
    Core -->|Read-only Toolbox projection| Data
    Native[Native agents and integrations] -->|Independent tokens and grants where required| Core
    Core --> Mongo[(Internal MongoDB)]
    RAG --> Qdrant[(Internal Qdrant)]
```

Use `config/household.Caddyfile.example` for the complete entry, including all
assets and API paths. Core, Benchmark and RAG share one address: `/benchmark`
and `/rag` go to their service, everything else to Core; Data keeps an optional
entry of its own. The gateway forwards the paths unchanged, each service drops
its own prefix. Set `BENCHMARK_PUBLIC_URL` and `RAG_PUBLIC_URL` to that address
followed by `/benchmark` and `/rag`. In that file the peer restriction is
written first inside `route`: Caddy would otherwise run the path blocks before
it. Replace the example LAN bind address and local DNS name. The example uses the private Caddy CA;
install/trust that CA on intended devices or preserve the installation's
existing trusted TLS configuration. Never disable certificate verification.
The example disables automatic HTTP redirects to avoid adding a wildcard port 80
listener. Merge this option with the active global options; preserve any existing
explicit private redirect separately. The gateway checks its actual peer address; client-supplied forwarding headers
are not identity or permission. Application published ports remain on loopback;
MongoDB/Qdrant remain internal. No WAN listener, NAT/UPnP mapping, public tunnel
or Internet entry belongs to this model. A publicly resolvable hostname alone
neither authorizes nor proves Internet exposure.

Core serves `/`, `/dad`, `/panel` and `/data-toolbox` directly in the
full profile. Benchmark and RAG retain their separate LAN HTTPS origins. Data
has its own API service; the Toolbox retains its bounded projection, its network device record
editor and scan request, the MQTT publish form, the storage scan request and the Janitor's stored duplicate-review decisions. The demo profile continues to exclude personal and household
capabilities, regardless of the browser entry.

Additional private gateway addresses (for example a DNS recovery entry) must
be listed in `AGENTX_BROWSER_ORIGINS`, a comma-separated list of exact HTTP(S)
origins, such as `https://recovery.example.invalid`. Configure it on each
browser-facing service and recreate the containers. It adds to the configured
public URL origins without changing navigation links. Paths, credentials and
wildcards are refused at startup. Requests marked `Sec-Fetch-Site: cross-site`
remain refused even from a listed origin. Merely serving a page at an alternate
gateway address does not authorize its voice uploads or other writes.

## Capability and identity boundaries

| Capability | Authority that remains |
|---|---|
| Conversation history, attachments and memory | Core server-bound surface, pack, owner namespace and memory audience; browser-supplied scope cannot rewrite an existing conversation |
| Famille | Bounded family tools on the AgentX engine, household context and approved household/normal retrieval. Main's private tools are excluded. |
| Personal and engineering tasks | Core lane rules; private/family tasks remain excluded from worker selection and planning context |
| Family review | Explicit check-in → review → approval/reopen/cancel and transition receipts; no authenticated human identity |
| Benchmark | Admission, claims/leases, execution limits, judge qualifications and receipts |
| RAG | Classification, ingestion roots, source retirement and destructive confirmations |
| Data | Preview, evidence, confirmations and bounded approved file mutations at its own service |
| Native consumers | Existing dedicated consumer tokens, tool grants, chair token and signed integration launch permissions |

A page or persona chooses behavior and a bounded server capability; it is not
proof of a person's identity. Human LAN access intentionally permits reaching
personal management routes. Famille handlers themselves stay scoped even
though a LAN user can deliberately navigate to Nestor.

Legacy source names such as `household-parent` in receipts indicate the review
surface. `actor.declared` is a declaration, `actor.authenticated` remains null.
An approval records the decision and workflow evidence, not that a parent was
present. Guardian-consent checkboxes in the opt-in audio vault are likewise
human declarations; they are not verified identity. Existing receipt data is
not rewritten. Real children's voice use requires a separate explicit decision.

General LAN access has no adult cookie, session timer or token entry page. The
family pin and its temporary unlock have their own lifetimes. External
consumer, OpenClaw, roundtable, DSH Studio and other independent grants remain.
DSH Studio's own signed launch cookie and forward-auth route must not be removed.

## Bookmark and cookie migration

`GET /unlock`, `/access/code` and `/access/face` redirect to `/dad`, or to a
validated `next` path/explicitly configured service origin. External origins,
credential-bearing URLs, invalid encoding, control characters and recursive
retired destinations fall back to `/dad`. The redirect never requires a code.

All `/api/access/*` routes are gone and return
404. The deleted `access-assets` files are not served. Old `agentx_adult`
cookies are ignored and expired when presented to Core. Independent
integration cookies remain intact. Fresh human requests create no adult cookie.
Old pages cached in already-open tabs may still run old scripts: reload every
human tab once the coordinated update is complete.

## Coordinated gateway and code migration

Live inspection, SSH, production reload/restart and deployment require owner
approval after reviewing the local commits. Do not infer production state from
this example or from local test results.

1. Reconcile the two repository commits with concurrent work. Prepare the new
   image, exact private env patch and a reviewed diff of the **active** full
   Caddy configuration. Preserve unrelated sites, TLS trust, native integration
   gates and secrets. Back up the previous image/revisions, env and gateway
   configuration outside Git; preserve database/volume content.
2. Before activation, record backend loopback bindings, actual Caddy listeners,
   router NAT/firewall, IPv4 and IPv6 reachability and any tunnels. Add the LAN
   peer restriction to every application entry without opening another listener.
   Validate the whole candidate with `caddy validate --config <candidate>`.
3. In one approved deployment window, remove only the adult forward-auth checks
   to `/api/access/authorize` **before** switching Core to a revision without
   that route. Retain any old entry marker temporarily while old Core still
   runs. Existing Core unlock behavior lasts until its switch; service entries
   now follow the chosen LAN model. Reload Caddy and check service pages/APIs.
4. Apply the reviewed env/Compose patch and activate the new Core image. Remove
   the obsolete entry marker from the final gateway config. Check `/`, `/dad`,
   `/panel` → `/dad`, Benchmark, RAG and Toolbox/Data, both HTML and API.
   Verify absent code routes (404), no unlock redirects/cookies and unchanged
   native token refusals and domain confirmations. Reload browser tabs.
5. Check listener/firewall/router/tunnel state again, including IPv6. From an
   approved device outside the LAN verify no application entry is reachable;
   a LAN curl alone cannot establish that. Record the actual served revisions,
   TLS result, commands and outputs in a private deployment receipt.

Rollback in the same bounded window if access or domain checks fail: restore
**old Core/image/env first**, then the old Caddy forward-auth configuration.
Restoring old forward auth while new Core has no authorization route would
block service entries. Keep the old required secret available until rollback
is retired. Bookmark migration and cookie expiry do not change stored business
data; old adult browser sessions will need a fresh unlock after rollback.

## Separate retirement of facial/code data

No deletion or production inspection is performed by this refactor. The old
`access_face_enrollments` collection stored subject `default` and descriptor
arrays, not camera frames. `access_parental_code` holds the locally set hash/salt.
The live count is unknown; environment/file-based codes may also remain on-host.

After **separate explicit approval**:

1. Confirm the database/instance identity and counts without printing descriptors,
   hashes or credentials. Inventory host-only legacy code files, env settings
   and relevant encrypted backup generations. Do not infer enrollment from
   archived descriptions.
2. Export the exact retired collections to a restricted, encrypted, out-of-Git
   backup with a recorded hash and deletion/retention decision. Check restore
   in a disposable database before removing the live copies.
3. With the owner-approved database selected, execute only
   `db.getCollection('access_face_enrollments').deleteMany({})`; separately
   approve `db.getCollection('access_parental_code').deleteMany({})` and obsolete
   host-only code/env cleanup. Do not drop a database or touch the audio evidence vault.
4. Verify zero documents in each approved collection and normal human journeys.
   Record counts and deletion receipts only. Decide backup expiry separately;
   live deletion does not erase old backup generations. Restore only from the
   approved encrypted backup if this data-specific operation needs rollback.

## Local verification

`npm run test:prepare`, `npm test`, `npm run test:surfaces --prefix core`,
`npm run test:shared`, `npm run build` and `npm run check:compose` are the normal
checks. `CADDY_BIN=/path/to/caddy npm run test:gateway` additionally runs a real
local HTTPS Caddy proxy in front of the actual four application entry points,
using a temporary trusted CA and disposable Mongo. Without `CADDY_BIN`, that
optional integration test is explicitly skipped in Core's general suite.
Its route tests exercise real API validation/confirmation failures, without
running real inference, janitor actions or production scans. A successful local
proxy result is not acceptance of the deployed gateway or household devices.
