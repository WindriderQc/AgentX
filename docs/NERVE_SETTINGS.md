# Nerve Center settings

Open **Gérer les réglages** on `/nerve-center#sectionConfig`. A link such as
`/nerve-center?setting=HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY#sectionConfig`
selects the corresponding rule. Loading or comparing a report does not create
preferences, schedule jobs, start a model, change a pin or deploy a service.

## Access

The original filtered environment inventory follows [private LAN access](PARENTAL_ACCESS.md).
The management console and every endpoint under `/api/nerve-center/settings`
require the full product profile and an unpinned browser. A temporary Family
unlock is insufficient. An installed Playground owner resolver must return its
verified owner. A denial or resolver failure cannot fall through to host approval.

On a LAN-only installation without that resolver, use HTTPS. Choose **Autoriser
ce navigateur**. In the running Core container, from the application directory,
run the command shown on your own screen, then click **Vérifier l’accès**.

```sh
node scripts/approve-settings.js <browser-challenge>
```

Only approve a browser you control. The command requires the same MongoDB URI
as Core. The displayed challenge is a digest. The secret stays in an HttpOnly,
Secure, SameSite Strict cookie scoped to the console. The host stores an expiring
approval in `nerve_settings_approvals`. It grants at most 15 minutes. **Fermer**
clears the screen and revokes the local grant. A verified external session still
belongs to its own issuer. Existing native consoles keep their own access rules.
Restrict the network and container shell accordingly.

## Inspect and compare

- **Vue d’ensemble** searches across services, native consoles, scoped preferences
  and jobs. **Fonctionnalités** explains interactions for new conversations.
  Existing threads retain their engine. The selected browser may have different
  microphone permissions and display state.
- **Réglages techniques** reads Core, Benchmark, RAG and Data through the existing
  config status contract. Only local catalog entries and reviewed scalar values
  are accepted. Missing, stale and incompatible evidence stays unknown.
  The Compose default is a reference. A running process cannot identify which
  file supplied an override. Check the installation before a deployment.
- **Comparer deux installations** downloads a private JSON snapshot of comparable
  switches, bounded technical values and boolean or numeric preferences. Import
  it on the other console to inspect differences. No credentials, free-form
  instructions, endpoints, job names or conversations are exported. The browser
  compares matching keys in memory and discards the reference on close. The
  file never becomes an update request.

**Inconnu** means evidence is missing. **Indisponible** indicates a known missing
requirement or a failed read. **Inactif** includes disabled and overridden
behaviour. **Partiel** still requires another condition. **Actif** means enabled.
**Utilisable** confirms only the named operation, such as reading service settings.
A device test or a successful scheduled execution needs separate evidence.

## Review and manage

1. Select an item and check its source, saved value, dependencies and scope.
   **Simuler** shows the proposed difference. Core recomputes the supported
   engine policies on a detached environment. Other interactions are estimates
   from the current report. The preview never exercises an external provider.
2. For Nestor, Family, Playground and illustration preferences, **Confirmer et
   appliquer** saves one typed override through the native revision check and
   reconfigures the native consumer where applicable. **Rétablir le défaut**
   removes the override after confirmation. Private prompt text stays in its
   own editor. Tool switches can narrow a grant only.
3. **Automatisations** uses Operations for pausing, resuming and eligible schedule
   changes. A fresh source and matching revision are required. Weekly schedules
   start on Monday. Installed schedules retain their restrictions. No job is
   started by this editor. Core backup and declarations keep their own controls.
4. **Historique** shows up to 100 recent typed deltas per preference scope and
   the latest 100 confirmed Operations changes made here. Changes before tracking
   are absent. A return on the current revision is a new preview and confirmation.
   A null prior value restores inheritance. On conflict, timeout, missing receipt
   or read-back mismatch, refresh and reconcile with the native owner before retrying.
   An Operations change can succeed even if its separate history write fails.
5. **Consoles** uses the Playground registry. Frame-compatible same-origin editors
   open on demand without camera or microphone permissions. Other destinations
   open in a separate tab. Each native console owns its validation, confirmation,
   history and rollback.
6. Deployment-owned settings only produce a review document for supported
   booleans, enums and numbers. It contains the proposed service environment
   and rollback intent. Review it against the real instance override. It is
   neither executable nor a complete Compose file. Use the installation's
   deployment path, recreate the affected service and verify its revision,
   health and refreshed values. Restore the previous declaration to revert.
   Edit secrets, addresses and opaque values only at their native source.

## Isolated checks

Run the Core Jest suites for `nerveSettings`, `conversationPreferences`,
`nerveCenterConfigStatus` and `playgroundConfiguration`. The browser journeys
`core/tests/browser/nerveSettingsJourney.cjs` and
`core/tests/browser/playgroundConfigurationJourney.cjs` use local fixtures at
desktop and mobile widths. The settings journey requires a disposable MongoDB
binary. Run `node scripts/env-catalog.cjs` to check catalog drift.
