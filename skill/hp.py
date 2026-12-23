#!/usr/bin/env python3
"""hp — terse CLI for the hass-panel GNOME extension's items (GSettings, applies live).

  hp ls                          one line per item
  hp show ID                     non-default fields of one item (JSON)
  hp add bar|toggle|climate ID k=v ...   append (or insert with pos=N)
  hp set ID k=v ...              update; lists: k=a,b  k+=a  k-=a ; clear: k=
  hp rm ID ...                   remove
  hp mv ID POS                   move to 0-based position
  hp room [NAME|all]             list rooms / select the shown room
  hp conf [k=v ...]              layout/appearance/connection settings (hp conf lists them)
  hp dump | hp load FILE|-       raw JSON backup/restore
"""
import json, os, subprocess, sys

EXT = os.path.expanduser('~/.local/share/gnome-shell/extensions/hass-panel@alexanderkehr.local')
SCHEMA = 'org.gnome.shell.extensions.hass-panel'
GS = ['gsettings', '--schemadir', f'{EXT}/schemas']

COMMON = dict(label='', icon='', clickAction='default', clickUrl='', showLabel=False, room='',
              yellowStates='', redStates='')
DEFAULTS = {
    'bar': dict(COMMON, icon='mdi-gauge', entity='', remainingEntity='', statusEntity='', hideStates='',
                hideZero=False, max=100, colorMode='accent', panelText='percent', details=[], camera='',
                barStyle='horizontal'),
    'toggle': dict(COMMON, icon='mdi-lightbulb', iconOff='mdi-lightbulb-outline', entities=[]),
    'climate': dict(COMMON, icon='mdi-thermostat', entity='', panelText='current', details=[]),
}
ENUMS = {
    'clickAction': {'default', 'toggle', 'device', 'history', 'url', 'popup', 'none'},
    'colorMode': {'accent', 'level'},
    'panelText': {'percent', 'remaining', 'both', 'none'},
    'barStyle': {'horizontal', 'vertical', 'circle'},
}
TYPE_ENUMS = {('climate', 'panelText'): {'current', 'target', 'both', 'none'}}
ALIASES = {'rem': 'remainingEntity', 'status': 'statusEntity', 'hide': 'hideStates', 'text': 'panelText',
           'color': 'colorMode', 'click': 'clickAction', 'url': 'clickUrl', 'e': 'entity', 'es': 'entities',
           'cam': 'camera', 'style': 'barStyle', 'yellow': 'yellowStates', 'red': 'redStates'}
CONF = {'panel-box': 's', 'panel-index': 'i', 'bar-width': 'i', 'hover-delay': 'i', 'ha-url': 's',
        'allow-insecure-tls': 'b', 'current-room': 's', 'room-switcher-position': 's', 'room-show-name': 'b',
        'item-padding': 'i', 'alternate-shade': 's', 'alternate-strength': 'i', 'group-pill': 'b', 'pill-color': 's',
        'pill-border-color': 's', 'pill-border-width': 'i', 'pill-radius': 'i', 'pill-padding': 'i', 'pill-inset': 'i'}


def die(msg):
    sys.exit(f'error: {msg}')


def gs_get(key):
    return subprocess.run(GS + ['get', SCHEMA, key], check=True, capture_output=True, text=True).stdout.strip()


def gs_set(key, value):
    subprocess.run(GS + ['set', SCHEMA, key, value], check=True)


def load():
    raw = gs_get('items')
    # gsettings prints a GVariant string literal
    import ast
    return json.loads(ast.literal_eval(raw.removeprefix('@s ')) or '[]')


def save(items):
    gs_set('items', json.dumps(items, ensure_ascii=False, separators=(',', ':')))


def find(items, iid):
    for i, it in enumerate(items):
        if it.get('id') == iid:
            return i
    die(f'no item {iid!r}; ids: {", ".join(x.get("id", "?") for x in items)}')


def coerce(item, key, op, val):
    t = item.get('type', 'bar')
    key = ALIASES.get(key, key)
    if key not in DEFAULTS[t]:
        die(f'{t} has no field {key!r}; fields: {", ".join(DEFAULTS[t])}')
    d = DEFAULTS[t][key]
    if isinstance(d, list):
        cur = list(item.get(key, []))
        vals = [v.strip() for v in val.split(',') if v.strip()]
        if op == '+=':
            cur += [v for v in vals if v not in cur]
        elif op == '-=':
            cur = [v for v in cur if v not in vals]
        else:
            cur = vals
        return key, cur
    if op != '=':
        die(f'{key} is not a list')
    if isinstance(d, bool):
        if val.lower() not in ('true', 'false', '1', '0', 'yes', 'no', 'on', 'off'):
            die(f'{key} wants true/false')
        return key, val.lower() in ('true', '1', 'yes', 'on')
    if isinstance(d, (int, float)) and not isinstance(d, bool):
        try:
            return key, float(val) if '.' in val else int(val)
        except ValueError:
            die(f'{key} wants a number')
    allowed = TYPE_ENUMS.get((t, key), ENUMS.get(key))
    if allowed and val not in allowed:
        die(f'{key} must be one of {sorted(allowed)}')
    return key, val


def apply_kv(item, args):
    for a in args:
        for op in ('+=', '-=', '='):
            if op in a:
                k, v = a.split(op, 1)
                break
        else:
            die(f'expected k=v, got {a!r}')
        k, v = coerce(item, k.strip(), op, v)
        item[k] = v


def line(i, it):
    t = it.get('type', 'bar')
    lab = it.get('label') or '-'
    if t == 'toggle':
        body = ','.join(it.get('entities', []))
    elif t == 'climate':
        body = it.get('entity', '')
        if it.get('details'):
            body += f" +{len(it['details'])}details"
    else:
        body = it.get('entity', '')
        if it.get('remainingEntity'):
            body += f" rem={it['remainingEntity']}"
        if it.get('statusEntity'):
            body += f" status={it['statusEntity']}"
        if it.get('hideStates'):
            body += f" hide=[{it['hideStates']}]"
        if it.get('details'):
            body += f" +{len(it['details'])}details"
        if it.get('camera'):
            body += f" cam={it['camera']}"
    flags = [f'{k}={v}' for k, v in it.items()
             if k in ('hideZero', 'showLabel', 'colorMode', 'panelText', 'clickAction', 'max', 'barStyle')
             and k in DEFAULTS[t] and v != DEFAULTS[t][k]]
    for color in ('yellow', 'red'):
        if it.get(f'{color}States'):
            body += f" {color}=[{it[f'{color}States']}]"
    room = f" @{it['room']}" if it.get('room') else ''
    return f"{i} {it.get('id')} {t}{room} \"{lab}\" {it.get('icon', '')} | {body}" + (f" | {' '.join(flags)}" if flags else '')


def main(argv):
    if not argv or argv[0] in ('-h', '--help', 'help'):
        print(__doc__.strip())
        return
    cmd, args = argv[0], argv[1:]

    if cmd == 'conf':
        if not args:
            for k in CONF:
                print(f'{k}={gs_get(k)}')
            print(f"ha-token={'set' if gs_get('ha-token') not in ("''", '') else 'EMPTY'}")
            return
        for a in args:
            k, _, v = a.partition('=')
            if k not in CONF:
                die(f'conf keys: {", ".join(CONF)} (token: set it in prefs, never via chat)')
            gs_set(k, v if CONF[k] != 's' else json.dumps(v))
        print('ok')
        return

    items = load()

    if cmd == 'room':
        rooms = list(dict.fromkeys(it['room'] for it in items if it.get('room')))
        if args:
            name = '' if args[0] == 'all' else args[0]
            if name and name not in rooms:
                die(f'no room {name!r}; rooms: {", ".join(rooms) or "(none: set room= on items)"}')
            gs_set('current-room', json.dumps(name))
        import ast
        cur = ast.literal_eval(gs_get('current-room'))
        for r in rooms:
            print(('* ' if r == cur else '  ') + r + f" ({sum(1 for it in items if it.get('room') == r)} items)")
        print(('* ' if cur not in rooms else '  ') + 'all')
        return

    if cmd == 'ls':
        print('\n'.join(line(i, it) for i, it in enumerate(items)) or '(no items)')
    elif cmd == 'show':
        it = items[find(items, args[0])]
        t = it.get('type', 'bar')
        print(json.dumps({k: v for k, v in it.items() if k in ('id', 'type') or v != DEFAULTS[t].get(k)},
                         ensure_ascii=False))
    elif cmd == 'add':
        if len(args) < 2 or args[0] not in DEFAULTS:
            die('usage: hp add bar|toggle|climate ID k=v ...')
        t, iid, kv = args[0], args[1], args[2:]
        if any(x.get('id') == iid for x in items):
            die(f'id {iid!r} exists')
        pos = len(items)
        rest = []
        for a in kv:
            if a.startswith('pos='):
                pos = int(a[4:])
            else:
                rest.append(a)
        it = dict(DEFAULTS[t], id=iid, type=t)
        apply_kv(it, rest)
        items.insert(pos, it)
        save(items)
        print(line(pos, it))
    elif cmd == 'set':
        i = find(items, args[0])
        apply_kv(items[i], args[1:])
        save(items)
        print(line(i, items[i]))
    elif cmd == 'rm':
        for iid in args:
            items.pop(find(items, iid))
        save(items)
        print('ok')
    elif cmd == 'mv':
        it = items.pop(find(items, args[0]))
        items.insert(int(args[1]), it)
        save(items)
        print('\n'.join(line(i, x) for i, x in enumerate(items)))
    elif cmd == 'dump':
        print(json.dumps(items, ensure_ascii=False, indent=1))
    elif cmd == 'load':
        data = json.load(sys.stdin if args[0] == '-' else open(args[0]))
        if not isinstance(data, list):
            die('expected a JSON array')
        save(data)
        print(f'ok ({len(data)} items)')
    else:
        die(f'unknown command {cmd!r}; see hp help')


if __name__ == '__main__':
    main(sys.argv[1:])
