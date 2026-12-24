# Hermes subscription owner

Use one dedicated Hermes home on the machine that runs the
[CloudX relay](../cloud-transport/) and [Benchmark broker](../../benchmark-harness-broker/).
Keep it outside agent homes and containers. Neither worker receives the
refresh token. The clients obtain an access token over a private pipe after
Core admits the request and recheck the budget before the provider POST.
Maintenance does not invoke a model.

## Prepare the owner

Use a private, empty directory (0700) and a separate private JSON settings
file (0600). The settings contain exactly these fields.

| Field | Value |
| --- | --- |
| schema | `agentx.hermes-subscription/v1` |
| agentId | The selected logical agent |
| accountSha256 | Lowercase SHA-256 of the UTF-8 provider account ID |
| core | Loopback HTTP or HTTPS origin of Core |
| home | Absolute physical path of the dedicated directory |
| runtimeRoot | Installed Hermes checkout with `venv/bin/python`, `workspace` and `revision` |
| revision | Full pinned Hermes commit in the revision file |
| models | Array of distinct verified subscription models with `id`, `name`, `contextWindow` and `maxTokens` |

An operator with access to the source store can export a single approved
OAuth grant from the agent's native account API. Do not call a credential
resolver that might rotate the grant. Pipe the JSON object directly into
`node maintain.cjs SETTINGS --check-profile`. The `profiles` map must
include exactly one row with provider `openai`, type `oauth`, `accountId`,
`access` and `refresh`. Do not put the payload on disk, in arguments or logs.
Check the client, account, member and expiry. An incompatible client needs a
new grant. A matching token still needs an authenticated acceptance test.

Drain both consumers and fence the previous refresher. Repeat the export
into `node maintain.cjs SETTINGS --import-profile`. The import refuses to
overwrite an existing identity. Check `node maintain.cjs SETTINGS --status`
and qualify both consumers with the pinned settings. Only then enable them
and a timer running `node maintain.cjs SETTINGS` every five minutes.

## Renewal and recovery

The timer and both consumers use Hermes' cross-process lock. Within fifteen
minutes of expiry one caller exchanges the current grant and atomically
commits the pair. A pending marker precedes the exchange. A confirmed rate
limit leaves a later attempt possible. An uncertain exchange blocks further
use until the operator reconciles the current pair or provisions a new grant.
Never restore an older refresh token, even when reverting code or a catalog.
A read-only status check never renews the grant. Keep the settings and latest
store in protected recovery storage. Retire all previous automatic users of
the grant. Changing the account, selected model or pinned runtime requires
explicit qualification and catalog publication.
