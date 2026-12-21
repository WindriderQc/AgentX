# A dedicated Hermes consultation API with subscription access

CloudX uses the [Hermes subscription owner](../subscription/) shared with the
Benchmark harness. Only that owner stores and renews provider OAuth. The
CloudX profile runs its own agent, Codex review tools and fallback policy.
The loopback relay resolves a short-lived bearer from the owner on each
admitted request. The `--hermes` path has no dependency on the OpenClaw SDK,
its configuration or a client-supplied cloud API key.

## Installation

Install this directory alongside `../subscription`. Use a separate profile
from the OAuth owner's home. Use Node with built-in fetch and install PyYAML
for configuration. The API uses
the Hermes Python environment and its native standalone API server adapter,
including the runtime metadata returned by `/v1/runs`. Verify these interfaces
against the installed Hermes version before upgrading.

1. Create a private, dedicated profile with a `config.yaml.template`. Select
   `model.provider: openai-codex`, `model.default: agentx-primary` as the
   render placeholder, `model.base_url` at the HTTP loopback origin of this
   relay and `fallback_providers: []`. Configure `gateway.api_server` with
   its own API key via the environment. Explicitly restrict the profile tools.
   [Codex review](../../codex/README.md#mcp-stdio-for-a-dedicated-hermes-profile)
   can use its own MCP stdio process.
2. Set a separate random local `RELAY_KEY` of at least 32 URL-safe characters
   in both services. Only the profile needs its `API_SERVER_KEY`. Keep them
   in private files.
3. Set `RELAY_SUBSCRIPTION_PIN` in both services to the absolute path of the
   [private model pair](#a-second-model-on-the-same-subscription). Leave
   `RELAY_FREE_PIN` unset. Use
   `node server.cjs --hermes /absolute/subscription-owner.json --describe`
   to verify both model IDs and contexts offline. This reads only metadata,
   never the OAuth store. Drain both services before changing either pin,
   then restart and verify the served pair.
4. Start `node server.cjs --hermes /absolute/subscription-owner.json CORE_ORIGIN PORT`
   on loopback. The origin must match the owner descriptor exactly. Run
   `python3 configure.py PROFILE --hermes /absolute/subscription-owner.json` before starting
   the profile. This materializes its YAML and the local transport credential.
   Run `python serve.py` in the Hermes environment with `HERMES_HOME` pointing
   to the profile. Expose only the authenticated API to Core.
5. Verify the effective tool list, a completed run, a simulated quota failure,
   and a second read by the original request ID. Check the observed runtime
   and the Core usage record before enabling consultations. Drain the original
   API before changing a binding, model, credentials or transport.

Core remains the budget authority. The relay reads its escalation decision
before resolving credentials and again immediately before each provider POST,
including tool continuations and fallback calls.
Missing, denied or malformed admission blocks delivery. It sends one streaming
request without redirect or retry, disallows hosted tools and refuses arbitrary
provider URLs, models and metered fallbacks. A transport HTTP success alone
does not prove a completed consultation. Core keeps the terminal receipt.
A provider rate limit, account access and availability still require separate
verification. Test with `node --test server.test.cjs` and
`python3 -B -m unittest test_configure` in this directory.

## A second model on the same subscription

Use a private, service-owned regular JSON file (mode 0600) from a verified
catalogue with `agentId`, `provider`, `model`, `contextWindow`, `billing`
and `api`. Confirm included billing, the exact agent and effective tool
support before enabling. The relay checks the snapshot against the selected
agent, requires `openai-chatgpt-responses` and `included`, and uses the same
locked OAuth profile and endpoint for both models. No secondary credential
or OpenRouter route is enabled in this mode. The two models share account
limits. An account outage can make both unavailable.

The top-level fields select the fallback. Include a `primary` object with
all six fields from a second verified catalogue entry. The relay verifies
both models and their exact context windows against the owner's inventory.
An invalid entry, duplicate model or agent mismatch blocks both routes.
Check `--describe` with the same pin as both services and verify the primary
and fallback separately.

## Legacy installations

An installation still running its own OpenClaw account store can explicitly
use `SDK_ROOT CONFIG AGENT` in place of `--hermes /absolute/subscription-owner.json`.
Only that mode allows an omitted `primary` to inherit the native selection,
or a configured OpenRouter `:free` fallback in the absence of a subscription
pin. To replace a retired free route, use `--pick-free` instead of `--describe`
to match the configured inventory to the live catalogue of tool-capable models
with zero input and output prices. Review the JSON string, save it privately
and set `RELAY_FREE_PIN` in both services. The Hermes owner path never selects
this mode or switches credential stores on failure.

## Pipeline report socket

On an installation with `AGENTX_OPENCLAW_RETIRED=true`, run a separate local
service under the CloudX account, using the same owner descriptor and
verified pair as the relay. Keep the existing relay and Benchmark untouched.

```sh
node integrations/hermes/cloud-transport/report.cjs /private/owner.json /private/pair.json /private/sockets/report.sock
```

Use an owner-only socket directory. The service sets mode 0600 on the socket.
Mount the directory read-only into Core, with permission to connect, and set
`AGENTX_REPORT_CLOUDX_SOCKET` to the absolute path there. The sibling
`report.sock.claims` directory holds durable hashes of consumed call IDs and
request digests. Back it up and restore it with the report journal. Keep it
across restarts. Exclude the socket itself. A read of `GET /status` via the
socket verifies the approved catalogue without requesting OAuth or inference.

Core intersects explicit report approvals with the subscription pair. An
empty intersection, missing socket or changed policy blocks dispatch. Only
new executions may bind this transport. The existing task grant, claim,
campaign, time window, model-call budget and task cost allowance still apply.
No grant or scheduled work is created by installing the service.

Each delegation uses one approved model and included billing. The service
checks the cloud spend gate before and after OAuth and records the call ID
before sending. It never retries a refusal, uncertain call or unusable answer.
The subscription endpoint does not enforce the requested output ceiling
during generation. The service checks the completed token receipt and
withholds over-limit text. Core records confirmed usage even in that case.
Reconcile uncertain results against the original run and retain its claim.

Run `node --test integrations/hermes/cloud-transport/report.test.cjs` for
offline socket, authority, usage and replay checks.
