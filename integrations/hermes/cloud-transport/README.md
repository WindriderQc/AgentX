# A dedicated Hermes consultation API with subscription access

This optional host adapter keeps a single OpenClaw SDK account store for a
native subscription shared by different clients. Hermes runs its own agent,
tool calls and provider fallback. The relay resolves one locked OpenAI OAuth
profile using the SDK at call time. Only the SDK refreshes the subscription.
There is no OpenClaw agent invocation, benchmark request or credential export.

## Installation

Use a separate service account context for the profile. Keep the SDK and
its native configuration outside that profile. Node must support built-in
fetch and the installed SDK. Install PyYAML for configuration. The API uses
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
   in private files. Use `node server.cjs SDK_ROOT CONFIG AGENT --describe`
   to verify the effective model IDs. By default the renderer takes the native
   subscription selection and context from that profile, independently of local
   model pins.
3. Choose a [subscription fallback](#a-second-model-on-the-same-subscription)
   or a configured OpenRouter fallback ending in `:free`.
   A retired route can be replaced explicitly. Run the same command with
   `--pick-free` to intersect the configured provider inventory with the live
   catalogue of tool-capable models with zero input and output prices. Review
   its JSON string, save it in a private file and point `RELAY_FREE_PIN` in
   both services to that file. Changing the native selection or pin requires
   restarting the isolated services and verifying the served pair again.
4. Start `node server.cjs SDK_ROOT CONFIG AGENT CORE_ORIGIN PORT` on loopback.
   Run `python3 configure.py PROFILE SDK_ROOT CONFIG AGENT` before starting
   the profile. This materializes its YAML and the local transport credential.
   Run `python serve.py` in the Hermes environment with `HERMES_HOME` pointing
   to the profile. Expose only the authenticated API to Core.
5. Verify the effective tool list, a completed run, a simulated quota failure,
   and a second read by the original request ID. Check the observed runtime
   and the Core usage record before enabling consultations. Drain the original
   API before changing a binding, model, credentials or transport.

Core remains the budget authority. The relay reads its escalation decision
before resolving credentials and again immediately before each provider POST.
Missing, denied or malformed admission blocks delivery. It sends one streaming
request without redirect or retry, disallows hosted tools and refuses arbitrary
provider URLs, models and metered fallbacks. A transport HTTP success alone
does not prove a completed consultation. Core keeps the terminal receipt.
A provider rate limit, account access and availability still require separate
verification. Test with `node --test server.test.cjs` and
`python3 -B -m unittest test_configure` in this directory.

## A second model on the same subscription

An operator can replace the free fallback with another model verified on the
same subscription. Set `RELAY_SUBSCRIPTION_PIN` for the renderer and relay
instead of `RELAY_FREE_PIN`. Use a protected JSON snapshot from a verified
catalogue with `agentId`, `provider`, `model`, `contextWindow`, `billing`
and `api`. Confirm included billing, the exact agent and effective tool
support before enabling. The relay checks the snapshot against the selected
agent, requires `openai-chatgpt-responses` and `included`, and uses the same
locked OAuth profile and endpoint for both models. No secondary credential
or OpenRouter route is enabled in this mode. The two models share account
limits. An account outage can make both unavailable.

The top-level fields select the fallback. To choose a different primary for
Hermes alone, add an optional `primary` object with all six fields from a
second verified catalogue entry. Both entries must have distinct model IDs,
the same agent and provider, and positive integer context windows. Omitting
`primary` keeps the native selection. An invalid entry blocks both routes.
With a pair configured, the relay accepts only those two models and still
uses the native profile for OAuth. No change to the SDK configuration is
needed. Check `--describe` with the same pin as both services and verify
the primary and fallback separately. Included usage can count against a
shared quota.
