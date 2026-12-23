---
name: hass-panel
description: Add, remove, reorder or tweak the Home Assistant items (progress bars, light/switch toggles, thermostats, rooms) in Alexander's GNOME top bar extension (hass-panel). Trigger on requests like "add X to my top bar / panel", "show the dryer progress in the bar", "hide the battery", "move the printers left", or any mention of the hass-panel extension's entities.
---

# hass-panel items

Edit with `~/.claude/skills/hass-panel/hp.py` (alias `hp` below). It writes GSettings, and the running extension rebuilds **live**: no re-login, no reading the JSON or the extension source. Each command prints the changed item as one line; trust that output instead of running `ls` again.

```
hp ls                         # idx id type "label" icon | entity rem= status= hide=[..] +Ndetails | non-default flags
hp show ID                    # non-default fields as JSON
hp add bar|toggle|climate ID k=v ...  # pos=N to insert (0 = leftmost)
hp set ID k=v ...             # lists: k=a,b  k+=a  k-=a ; clear: k=
hp rm ID ... | hp mv ID POS
hp room [NAME|all]            # list rooms (* = selected) / select one
hp conf [k=v]                 # panel-box=left|center|right panel-index bar-width hover-delay ha-url allow-insecure-tls current-room
                              # room-switcher-position=start|end room-show-name=true|false item-padding=0..24 (12 = GNOME default)
                              # alternate-shade=none|lighter|darker alternate-strength=1..50 (% tint on every 2nd visible item)
                              # group-pill=true|false pill-color=CSS pill-border-color=CSS pill-border-width=0..4 pill-radius=0..99 pill-padding=0..24 pill-inset=0..10
hp dump > f.json | hp load f.json
```

## Fields (short aliases in brackets)
- **bar:** `entity`[e] numeric value 0…`max` (default 100). `remainingEntity`[rem] is a duration sensor in h, min or s, or a timestamp sensor for the end time. `statusEntity`[status] + `hideStates`[hide] is a comma list of states that hide the item. `hideZero` hides the item at 0. `panelText`[text] = percent|remaining|both|none. `colorMode`[color] = accent|level (level means red <20 %, yellow <50 %, green above). `details` is a list of extra entities shown in the hover popup. `barStyle`[style] = horizontal|vertical|circle (vertical and circle are compact, good for batteries; the popup always shows a horizontal bar). `camera`[cam] is a `camera.*` entity whose snapshot is shown in the popup, refreshed every 1.5 s while it is open (the printers use the Frigate cameras `camera.kobra_x` / `camera.kobra_4`).
- **toggle:** `entities`[es] is a list (light/switch/fan/input_boolean…). `icon` is used when any entity is on, `iconOff` when all are off. Clicking toggles the group; hovering shows per-entity switches, plus brightness and colour-temperature sliders for lights.
- **climate:** `entity`[e] is a `climate.*` entity. `panelText`[text] = current|target|both|none (temperatures next to the icon). The icon turns orange while heating and dims when off. The popup has the current temperature and humidity, −/+ for the target (by `target_temp_step`), HVAC mode buttons, a preset submenu and the `details` entities. The default click pins the popup; `click=toggle` switches between off and the last mode.
- **common:** `label`, `showLabel` (shows the label text in the panel), `icon`, `clickAction`[click] = default|toggle|device|history|url|popup|none, `clickUrl`[url], `room`. `yellowStates`[yellow] / `redStates`[red] are comma lists of states that color the whole item in the panel (red wins). A bar checks its `statusEntity` (else `entity`), a toggle any of its `entities`, a climate item its `entity`. An item with a `room` is shown only while that room (or "All rooms") is selected in the room switcher; an item without one is always shown. The switcher appears once any item has a room, and its rooms are the distinct `room` values in item order. Click or scroll on it to cycle, hover to pick. Room names are free text; reuse the HA area names (e.g. `Alexander Arbeitszimmer`) unless the user says otherwise.
- Room hiding and state hiding combine: an item in the selected room still hides when it is unavailable or matches `hide`.
- An item hides itself automatically when its main entity is unavailable or unknown, so don't add special handling for that.
- Icons: `mdi-thermostat mdi-radiator mdi-floor-plan mdi-printer-3d mdi-printer-3d-nozzle mdi-washing-machine mdi-dishwasher mdi-home-battery mdi-home-battery-outline mdi-battery mdi-solar-power mdi-lightbulb mdi-lightbulb-outline mdi-lightbulb-group mdi-lightbulb-group-outline mdi-fan mdi-power-socket-de mdi-toggle-switch mdi-thermometer mdi-water-boiler mdi-robot-vacuum mdi-gauge mdi-home-assistant`. A GNOME icon name or an absolute SVG path also works. For another MDI icon: `curl -sf https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/NAME.svg -o ~/.local/share/gnome-shell/extensions/hass-panel@alexanderkehr.local/icons/mdi-NAME-symbolic.svg`.

## Finding entity ids cheaply
Don't dump full states; attributes are huge (the printers have 60+ entities). List ids only with the HA MCP `render_template`:
```
{{ states.sensor | selectattr('entity_id','search','trockner|dryer') | rejectattr('entity_id','search','pro1pm|bermuda') | map(attribute='entity_id') | list }}
```
Use `states.sensor` for bars and `states.light` / `states.switch` for toggles; an unscoped `states` search also returns buttons, binary sensors and diagnostics.
Then check the few candidates with `spook__get_states` (exact ids, small `limit`) to read the state, unit and possible status values before choosing `hide`.

## Recipes
```
hp add bar dryer e=sensor.X_fortschritt rem=sensor.X_restzeit status=sensor.X_status hide=off,idle hideZero=true text=both icon=mdi-washing-machine label=Trockner
hp add bar solar e=sensor.Y_soc color=level icon=mdi-solar-power label=Solar
hp add toggle kueche es=light.a,light.b label=Küche pos=0
hp set kobrax details+=sensor.anycubic_kobra_x_druckgeschwindigkeit
hp set battery text=none          # bar only
hp set battery style=circle       # ring instead of a bar
hp add climate heizung e=climate.X text=both icon=mdi-radiator label=Heizung room="Alexander Arbeitszimmer"
hp set ambiente room="Alexander Arbeitszimmer"   # room= clears it
hp room "Alexander Arbeitszimmer"                 # hp room all = show everything
hp conf panel-box=left
```

## Rules
- Never read, print or set `ha-token` through chat. `hp conf` only reports set or EMPTY. The user pastes the token in the prefs window (`gnome-extensions prefs hass-panel@alexanderkehr.local`).
- Before a bulk change, run `hp dump > <scratchpad>/items-backup.json`.
- Changing the extension **code** (not items) needs a re-login on Wayland. The source is the git repo `~/hass-panel` (the installed extension and this skill are symlinks into it). Test code changes with `~/hass-panel/tests/headless/container.sh` before asking for a re-login.
