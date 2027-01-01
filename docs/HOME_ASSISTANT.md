# Home Assistant in personal Nestor

The optional Maison page appears beside the personal conversation when a turn
mentions Home Assistant, a configured plug or the garage camera. A named plug
opens its own readings. The configured shortcuts open in separate tabs.
Home Assistant serves its own authenticated dashboard and video.

Core's owner MCP tool `home_assistant_plug` shares the page's reader. An empty
object reads the original plug. The optional `device` key selects another
configured plug. It returns the switch state, watts and an optional cumulative
kWh reading, each with its own Home Assistant `reportedAt` time in UTC. The
separate `checkedAt` is when Core completed the read. Older installations can
supply the recorded `last_updated` time when `last_reported` is absent.
The tool distinguishes partial readings from an unavailable plug. An old
report remains dated. The page reads on opening,
and the refresh button requests another read.

If the personal Hermes response stream closes after dispatch, Core keeps
the admitted screen turn. When the browser can reach Core again, it reads
the exact saved turn and opens its page alongside the recovered
answer. An explicit stop still uses the normal interruption contract.

“Montre-moi la maison” opens HouseX on Maison. “Montre-moi l’écosystème”
opens the dedicated ecosystem map. Use “HouseX Écosystème” to open the
ecosystem layer inside HouseX.

Place the instance configuration under `AGENTX_INSTANCE_ROOT/config/home-assistant.json`.
For example:

```json
{
  "baseUrl": "https://home-assistant.example.invalid",
  "plug": {
    "label": "Workshop plug",
    "switchEntity": "switch.example_outlet",
    "powerEntity": "sensor.example_outlet_power"
  },
  "additionalPlugs": [
    {
      "id": "outlet-two",
      "label": "Second outlet",
      "aliases": ["plug two"],
      "switchEntity": "switch.example_outlet_two",
      "powerEntity": "sensor.example_outlet_two_power",
      "energyEntity": "sensor.example_outlet_two_energy"
    }
  ]
}
```

Map each plug's switch and watt sensor. `energyEntity` is optional. The
operator can set `aliases` for the original plug as well. Put the token for a local
Home Assistant read-only user in
`AGENTX_INSTANCE_ROOT/credentials/home-assistant-nestor.token` and restrict
that file to the operator and Core. Use a protected local transport if the
connection crosses a network. The reader calls only the selected plug's configured
`GET /api/states/<entity_id>` paths with a timeout and redirects disabled.
The token and the upstream response's other attributes stay in Core.

Use `config/screen-services.json` for the browser destinations `home-assistant`
and `garage-camera` with mode `link`. The panel uses the existing personal
Nestor page boundary. It has no device controls and is absent from the family
catalogue. Runtimes use the existing owner tool transport. See
[Home Assistant's REST state API](https://contributors.home-assistant.io/core/internals/rest-api/#states).

## Lights, switches and sensors

An optional `devices` list in the same `config/home-assistant.json` gives
personal Nestor the owner tool `home_assistant`. Core reads and operates only
the entities in this list.

```json
{
  "baseUrl": "https://home-assistant.example.invalid",
  "devices": [
    { "id": "desk-lamp", "label": "Desk lamp", "room": "Office", "kind": "light",
      "entity": "light.example_desk_lamp", "aliases": ["lamp"], "control": "direct" },
    { "id": "office-temperature", "label": "Office temperature", "room": "Office",
      "kind": "sensor", "entity": "sensor.example_office_temperature" }
  ]
}
```

Each device needs a unique `id` and `entity`, a `label`, a `room` and a `kind`:
`light`, `switch`, or `sensor` (a `sensor` or `binary_sensor` entity). Up to
60 devices load; a malformed row is skipped. `control: "direct"` lets the
tool turn a light or switch on or off when the owner asks. Without it the
device is read-only. A sensor is always read-only, and so is the switch of a
plug configured under `plug` or `additionalPlugs`: a metered plug can feed
the machines that run Core.

The tool has three actions. `list` returns the configured devices without
contacting Home Assistant. `read` returns the reported state of one device,
one room or all devices, each with its Home Assistant report time. `command`
takes one device id, `on` or `off`, and an optional `brightness` percent when
turning a light on. Core sends the native `turn_on` or `turn_off` service
call, then reads the device again. The result is `confirmed` only when the
reported state matches the request. `unconfirmed` means Home Assistant
accepted the call but the state did not follow, `refused` that it rejected
the call, and `uncertain` that the call may not have arrived.

Reads use `credentials/home-assistant-nestor.token`. Commands use a separate
`credentials/home-assistant-nestor-command.token`, from a Home Assistant user
that is not an administrator. Without that file no command is sent and reads
keep working. Home Assistant applies user permissions only where its own code
checks them, so the `devices` list is the boundary that decides what Nestor
may operate. The tool is absent from the general and family buses.

An optional `config/housex-layout.json` adds the HouseX scene to Maison. Use
`version: 1`, an `approximate` flag, `boxes` with `position` and `size`
triples, a six-digit hex `color` and a drawing `layer` (base 0, floor 1,
structures 2), `rooms` with a `label` and `position`, and `pins` with an
`id` and `position`. Pin IDs are `default`, a configured additional plug ID,
or `garage-camera`. If the ecosystem destination is configured, the same
HouseX page can show the existing ecosystem view. The layout and physical
reference material belong to the private instance.

When the work cockpit is enabled, `GET /owner/work/data/house` gives the 3D station
the same plan with the listed devices, the accepted personal actions with their
titles, the number of findings to sort and today's primary calendar. It keeps the
cockpit's boundary (a family device gets 403) and is not part of `/owner/work/data`.
A device without a pin stands in a row on its room's floor; a device whose room the
plan lacks is left out. A source that could not be read is `null`.

To show the live ecosystem in the same HouseX window, add
`config/housex-ecosystem.json` with `version: 1`, a `hub` with its live
service `id` and display `label`, and two to four `towers` with a live
host `id`, `label`, hex `color`, and `gpus` (one to three visible slots).
The IDs come from the existing [ecosystem observations](ECOSYSTEM_LIVE.md)
configuration. The lines represent architecture. The LEDs show the latest
dated readings from the existing owner endpoint and go neutral on expiry.
In personal Nestor, “HouseX Écosystème” opens this layer. The complete
ecosystem map also remains available from the layer.
