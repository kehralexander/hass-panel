---
name: hass-panel
description: Add, remove, reorder or tweak the Home Assistant items (progress bars, light/switch toggles) in Alexander's GNOME top bar extension (hass-panel). Trigger on requests like "add X to my top bar / panel", "show the dryer progress in the bar", "hide the battery", "move the printers left", or any mention of the hass-panel extension's entities.
---

# hass-panel items

Edit with `~/.claude/skills/hass-panel/hp.py` (alias `hp` below). It writes GSettings, and the running extension rebuilds **live**: no re-login, no reading the JSON or the extension source. Each command prints the changed item as one line; trust that output instead of running `ls` again.

```
hp ls                         # idx id type "label" icon | entity rem= status= hide=[..] +Ndetails | non-default flags
hp show ID                    # non-default fields as JSON
hp add bar|toggle ID k=v ...  # pos=N to insert (0 = leftmost)
hp set ID k=v ...             # lists: k=a,b  k+=a  k-=a ; clear: k=
hp rm ID ... | hp mv ID POS
hp conf [k=v]                 # panel-box=left|center|right panel-index bar-width hover-delay ha-url allow-insecure-tls
hp dump > f.json | hp load f.json
```

## Fields (short aliases in brackets)
- **bar:** `entity`[e] numeric value 0…`max` (default 100). `remainingEntity`[rem] is a duration sensor in h, min or s, or a timestamp sensor for the end time. `statusEntity`[status] + `hideStates`[hide] is a comma list of states that hide the item. `hideZero` hides the item at 0. `panelText`[text] = percent|remaining|both|none. `colorMode`[color] = accent|level (level means red <20 %, yellow <50 %, green above). `details` is a list of extra entities shown in the hover popup.
- **toggle:** `entities`[es] is a list (light/switch/fan/input_boolean…). `icon` is used when any entity is on, `iconOff` when all are off. Clicking toggles the group; hovering shows per-entity switches, plus brightness and colour-temperature sliders for lights.
- **common:** `label`, `showLabel` (shows the label text in the panel), `icon`, `clickAction`[click] = default|toggle|device|history|url|popup|none, `clickUrl`[url].
- An item hides itself automatically when its main entity is unavailable or unknown, so don't add special handling for that.
- Icons: `mdi-printer-3d mdi-printer-3d-nozzle mdi-washing-machine mdi-dishwasher mdi-home-battery mdi-home-battery-outline mdi-battery mdi-solar-power mdi-lightbulb mdi-lightbulb-outline mdi-lightbulb-group mdi-lightbulb-group-outline mdi-fan mdi-power-socket-de mdi-toggle-switch mdi-thermometer mdi-water-boiler mdi-robot-vacuum mdi-gauge mdi-home-assistant`. A GNOME icon name or an absolute SVG path also works. For another MDI icon: `curl -sf https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/NAME.svg -o ~/.local/share/gnome-shell/extensions/hass-panel@alexanderkehr.local/icons/mdi-NAME-symbolic.svg`.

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
hp conf panel-box=left
```

## Rules
- Never read, print or set `ha-token` through chat. `hp conf` only reports set or EMPTY. The user pastes the token in the prefs window (`gnome-extensions prefs hass-panel@alexanderkehr.local`).
- Before a bulk change, run `hp dump > <scratchpad>/items-backup.json`.
- Changing the extension **code** (not items) needs a re-login on Wayland. The source is the git repo `~/hass-panel` (the installed extension and this skill are symlinks into it). Test code changes with `~/hass-panel/tests/headless/container.sh` before asking for a re-login.
