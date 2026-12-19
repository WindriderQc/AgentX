# Private LAN access by surface

The private network is the human access boundary. General access has no
account or adult code. Treat any browser that can reach an entry as capable
of using its human controls unless a specific restriction applies.
[Gateway setup, device pinning and migration](PARENTAL_ACCESS.md) describe
the deployment requirements.

## Request paths and authorities

| Entry | Service | Control retained by that service |
|---|---|---|
| `/`, `/dad`, `/panel`, `/lecture` | Core | Surface, conversation pack, memory audience and task lane |
| `/llmx` | Core with the GraphysX module and scoped LLMx consumer | Personal or family profile |
| `/benchmark`, `/benchmark/*` | Benchmark | Admission, runtime claims, execution limits and qualification |
| `/rag`, `/rag/*` | RAG | Classifications, ingestion policy and confirmation of destructive actions |
| `/data-toolbox` | Core projection over Data | Explicitly supported reads and actions. Data owns inventory, scans, reports and review mutations. |
| `/diskx` and its ecosystem view | Core | The city view reads Toolbox projections. [Phone import and cleanup](PHOTO_IMPORT.md) use separate operations and receipts. |
| `/api/graphysx/propose`, `/api/graphysx/vocabulary` | Core | Bounded proposal and vocabulary. Applying a proposal belongs to GraphysX. |
| Optional separate Data entry | Data | Native preview, approval and evidence rules |

All four services use the browser origin guard. The Compose entries bind to
loopback. The gateway forwards the Benchmark and RAG prefixes intact. A Core
browser restriction does not itself restrict a separately reachable service.

## Family-pinned browsers

Core checks the pin cookie against its server record. A pin restricts the
browser while it carries the cookie. Clearing site data removes that local
restriction. A temporary [voice unlock](VOICE_ID.md) applies to the pin.

For a locked pin, `core/surfaces/household/family-device.js` defines the page,
asset and API allowlists. Selected GET exceptions include the ecosystem view
at `/diskx?app=ecosystem`, `/llmx?profile=family`, the family scope at
`/voice-lab?scope=family` and the configured photo frame. These exceptions
do not open general inventory, personal conversations or photo library search.
Each domain still verifies its own audience and allowed actions.

The allowlist opens the `/api/family/` prefix. Owner data mounted under it is
refused on the route itself (`ownerOnly`): the parent desk's idea inbox, which
also holds what Nestor and the mail catch-up noted for the owner, answers
`FAMILY_DEVICE_PINNED` to a locked pin.

## Independent permissions and data

Native tool grants, integration credentials, signed Studio launches, vault
keys and outbound confirmation rules keep their own owners. A declared
reviewer or guardian in a receipt does not identify a human.

Core expires retired adult cookies and redirects old unlock bookmarks.
Retiring historical code or face records is a separate operation under the
[retirement procedure](PARENTAL_ACCESS.md#separate-retirement-of-facialcode-data).
