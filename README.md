# hass-panel

A GNOME Shell 51 extension that puts Home Assistant entities in the top bar: progress bars (3D printers, washing machine, dishwasher, battery…; horizontal, vertical or as a ring), light/switch toggles and thermostats.

![Top bar with a 3D printer, washing machine, battery, lights and thermostat](docs/images/panel.png)

<p>
  <img src="docs/images/popup-printer.png" width="300" valign="top" alt="3D printer popup with progress, camera snapshot and print details">
  <img src="docs/images/popup-lights.png" width="230" valign="top" alt="Lights popup with switches, brightness and colour temperature sliders">
  <img src="docs/images/popup-climate.png" width="230" valign="top" alt="Thermostat popup with target temperature, modes and presets">
</p>

<sub>Screenshots from the headless integration test, with mock data.</sub>

| Interaction | Effect |
|---|---|
| Left-click | Primary action (bars: open the HA device page; toggles: toggle the group; thermostats: pin the popup). Configurable per item. |
| Hover | Popup with details and controls (switches, brightness/colour-temperature sliders) |
| Right-click | Pinned popup (closes on Esc or a click outside) |
| Middle-click | Open in Home Assistant |

All items sit next to each other in one group. Under Appearance in the prefs you can set the space around items, tint every second item lighter or darker (to tell items apart when spacing is tight), and draw a pill around the whole group (background, outline, radius, padding and inset are configurable).

Items can be assigned to a room. Once any item has a room, a room switcher appears in the panel (click or scroll to cycle, hover to pick, or choose "All rooms"). It sits before or after the items, and can show just its icon. Items in other rooms are hidden; items without a room are always shown.

Any item can turn yellow or red as a whole while its entity is in a given state (e.g. a 3D printer that is `paused`). Bars check the status entity if set, otherwise the value entity.

Items whose entity is `unavailable`/`unknown` hide themselves. Bars can also hide on given status states (`idle`, `not_running`…) or at 0 %. Updates arrive live over the Home Assistant WebSocket API (`subscribe_entities`), and the client reconnects with backoff.

## Layout

```
extension/   the extension (uuid hass-panel@alexanderkehr.local)
  lib/haClient.js   WebSocket client (libsoup 3)
  lib/items.js      item model + formatting (shared with prefs, unit tested)
skill/       Claude Code skill + `hp.py` CLI for editing items
tests/unit/  node:test (items.js) and unittest (hp.py)
tests/headless/  GNOME Shell --headless integration test with a mock Home Assistant
scripts/     install.sh (dev symlinks) and pack.sh (zip)
```

## Install

Development (symlinks, so the repo is the live copy):

```sh
scripts/install.sh            # links the extension + ~/.claude/skills/hass-panel
# log out and back in once (Wayland), then:
gnome-extensions prefs hass-panel@alexanderkehr.local   # URL + long-lived token
```

From a release: download the zip from the project's Releases page, then run `gnome-extensions install --force <zip>` and log out and back in.

## Configure items

- In the prefs window: Items tab.
- From the CLI (applies live): `skill/hp.py ls`, `hp add bar dryer e=sensor.x rem=sensor.y hideZero=true`, `hp set ID k=v`, `hp rm ID`, `hp mv ID POS`. See `skill/SKILL.md`.

## Tests

```sh
npm ci && npm run lint && npm test                        # JS lint + unit tests
python3 -m unittest discover -s tests/unit -p 'test_*.py'  # hp.py
tests/headless/container.sh                               # integration (podman, Fedora 45)
```

The integration test starts `gnome-shell --headless` with a private session and system bus, keyfile GSettings and temporary XDG directories, so it never touches your session. It runs against `tests/headless/mock-ha.js`. A driver extension moves a virtual pointer, checks hover, click, pinning, service calls, disable/enable and auth failure, and writes screenshots and logs to `tests/headless/out/`.

Code changes need a re-login on Wayland; item and settings changes apply live.

## CI/CD

`.gitlab-ci.yml`: lint + unit tests → headless integration test (screenshots as artifacts) → zip package. Pushing a tag `vX.Y.Z` uploads the zip to the generic package registry and creates a GitLab release.

GitHub is a one-way push mirror of the GitLab repo. `.github/workflows/ci.yml` runs the same jobs there and attaches the zip to a GitHub release on tags. Keep both files in step, and push only to GitLab.

## License

Copyright (C) 2026 Alexander Kehr. Licensed under the GNU General Public License, version 3 or (at your option) any later version (`GPL-3.0-or-later`); see [LICENSE](LICENSE). The icons listed under Credits keep their own license.

## Credits

Icons in `extension/icons/` are from [Material Design Icons](https://pictogrammers.com/library/mdi/) (Apache License 2.0).
