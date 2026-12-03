# Changelog

## Unreleased

### Fixed

- **Home Assistant: the internal temperature of HmIP actuators is a diagnostic entity.** HmIP actuators (HmIP-BROLL,
  -BSM, -FSM, -PS, -MOD-OC8 and others) report `ACTUAL_TEMPERATURE` on their maintenance channel 0: the temperature
  inside the device, not the room's. hm2mqtt announced it as an ordinary temperature sensor, so Home Assistant and
  whatever builds on its discovery could take it for a room temperature. It now carries `entity_category:
diagnostic`, like the other values of channel 0. `ACTUAL_TEMPERATURE` of thermostats, wall thermostats and
  temperature sensors is unchanged, and so are all topics, payloads and entity IDs.

## 3.12.1

### Fixed

- **Addon on openccu-lite: no reboot request after the installation, and an uninstall without error lines.** The
  installer ended a fresh install with the code that asks for a reboot, which openccu-lite does not need: the system
  starts the addon right after the install. The uninstall, which runs as the addon's own user there, tried to remove
  its entry in `hm_addons.cfg`, its service script link, its web link and its directory, and printed "permission
  denied" for each; the system removes them itself. On openccu-lite the installer now ends with 0, and the uninstall
  only empties the addon's directory, its configuration with the broker credentials included. On a CCU3 and OpenCCU
  nothing changes.

## 3.12.0

### Added

- **openccu-lite: the alarm areas of the alarm system addon, in Home Assistant as alarm panels.** hm2mqtt follows the
  addon's interface `Alarm` wherever the system runs it, whatever `--interfaces` says (`--no-alarm` leaves it out),
  and announces each area as an `alarm_control_panel`: its state from the area's state (disarmed, arming, armed
  home, armed away, pending, triggered), Arm home / Arm away / Disarm as the area's perimeter and full protection, no
  code. Alarm, pre-alarm, ready, open sensors, delay, alarm sensor, alarm kind and arm level are entities beside it;
  silence, acknowledge and panic are buttons that are disabled until enabled in Home Assistant. A command the addon
  refuses (its switch "Scharf/Unscharf über lite-rpc erlauben" off, a sensor open, armed at the other level) is a
  warning that says why, and the area's state is published again. On the system itself the areas' values are read when hm2mqtt connects, so
  Home Assistant knows an area's state before it first changes.

### Changed

- The warning about duplicate channel names no longer counts a device named like its own channel.

## 3.11.0

### Added

- **Home Assistant: Homematic channels as Home Assistant devices.** hm2mqtt announced one Home Assistant device per
  Homematic device, so the channels of a two-channel actuator or an HmIP-DRSI4 that serve different rooms were all in
  one device and one area. The new option `--ha-channel-devices` makes them child devices of the device (`children`,
  Home Assistant 2026.11 or newer; the entities keep their IDs, history and settings, and the way back works the same)
  or devices of their own, each in its channel's room (`devices`). The default stays `off`, with the same discovery
  configs as before. A channel is a function (an HmIP actuator channel with its virtual channels counts as one), the
  maintenance channel stays on the device and a device with a single function is not split. Also on the addon's
  settings page.
- **Home Assistant: settings per device and channel** in a JSON file, `--ha-overrides` (with a schema and an
  example): how a device's channels are split, and per channel whether it is published to Home Assistant at all and
  where it goes. A channel that is no longer published, or moves to another device, is removed from Home Assistant -
  before, an entity left out of a device's discovery config stayed there. hm2mqtt keeps what it published in
  `ha-discovery.json` in the state directory, so this works across restarts too.

### Changed

- mqtt-interfaces-core 0.18.0 (child devices). Since its 0.17.1 a JSON boolean in the default state template of a
  discovery entity renders as `true`/`false`; hm2mqtt's entities that use that template carry numbers, so nothing
  changes in Home Assistant.

## 3.10.3

### Fixed

- **An unreachable broker filled the log with a line every few seconds** - thousands per boot, on an SD card with a
  persistent journal. A failed connection was retried at a fixed short period and every failure was logged at error
  level. Now the retries back off (1 s, doubling to once a minute, from 1 s again after a connection was made), the
  first failure is one warning, each different error one more, a summary follows every ten minutes while it lasts
  (_still failing … N attempts since HH:MM_) and one line says when the broker is connected again. The same for every
  kind of failure: host unreachable, connection refused, timeout, unknown host name, refused credentials.
- **A reboot no longer logs `mqtt read ECONNRESET` as an error.** At a reboot a broker on the same system (the
  Mosquitto addon) often stops before hm2mqtt; a connection the broker closes while hm2mqtt shuts down is expected
  and is logged at debug level, and hm2mqtt no longer tries to reconnect then.
- **A ReGa poll that keeps failing is one warning, not one every 30 s.** A CCU whose ReGaHSS does not answer, or an
  address where something else answers in its place, logged `rega poll failed: …` at every poll. Now the first
  failure is a warning, a summary follows every ten minutes while it lasts, and one line says when the poll works
  again.
- **On openccu-lite itself `--backend ccu` no longer polls a ReGa that is not there.** openccu-lite has no ReGaHSS,
  and the port a CCU's ReGa uses belongs to the system's own service there. The automatic detection already took
  the names from the system's metadata API; an explicit `--backend ccu` on the system itself now does the same, and
  the start line of the local mode no longer names a ReGa port on openccu-lite.
- **openccu-lite's early start: HmIP-RF data came several seconds later than with the ordered start.** An interface
  that did not answer at the start was probed on the retry schedule of a failed subscription (1, 2, 4, 8 s, then every
  15 s), so hmipserver, which comes up about half a minute after hm2mqtt, was found up to 15 s late. A missing
  interface is now probed every 3 s for the first 90 s, and again for 90 s after another interface answered, then
  every 15 s.

## 3.10.2

### Fixed

- **Home Assistant: a closed cover was shown as open, with its position at 0 %.** The cover's state topic was the
  blind's `ACTIVITY_STATE` / `DIRECTION`, which only says _opening_, _closing_ or _stopped_; on _stopped_ Home
  Assistant decides between open and closed from the position it has at that moment and does not look again when the
  position changes. hm2mqtt publishes the final `LEVEL` about 300 ms after the _stopped_ (it waits for the actuator
  to settle), so Home Assistant judged by the position before the run: closed blinds stayed "open", and a blind
  opened from 0 % stayed "closed". The state now comes from the `LEVEL` message alone - its `hm` block says whether
  and in which direction the cover is moving, its value whether it is closed - so every message is a whole state and
  the order of messages no longer matters. With `--payload mqsh-basic` or `plain` (no `hm` block) the cover has no
  state topic and Home Assistant takes open/closed from the position; _opening_/_closing_ are not shown there. Home
  Assistant picks the change up from the discovery by itself (#35, @sgybas).

## 3.10.1

### Changed

- **occulite-client 0.4.0.** It knows openccu-lite's scope tiers itself now - a token paired at _operate_ lists
  `rpc:operate` alone and still reads the devices and values - so hm2mqtt's own transport wrapper that completed the
  token's scopes is gone. The names, rooms and functions are derived again when the client says its copy of the
  metadata is in step with the system (its `metaSettled` event) instead of 50 ms and 1.5 s after a change: a renamed
  room, a new or deleted node or an import shows in the topics as soon as the system's snapshot is read again, however
  long that takes.

## 3.10.0

### Added

- **openccu-lite on another host, without callbacks.** hm2mqtt connects to an openccu-lite elsewhere through the
  system's API ([occulite-client](https://github.com/hobbyquaker/occulite-client)): no callback server, no ports to
  open or publish, no `init` - the events arrive as a stream hm2mqtt opens, writes, `paramset` and the `rpc` topics go
  over the system's API. Every value the system has is a retained topic at connect, with the system's `ts` and `lc`;
  what the system does not keep itself is read once, paced. A value the system restored after its own restart that no
  device has reported since carries `"uncertain": true` in the `hm` block. Interfaces that come up later (hmipserver
  after rfd) are used without a restart.
- **Pairing instead of a token.** `hm2mqtt --pair <url>` shows a code, an administrator approves it on the system's
  Status page, and hm2mqtt stores the token and the fingerprint of the system's certificate in `occulite.json` in the
  state directory (mode `0600`); the certificate is pinned from then on. `--pair-on-start` does the same at the first
  start (docker). An API token (`--meta-token`, now also `--token`) works instead.
- **`--backend auto|ccu|openccu-lite`**: what `--ccu-address` is. `auto` (the default) asks the address once; an
  address that does not answer at all is never taken for a CCU for good - when openccu-lite answers there later,
  hm2mqtt restarts itself and connects through its API.

### Changed

- **On openccu-lite itself** (the addon) nothing changes for the user: the interface processes over the loopback as
  before, names, rooms and functions from the system's metadata API with its local token - now through
  occulite-client instead of a client of hm2mqtt's own. openccu-lite is recognised there without asking the network
  (`/VERSION`, as the addon's service script does), so an early start no longer depends on the system's web server.
- On openccu-lite the `rpc/#` topics are limited by the access the administrator approved; `--rpc-topics` makes the
  pairing ask for it.

## 3.9.1

### Fixed

- **Home Assistant logged an error for the HmIP-PS and for every device's maintenance channel.** The generic
  discovery layer announced the HmIP-PS's `PROCESS` enum as a `sensor` with `device_class: running` and the maintenance
  channel's `STICKY_UNREACH` as a `switch` with `device_class: problem` - classes only `binary_sensor` knows - and Home
  Assistant refused those components ("expected SensorDeviceClass …", "expected SwitchDeviceClass …") while it
  created the devices and their other entities. `STICKY_UNREACH` is no longer announced at all
  (UNREACH covers it), and a device class a platform does not accept is dropped from any component before
  it goes out; a test checks every component of every device of the fixture CCU against Home Assistant's device
  classes per platform.

### Changed

- **The tests run against hm-simulator 1.4** instead of 0.1.1 (the `overrides` block for its `homematic-xmlrpc` is
  gone with it). The old simulator's ReGa mock sent UTF-8 where the real ReGaHSS speaks ISO-8859-1, so non-ASCII
  names came back garbled there; the e2e test now uses a room named `Küche` to guard that.

## 3.9.0

### Added

- **Home Assistant creates a device in the room of its channels.** The discovery carries the room as the device's
  `suggested_area` - until now only when every channel of the device lay in one and the same room, so a device with
  channels in two rooms got no area. Now it is the room shared by all channels of the device that lie in a room,
  otherwise the room of the lowest-numbered channel that lies in one (a channel in several rooms counts with its
  first, a room of the device itself comes first); the rooms are the ReGa's on a CCU and the metadata API's on
  openccu-lite. New option `--ha-area` / `--no-ha-area` (on by default; also on the addon's settings page). Home
  Assistant applies the suggestion only when it first creates the device; a room changed later stays as assigned
  in Home Assistant.

## 3.8.4

### Fixed

- **Home Assistant: a device stayed unavailable while its `UNREACH` had never been published.** Every device's
  availability is `<name>/connected` **and** the device's `…:0/UNREACH`, and Home Assistant shows an entity as
  unavailable until each of its availability topics has delivered a value. hm2mqtt publishes `UNREACH` on a change
  (or at start with `--publish-cache`, which is off by default and not available on openccu-lite), so a device that
  never lost its radio link had no `UNREACH` on the broker — and all its entities were unavailable, although their
  states updated. With mqtt-interfaces-core 0.17.0 the `UNREACH` entry is left out of the discovery until a value has
  been published, and the device is announced again with it then. Found through a node-red-contrib-ccu user's report
  of the same pattern there — thank you!

## 3.8.3

### Changed

- **openccu-lite: an icon and a logo.** The addon manifest declares an icon and a logo with a dark variant
  (`www/icon.svg`, `www/logo.svg`, `www/logo-dark.svg`), so openccu-lite shows them in its addon menu, tab bar,
  Services rows, Addons page and catalogue instead of the addon's initial. The adapter is the same as in 3.8.2.

## 3.8.2

### Fixed

- **No HmIP-RF events after hmipserver restarted.** hmipserver keeps its subscribers over a restart: it calls
  `listDevices` and `newDevices` on them and answers their pings, but delivers no event to such a kept subscription
  until it is subscribed afresh. hm2mqtt kept waiting, and its ping watchdog never fired because the PONGs still
  arrived; states stopped until the next restart of hm2mqtt. A `listDevices` or `newDevices` call that does not follow
  hm2mqtt's own `init` now makes it subscribe again at once, and events are back within seconds. A device paired
  while hm2mqtt runs costs one such `init` as well.

## 3.8.1

### Changed

- **openccu-lite: Catalogue description updated.** The addon catalogue of openccu-lite describes hm2mqtt as "MQTT
  connection with configurable topics and payloads, Home Assistant auto discovery; follows the mqtt-smarthome
  convention." (and the same in German). Only the manifest's description changed; the adapter is the same as in 3.8.0.

## 3.8.0

### Changed

- **openccu-lite: the addon logs to the journal only.** hm2mqtt's output went to `var/hm2mqtt.log` (and `.1`) in the
  addon directory, on the SD card, as on a CCU. On openccu-lite it now goes to the journal as the unit
  `addon-hm2mqtt` (`journalctl -u addon-hm2mqtt`, the system's Log page), and an old file pair is removed at the
  first start. The settings page's log view reads the same lines through the system's log route with the addon's own
  API token; the manifest asks for `logs:read` for that. On a CCU3 and OpenCCU nothing changes.
- **openccu-lite: the settings page opens without `?sid=`.** The page and its CGIs take the session the system's gate
  sends as `X-Occulite-Session` and confirm it with the system (`/api/auth/v1/state`, a live session only, no API
  token); the manifest declares `ui.session_header`, so the system stops putting its legacy session alias into the
  page's address. `?sid=` works as before on a CCU, OpenCCU and an openccu-lite image without the header; on a CCU the
  header is never read.

## 3.7.0

### Changed

- **An interface that does not answer at the start is picked up as soon as it does.** With `--interfaces auto` (the
  addon's default) the ports were probed once at the start, and an interface process that was not up yet - hm2mqtt
  started before it, or it was restarting - stayed out until hm2mqtt was restarted. The interfaces the start probe
  missed are now probed again after 1, 2, 4 and 8 s, then every 15 s, and each one that answers is subscribed like the
  others; that also picks up a LAN gateway added later. The local-mode detection on a loopback address waits for the
  interface processes the same way, for up to two minutes, unless the CCU's usual ports answer there.
- **A failed `init` is retried after 1, 2, 4 and 8 s, then every 15 s** (was 2, 4, 8, 16 s, then every 30 s).
- **Waiting for an interface process that is still starting is no warning.** At the start, a port nobody listens on
  yet is logged once as info (_"nothing is listening on 127.0.0.1:32010 yet - retrying in 1 s (then up to every
  15 s)"_); a failed `init` after the interface was subscribed once, or any other error, is still a warning. An
  interface process that calls back a subscription of hm2mqtt's previous run before this run subscribed again (it
  remembers its clients across a restart) is logged as debug, not as _"call for unknown init id"_.
- **binrpc 4.3**: its client no longer doubles its reconnect attempts while rfd refuses the connection; a failed
  `init` over BIN-RPC connects afresh at the next attempt instead of waiting for the client's own reconnect timer.
- **openccu-lite: the addon starts early at boot.** Its manifest declares the start before `rfd` and `hmipserver`
  (`runtime.start: "early"`, `needs: ["rfd", "hmipserver"]`) beside `daemon: true`, so the system's Addons page shows it
  as declared.

## 3.6.2

### Changed

- **A failed `init` is retried after 2 s, 4 s, 8 s and 16 s, then every 30 s**, instead of every 30 s from the start.
  An interface process that answers a second after a failed attempt (hm2mqtt started before it, or the process was
  restarted) is used within seconds instead of up to half a minute later. The warning names the next attempt
  (_"init failed: connect ECONNREFUSED … - retrying in 2 s (then up to every 30 s)"_), still once per distinct error
  with debug lines after it, and a success after retries is logged with the number of attempts. The backoff starts
  over after every successful `init`.

## 3.6.1

### Fixed

- **Home Assistant refused every device hm2mqtt published.** The availability entries of the
  discovery payload carried `avty_tpl` — the shared one from the core and the `UNREACH` one of every
  device. Inside an entry of an `availability` list that key expands to `availability_template`,
  which Home Assistant's schema for such an entry does not allow (there the template is `val_tpl`),
  and the device payload is validated as a whole: HA logged "Invalid MQTT device discovery payload"
  through `homeassistant.components.mqtt.discovery` and created nothing of the device. Found on
  lgtv2mqtt ([#20](https://github.com/hobbyquaker/lgtv2mqtt/issues/20)), fixed in
  `mqtt-interfaces-core` 0.15.2 and here.
  **After updating**, clear the retained discovery messages once so nothing of the refused payloads
  is left: `mosquitto_sub -t 'homeassistant/device/hm2mqtt_#' -v` shows them, publishing an empty
  retained message to such a topic removes it.

## 3.6.0

### Added

- **hm2mqtt runs on [openccu-lite](https://github.com/hobbyquaker/openccu-lite)** — a CCU firmware
  without ReGaHSS. Names, rooms and functions come from the box's metadata API there, and nothing
  else changes: the topics, the `hm` block and every payload look exactly as they do on a CCU3,
  RaspberryMatic or OpenCCU. The box is recognised at start by one call to
  `GET /api/meta/v1/version` (no authentication, a CCU answers 404), so the same configuration
  works on both kinds of box and a backup moved from one to the other needs no edit. A box that
  did not answer at all is probed again every minute, so an openccu-lite that boots after hm2mqtt
  does not need a restart of the service.
- The names come as a snapshot and are then kept current from the box's event stream
  (`/api/meta/v1/events/sse`, reconnecting with `?since=<revision>`): a rename on the box is in
  the topics about a second later, without polling and without a restart. The store is cached in
  `meta.json` in the state directory, so a start without the box still has names. No new
  dependency — the stream is `node:http`.
- `--meta-token` (`HM2MQTT_META_TOKEN`) for the credential when hm2mqtt does not run on the box;
  on the box itself the read-only token in `/usr/local/etc/occulite/local-token` is used
  automatically. Without a valid credential hm2mqtt logs one line and runs on addresses, and
  picks the names up as soon as a token works. `--meta-url` overrides the base url behind a proxy.
- `<name>/info` says where names come from: `"names": "rega" | "occulite" | "addresses"`.

### Changed

- On openccu-lite one line at start names what a box without ReGaHSS cannot do — system
  variables, programs and the value cache. `--rega-poll-interval`, `--rega-poll-trigger`,
  `--publish-cache` and the sysvar/program topic templates stay accepted (and do nothing there),
  so one configuration serves both kinds of box. The README has the full list of what has no
  replacement.
- The ReGa path is untouched: on a CCU the behaviour, the log lines and the published messages are
  the same as in 3.5.2. Both providers now share the name-file and reverse-lookup code
  (`lib/names.js`).

### Fixed

- The end-to-end test could not run on a machine without mosquitto: aedes 1.x removed the default
  export it constructed (`Aedes.createBroker()` now).

## 3.5.2

### Fixed

- **Home Assistant discovery was broken by 3.5.0's topic rework.** The whole rendered status topic
  was handed to the core's `entity()` as an item, which prefixed `<name>/status/` and `<name>/set/`
  once more: most entities announced `hm/status/hm/status/…` as their state topic and every
  switchable entity a command topic under `hm/set/hm/status/…` — no state in HA, and switching did
  nothing. The topics are now set from the rendered templates directly, command topics from the
  _set_ template, and the tests assert the exact topics so a doubled prefix cannot pass again.
- **Addon: a password with spaces or shell characters broke the service.** The configuration is
  sourced by the service script's shell, but values were written unquoted — `my secret` became the
  command `secret`, and `$( )` in a value would have executed at start. Values are now shell-quoted
  on write and unquoted on read; a round-trip test sources the written file the way rc.d does.
- **Addon: names could not be saved on a CCU3.** `setnames.cgi` ran the bundled node without
  `ICU_DATA`, which the musl runtime needs to start at all — the JSON validation therefore failed
  for every input. The ICU environment now comes from one shared helper, used by every CGI that
  execs node (and the versions file has one parser instead of three).
- **Addon: switches for unset options showed the wrong state.** An option absent from the env file
  arrived as `undefined`, which did not count as "use the default" — ReGa, HA discovery and
  maintenance all showed as off on a fresh install while actually on. Unset now means the schema
  default, and the label says Aktiviert/Deaktiviert instead of an/aus.
- The deprecated `--item-template` options now log a deprecation warning, and no longer overwrite a
  `--topic-status`/`--topic-set` the user set explicitly — the conflict is named in the log instead.
- The plain mirror tree derives its items from the configured status template instead of assuming
  `<name>/status/…`, so a custom `--topic-status` no longer duplicates the prefix inside the tree.
- The positional forms below `<name>/set/` (`<address>/<datapoint>`, `rega/sync`, variable and
  program names) keep working when `--topic-set` moves elsewhere.
- A set template whose subscription overlaps the status tree (or equals it) is warned about at
  startup, and the bridge's own publications arriving through such a subscription are ignored
  instead of logged as errors on every message.
- An explicit `--ccu-tls` now prevents local mode from being probed into: a tunnel to a remote CCU
  via loopback no longer silently drops TLS and switches to the process ports. `--local` still
  forces it.

### Changed

- Local-mode detection probes its ports concurrently (one timeout instead of up to six in a row),
  and the addon UI pauses its status polling while the browser tab is hidden.
- Dead weight removed: the unused `channels` API command, the addon UI's unused tristate widget and
  language plumbing, and the unused classic item-template constants. The interface checkbox list is
  checked against `lib/interfaces.js` by the test suite.

## 3.5.1

### Changed

- **Addon UI: one bar.** Name, tabs, state and the buttons share the top bar — Konfiguration, Namen
  and Log are no longer a second row. A tab keeps its width when it becomes active (the weight no
  longer changes, only colour and underline), the log view uses the whole page, and the names editor
  has room around it.
- **German only.** A CCU is a German-market device, so the interface is German and the language
  switch is gone.

## 3.5.0

### Changed

- **Topics are configured whole, not as an "item".** `--topic-status` and `--topic-set` (and
  `--topic-sysvar-status`/`-set`, `--topic-program-status`/`-set`) render the entire topic, with
  `${prefix}` standing for the instance name:
  `${prefix}/status/${channelName|channel}/${datapoint}` is the default and renders exactly the
  topics hm2mqtt published before — nothing moves unless you move it. What is subscribed follows
  from the literal part of the `set` templates (`hm/set/#` by default), and incoming topics are
  resolved by looking up the whole topic, since a rendered level may contain slashes. The address
  form and the commands keep working below that literal part.
  `--item-template`, `--sysvar-item-template` and `--program-item-template` are deprecated and
  migrate into the matching pairs, so an existing configuration is unaffected.
  Home Assistant discovery publishes the same rendered topics, so changing a template re-announces
  the entities.
- **Addon UI: three tabs** — Konfiguration, Namen, Log — instead of panels toggled from the header.
  Service control, state and the language switch stay in the header above them.
- `--json-payloads` and `--hm-payload` are no longer offered in the addon UI: both are implied by
  the payload format, and three overlapping switches only invite combinations nobody wants. The CLI
  keeps them.

## 3.4.7

### Fixed

- The package test added in 3.4.6 failed the armv7l and aarch64 release jobs: it tried to execute
  the bundled node, which an x86_64 runner cannot do for an ARM binary. It now runs the binary only
  where the architectures match and inspects it otherwise. 3.4.6 was published to npm and ghcr but
  has no GitHub release and therefore no addon packages - use 3.4.7.

## 3.4.6

### Fixed

- **Addon: the configuration page was blank** (3.4.4 and 3.4.5). The WebUI reaches the CGIs through
  `/usr/local/etc/config/addons/www/hm2mqtt`, a symlink to the addon's `www` directory, so deriving
  the addon's location from the script's own path landed in the symlink's parent —
  `/usr/local/etc/config/addons/www` — and `index.html` could not be opened. The header had already
  been sent and the error went to stderr, which is why the browser showed a white page and no
  console error. `file normalize` had been resolving that symlink until it was replaced for Tcl 8.2
  in 3.4.4. The addon's install path is fixed by the installer, so it is simply known now.
- The test harness serves the CGIs through such a symlink, and a new package test unpacks the built
  package into the layout a CCU installs it into and calls the pages the way lighttpd does — both
  run in CI on every build. Neither existed before, which is why the source tree looked healthy
  while the installed addon was not.

## 3.4.5

### Fixed

- **Addon: the configuration page was blank in 3.4.4.** Replacing `file normalize` (Tcl 8.4) for the
  CCU3's 8.2 left the addon unable to work out where it lives when lighttpd invokes a CGI the way it
  does - as a bare filename, with the working directory set to the script's own. The resulting path
  was one level short, `index.html` could not be opened, and the error went to stderr where no
  browser sees it. The path is made absolute and its `./` segments collapsed, verified on the CCU3's
  own interpreter for all three invocation forms.
- The test harness now invokes the CGIs exactly as lighttpd does, relative and from the script's own
  directory. It had been passing absolute paths, which is why it never saw this.

## 3.4.4

### Fixed

- **Addon: the WebUI could not have worked on a CCU3.** Its firmware ships **Tcl 8.2.3** (1999), and
  the CGIs used `dict` (8.5), `eq`/`ne` in expressions (8.4), `string is` (8.3), `{*}` (8.5),
  `file normalize` (8.4) and `scan` without a variable (8.4) — every one a runtime error there. All
  of it is rewritten for 8.2 and verified by running it on the CCU3's own interpreter: session ids,
  spaces, umlauts and globs decode correctly, and `[exec …]` in a query string stays literal text.
  OpenCCU was unaffected — it has a current Tcl, which is why this only surfaced now.
- **Addon: the status line said "0 MB" and showed no uptime.** It asked `ps -o rss= -p <pid>`, and
  busybox `ps` has no `-p`, so both values silently fell back to nothing. Memory and uptime now come
  from `/proc/<pid>/status` and `/proc/<pid>/stat`, formatted as e.g. `142 MB · 4d 10h`.
- The test harness gained a guard against Tcl newer than 8.2 in the shipped scripts, and checks the
  memory and uptime values wherever `/proc` exists.

## 3.4.3

### Changed

- **Addon: the CCU connection is not a configuration any more.** On the CCU there is nothing to
  decide - the address is loopback, the interface processes are talked to directly (binrpc 32001 for
  rfd, 32000 for hs485d, hmipserver 32010, ReGa 8183), and those ports carry neither TLS nor
  authentication. So the address, `--local`, `--bidcos-binrpc`, the credentials and both TLS options
  are gone from the WebUI; `HM2MQTT_CCU_ADDRESS=127.0.0.1` and `HM2MQTT_LOCAL=true` ship
  preconfigured. What is left in that section is the one thing that is a choice: which interfaces to
  use.
- The interface probe behind "Schnittstellen ermitteln" now probes the ports the addon will actually
  connect to (the process ports in local mode), not the lighttpd proxies in front of them.

## 3.4.2

### Fixed

- **Addon: the service did not start** — `Error: ENOENT ... mkdir '/root/.hm2mqtt'`. hm2mqtt's state
  directory falls back to `$HOME/.hm2mqtt`, and on a CCU that is `/root` on a read-only rootfs. The
  addon now writes inside `/usr/local/addons/hm2mqtt` and nowhere else: `HM2MQTT_STATE_DIR` ships
  preconfigured in the addon's config, and the service script pins it, `HOME` and the XDG
  directories before starting - which also repairs installations whose config predates this.
- The state directory and the two callback addresses are no longer offered in the addon UI: on the
  CCU they are fixed (the interface processes call back over loopback), and an option a user can set
  but the addon overrides is worse than no option.
- Outside the addon too: a state directory that cannot be created now reports the path and what to
  set instead of an ENOENT stack trace - a read-only container filesystem hits the same thing.

### Added

- **Addon: a names editor.** `HM2MQTT_NAME_FILE` ships preconfigured
  (`/usr/local/addons/hm2mqtt/etc/names.json`) and is no longer an option in the UI; instead the
  WebUI has a **Namen** tab that edits the file directly. Saving validates the JSON twice - in the
  browser and, with the bundled node, in the addon before the file is replaced - because hm2mqtt
  reads it at startup and refuses to start on malformed JSON. The file survives addon updates, like
  the configuration.

## 3.4.1

### Fixed

- **Addon UI: "invalid session" on every action** (reported by @sikousikou on an OpenCCU x86_64 VM).
  The page itself opened, but saving the configuration or starting the service answered
  `{"error":"invalid session"}`: the UI builds its requests with `URLSearchParams`, which
  percent-encodes the `@` of a CCU session id (`@1234567890@` → `%401234567890%40`), and the CGIs
  never decoded the query string, so the session check never matched. Query parameters are decoded
  now.
- The decoder itself is written out instead of the usual tcl `regsub`+`subst` one-liner, which runs
  command substitution over its input — a query string containing `[…]` would have been executed.
  Both are covered by `addon/test/cgi-test.sh`.

## 3.4.0

### Added

- **hm2mqtt as a CCU addon**: an installable package for _Systemsteuerung → Zusatzsoftware_, for
  running hm2mqtt on the CCU itself instead of on a server — CCU3 with the official eQ-3 firmware,
  and OpenCCU on armv7l, aarch64 and x86_64. It brings its own Node.js and configures itself
  through a web UI in the CCU's WebUI: every option of the CLI in a form (generated from
  `--config-schema`, so it cannot fall behind), service control, log view, German and English.
  Everything lives in `/usr/local/addons/hm2mqtt` and refers only to itself — no `/usr/local/bin`
  symlinks, no PATH or profile changes, and another addon's Node.js is neither used nor disturbed.
  Built by `addon/build.sh`, attached to every release, marked `-beta` until an install on real
  hardware is confirmed.
- **`--local`**: when hm2mqtt runs on the CCU, it talks to the interface processes directly instead
  of through lighttpd — binrpc on 32001/32000 for BidCos-RF/Wired, hmipserver on 32010,
  VirtualDevices on 39292, ReGa on 8183 — which skips a proxy hop, the CCU's authentication and its
  firewall, and lets the callback servers bind loopback. The same behaviour node-red-contrib-ccu
  has. Detected by probing those ports when the address is local; `--no-local` forces the proxy
  ports. Nothing changes for the usual setup with a CCU somewhere on the network.

### Changed

- Requires mqtt-interfaces-core ^0.15.1, which fixes `--config-schema` and `--discover` truncating
  when their output goes to a pipe (`hm2mqtt --config-schema | jq` lost everything past 8 KB on
  macOS). Nothing else changes: no option was added, removed or altered by the six minor versions
  in between.

## 3.3.0

### Added

- **Finding the CCU on the network**: `--discover` broadcasts the eQ-3 discovery datagram (UDP 43439) and prints every CCU that answers — type, serial, firmware version and the interfaces
  whose ports are open — `--discover-json` for JSON, `--discover-timeout` for how long it
  listens. `-a auto` runs the same scan at start and uses the CCU it found; it refuses to start
  when none or several answer instead of bridging the wrong house.
- `--discover-address` for a CCU a router away (its own VLAN): names the CCU, another subnet's
  broadcast address, or a range to sweep (`172.16.24.0/24`).
- `-a auto` takes the CCU's dns name when it has one that round-trips, so a new dhcp lease does
  not break the instance; `--discover-ip` pins the address instead. `--install -a auto` persists
  what was found rather than leaving every service start to scan the network.
- `--config-schema` marks `ccu-address` with `x-discover: "network"`, so a management UI (she)
  can offer the scan when adding an instance.
- The probe and the reply layout come from [hm-discover](https://github.com/hobbyquaker/hm-discover),
  now expressed as a discovery hint for mqtt-interfaces-core 0.9 ([lib/discovery.js](lib/discovery.js));
  the interface ports it probes are the table `--interfaces auto` already used. Verified against a
  CCU3 (`eQ3-HmIP-CCU3-App`, firmware 3.87.6).

### Changed

- Requires mqtt-interfaces-core ^0.9.0.

## 3.2.1

### Added

- Docker images on `ghcr.io/hobbyquaker/hm2mqtt.js`, built for amd64, arm64 and armv7 by the
  release workflow on every tag (`x.y.z`, `x.y`, `latest`) — no `docker build` needed any more;
  `.dockerignore` added.

### Fixed

- The image creates `/data` owned by `node`: on a fresh volume docker created the mount point
  root-owned, so the state directory could not be written.

## 3.2.0

### Added

- Home Assistant discovery (ROADMAP §13): one HA device per Homematic device, roles from the
  paramset descriptions' `CONTROL` hints (switch, light, cover with tilt, climate for HM and HmIP
  thermostats, lock, event per key, contact/motion/smoke/water/presence sensors, energy and
  weather sensors, maintenance diagnostics) plus generic entities for every other datapoint
  (disabled by default, `--no-ha-generic`); availability from the bridge and `UNREACH`,
  `suggested_area` from the room. HmIP virtual receivers: first receiver controls, transmitter
  provides the state, receivers 2/3 disabled.
- `set/<channel>/LEVEL` accepts `OPEN`/`CLOSE`/`STOP`/`ON`/`OFF`; HM thermostats accept
  `set/<channel>/CONTROL_MODE` with `AUTO-MODE`/`MANU-MODE`/`BOOST-MODE`/`COMFORT-MODE`/
  `LOWERING-MODE`; key presses are also published as `status/<channel>/PRESS` (not retained).
- `--ignore` globs on `<interface>.<channel>.<datapoint>`.

## 3.1.0

### Changed

- `--payload plain|mqsh-basic|mqsh-extended` (default `mqsh-extended`) selects the status payload
  format like the `ccu-mqtt` node's payload option; `plain` publishes booleans as `0`/`1`.
  `--no-hm-payload` still works as an alias of `--payload mqsh-basic` but is hidden and deprecated.
  `<name>/info` reports the format as `payload`.

## 3.0.0

Rewrite on [mqtt-interfaces-core](https://github.com/hobbyquaker/mqtt-interfaces-core) as a
drop-in replacement for the `ccu-mqtt` node of
[node-red-contrib-ccu](https://github.com/rdmtc/node-red-contrib-ccu): same topics, same
payloads (`{val, ts, lc, hm}` with node-red-contrib-ccu's message as the `hm` block). The plan,
decisions and verification log are in ROADMAP.md; the README has the migration tables (Node-RED
flow → 3.0, 2.x → 3.0).

### Breaking

- ES module, Node.js ≥ 20.19; dependencies replaced (homematic-rega 2, homematic-xmlrpc 2,
  binrpc 3, mqtt-interfaces-core 0.7). `yalm`, `request`, `persist-json` are gone.
- Topics follow the Node-RED flow, not 2.x: `set/<variable|program>` instead of `rega/…`,
  `paramset/<channel>/<paramset>/<param>` instead of `param/…`, CCU interface names
  (`BidCos-RF`, `HmIP-RF`, `BidCos-Wired`, `VirtualDevices`, `CUxD`) instead of `rfd`/`hmip`/
  `hs485d`, `set/rega/sync` instead of `command/regasync`, `rpc/<interface>/<method>/<callid>`
  opt-in via `--rpc-topics`. `db/extend/…` (`--publish-metadata`) is dropped.
- Payloads are `{val, ts, lc, hm}`; `hm` carries every field of node-red-contrib-ccu's message
  (`channel`, `channelName`, `device`, `deviceType`, `channelType`, `datapointType`, `valueEnum`,
  `rooms`, `working`, `direction`, `stable`, …) plus `datapointUnit` and `datapointEnum`.
  `--no-hm-payload` leaves `{val, ts, lc}`, `--no-json-payloads` the bare value.
- `<name>/connected` is `2` only while every enabled interface is subscribed and the ReGa
  answers, `1` otherwise.
- `PRESS_*` and every other `ACTION` datapoint are published without retain.
- Options: `--ccu-address/-a` stays; everything else is new (`--interfaces`, `--ccu-tls`,
  `--ccu-username/--ccu-password`, `--listen-address`, `--init-address`, `--xmlrpc-port` 2126,
  `--binrpc-port` 2127, `--rega`, `--rega-poll-interval`, `--rega-poll-trigger`,
  `--rega-names-interval`, `--name-file`, `--item-template`, `--plain-tree`, `--publish-cache`,
  `--publish-counters`, `--duty-cycle-interval`, `--rpc-topics`, `--state-dir`) plus the shared
  options of the core (`--mqtt-url/-u`, `--name/-n`, `--verbosity/-v`, `--install`, …). Every
  option is also an environment variable `HM2MQTT_<OPTION>`.

### Added

- Interfaces BidCos-RF, BidCos-Wired, HmIP-RF, VirtualDevices (groups) and CUxD via XML-RPC or
  binrpc, with init subscription, ping/re-init supervision and a 30 s call timeout; an interface
  that fails `init` warns once and retries every 30 s. `--interfaces auto` probes the ports.
- Per-interface `status/interface/<iface>/connected`, rpc counters `status/counter/<iface>/rx|tx`,
  duty cycle (`DUTY_CYCLE`, `CARRIER_SENSE_LEVEL`, `CONNECTED`) of every RF adapter via
  `listBidcosInterfaces`.
- ReGa: names, rooms and functions (cached, re-read every hour and on `set/rega/sync`), variables
  and programs published at start and on change (poll every 30 s, or on a virtual button with
  `--rega-poll-trigger`), typed `set` with `ENUM` names.
- Paramset descriptions seeded from node-red-contrib-ccu's collection (2222 keys); missing
  `VALUES` descriptions fetched at 50 ms spacing, `MASTER` on demand, `LINK`/`SERVICE` never.
- `LEVEL_NOTWORKING` / `STATE_NOTWORKING` companions and the actuator wait-for-`WORKING` rule of
  node-red-contrib-ccu; last values persisted (`values.json`) for `valuePrevious`/`lc` across
  restarts.
- Item templates: `--item-template` (default `${channelName|channel}/${datapoint}`),
  `--sysvar-item-template`, `--program-item-template` with every `hm` field as placeholder and
  `|` fallbacks; `set` resolved through a reverse index (address form always accepted).
- `--plain-tree <level>`: the plain-payload mirror tree of the second `ccu-mqtt` node
  (booleans as `0`/`1`), `--publish-cache`: every datapoint value from the ReGa at start,
  `--name-file`: JSON overrides of ReGa names, `--rpc-topics`: arbitrary rpc calls with the
  answer on `response/<callid>`.
- `<name>/info`, `maintenance/set/loglevel` and `maintenance/set/restart`, `--config-schema`,
  systemd template unit `hm2mqtt@<name>` via `--install`/`--uninstall`, Dockerfile, `deploy.sh`.
- `scripts/compare-trees.js` (diff of two status trees for a parallel run) and
  `scripts/clean-retained.js` (list/clear retained topics for the cutover).
- Tests: 44 unit tests (fakes for the RPC libraries, timers, ReGa) and an end-to-end suite with
  hm-simulator and mosquitto (`npm run test:e2e`, also in CI).

### Fixed (compared with node-red-contrib-ccu 3.4)

- `paramset` values are cast by their own description and rejected when not writeable (the node
  compared `!(OPERATIONS) && 2` and cast with the wrong description).
- `datapointEnum`/`valueEnum` are filled from `VALUE_LIST` (the node read `ENUM`, which the
  interface processes never send).
- Events of channels without a ReGa name go to `<address>/<DATAPOINT>` instead of `//<DATAPOINT>`.
- The `rpc` topic works (the node configured it but had no handler).
