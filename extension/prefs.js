import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Soup from 'gi://Soup?version=3.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    ITEM_TYPES, CLICK_ACTIONS, PANEL_TEXT, COLOR_MODES, BUNDLED_ICONS, BAR_STYLES, CLIMATE_TEXT,
    parseItems, newItem, normalizeItem, splitList, itemRooms,
} from './lib/items.js';

let EXT_DIR = '';
const bundledIcon = name => new Gio.FileIcon({file: Gio.File.new_for_path(`${EXT_DIR}/icons/${name}-symbolic.svg`)});

// ------------------------------------------------------------------ HA REST (prefs only)

function haGet(settings, path) {
    const base = settings.get_string('ha-url').trim().replace(/\/+$/, '');
    const token = settings.get_string('ha-token').trim();
    return new Promise((resolve, reject) => {
        if (!base || !token) {
            reject(new Error('URL and token are required'));
            return;
        }
        let msg;
        try {
            msg = Soup.Message.new('GET', `${base}${path}`);
        } catch (e) {
            reject(new Error(`Invalid URL: ${e.message}`));
            return;
        }
        if (!msg) {
            reject(new Error('Invalid URL'));
            return;
        }
        msg.request_headers.append('Authorization', `Bearer ${token}`);
        if (settings.get_boolean('allow-insecure-tls'))
            msg.connect('accept-certificate', () => true);
        const session = new Soup.Session({timeout: 15});
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                const status = msg.get_status();
                if (status !== 200) {
                    reject(new Error(`HTTP ${status} ${msg.get_reason_phrase() ?? ''}`.trim()));
                    return;
                }
                resolve(JSON.parse(new TextDecoder().decode(bytes.toArray())));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ------------------------------------------------------------------ small widgets

function comboRow(title, choices, current, onChange) {
    const keys = Object.keys(choices);
    const row = new Adw.ComboRow({
        title,
        model: Gtk.StringList.new(Object.values(choices)),
        selected: Math.max(0, keys.indexOf(current)),
    });
    row.connect('notify::selected', () => onChange(keys[row.selected]));
    return row;
}

function entryRow(title, text, onChange) {
    const row = new Adw.EntryRow({title, text: text ?? ''});
    row.connect('changed', () => onChange(row.text));
    return row;
}

function switchRow(title, subtitle, active, onChange) {
    const row = new Adw.SwitchRow({title, subtitle: subtitle ?? '', active: !!active});
    row.connect('notify::active', () => onChange(row.active));
    return row;
}

/**
 * Entry row with a search button that pops up a filterable entity list.
 * multi=true appends to a comma separated list instead of replacing.
 */
function entityRow(title, text, entitiesPromise, {multi = false, domains = null, subtitle = ''} = {}, onChange) {
    const row = entryRow(title, text, onChange);
    if (subtitle)
        row.tooltip_text = subtitle;

    const button = new Gtk.MenuButton({
        icon_name: multi ? 'list-add-symbolic' : 'system-search-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: multi ? 'Add entity' : 'Pick entity',
        css_classes: ['flat'],
    });
    const popover = new Gtk.Popover();
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6, margin_top: 6, margin_bottom: 6, margin_start: 6, margin_end: 6});
    const search = new Gtk.SearchEntry({placeholder_text: 'Search entities…'});
    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
    const scroller = new Gtk.ScrolledWindow({
        child: list, min_content_height: 320, min_content_width: 460,
        hscrollbar_policy: Gtk.PolicyType.NEVER,
    });
    const status = new Gtk.Label({css_classes: ['dim-label'], wrap: true, xalign: 0});
    box.append(search);
    box.append(status);
    box.append(scroller);
    popover.child = box;
    button.popover = popover;
    row.add_suffix(button);

    const fill = async () => {
        let child;
        while ((child = list.get_first_child()))
            list.remove(child);
        let states;
        try {
            states = await entitiesPromise();
        } catch (e) {
            status.label = `Could not load entities: ${e.message}`;
            return;
        }
        const q = search.text.trim().toLowerCase();
        const matches = states.filter(st => {
            if (domains && !domains.includes(st.entity_id.split('.')[0]))
                return false;
            if (!q)
                return true;
            const hay = `${st.entity_id} ${st.attributes?.friendly_name ?? ''}`.toLowerCase();
            return q.split(/\s+/).every(w => hay.includes(w));
        });
        status.label = matches.length > 100 ? `${matches.length} matches — showing 100, refine the search` : `${matches.length} matches`;
        for (const st of matches.slice(0, 100)) {
            const unit = st.attributes?.unit_of_measurement ?? '';
            const r = new Adw.ActionRow({
                title: GLib.markup_escape_text(st.attributes?.friendly_name ?? st.entity_id, -1),
                subtitle: GLib.markup_escape_text(`${st.entity_id}  ·  ${st.state}${unit ? ` ${unit}` : ''}`, -1),
                activatable: true,
            });
            r.connect('activated', () => {
                if (multi) {
                    const ids = splitList(row.text);
                    if (!ids.includes(st.entity_id))
                        ids.push(st.entity_id);
                    row.text = ids.join(', ');
                } else {
                    row.text = st.entity_id;
                }
                popover.popdown();
            });
            list.append(r);
        }
    };
    search.connect('search-changed', fill);
    popover.connect('show', () => {
        search.text = '';
        fill();
        search.grab_focus();
    });
    return row;
}

function iconRow(title, text, onChange) {
    const row = entryRow(title, text, onChange);
    row.tooltip_text = 'A bundled icon (mdi-…), a system icon name, or an absolute path to an SVG/PNG';
    const button = new Gtk.MenuButton({icon_name: 'view-grid-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'], tooltip_text: 'Bundled icons'});
    const flow = new Gtk.FlowBox({max_children_per_line: 5, selection_mode: Gtk.SelectionMode.NONE, margin_top: 6, margin_bottom: 6, margin_start: 6, margin_end: 6});
    const popover = new Gtk.Popover({child: flow});
    for (const name of BUNDLED_ICONS) {
        const b = new Gtk.Button({
            child: new Gtk.Image({gicon: bundledIcon(name), pixel_size: 24}),
            tooltip_text: name,
            css_classes: ['flat'],
        });
        b.connect('clicked', () => {
            row.text = name;
            popover.popdown();
        });
        flow.append(b);
    }
    button.popover = popover;
    row.add_suffix(button);
    return row;
}

/** Free-text room entry with a menu of the rooms other items already use. */
function roomRow(text, rooms, onChange) {
    const row = entryRow('Room (optional)', text, onChange);
    row.tooltip_text = 'Shown only while this room is selected in the panel\'s room switcher. Empty = always shown.';
    const button = new Gtk.MenuButton({icon_name: 'pan-down-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'], tooltip_text: 'Existing rooms'});
    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
    const popover = new Gtk.Popover({child: list});
    popover.connect('show', () => {
        let child;
        while ((child = list.get_first_child()))
            list.remove(child);
        const known = rooms();
        if (!known.length)
            list.append(new Adw.ActionRow({title: 'No rooms yet — type a name'}));
        for (const room of known) {
            const r = new Adw.ActionRow({title: GLib.markup_escape_text(room, -1), activatable: true});
            r.connect('activated', () => {
                row.text = room;
                popover.popdown();
            });
            list.append(r);
        }
    });
    button.popover = popover;
    row.add_suffix(button);
    return row;
}

// ------------------------------------------------------------------ preferences

export default class HassPanelPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        EXT_DIR = this.path;
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(720, 820);
        window.search_enabled = true;

        // entity list cache for pickers
        let entitiesCache = null;
        const entities = () => {
            entitiesCache ??= haGet(settings, '/api/states')
                .then(list => list.sort((a, b) => a.entity_id.localeCompare(b.entity_id)))
                .catch(e => {
                    entitiesCache = null;
                    throw e;
                });
            return entitiesCache;
        };
        const invalidateEntities = () => (entitiesCache = null);

        window.add(this._itemsPage(settings, entities));
        window.add(this._connectionPage(settings, invalidateEntities));
    }

    // -------------------------------------------------------------- items

    _itemsPage(settings, entities) {
        const page = new Adw.PreferencesPage({title: 'Items', icon_name: 'view-list-symbolic'});
        let items = parseItems(settings.get_string('items'));

        let saveId = 0;
        const flush = () => {
            if (saveId)
                GLib.source_remove(saveId);
            saveId = 0;
            settings.set_string('items', JSON.stringify(items));
        };
        const save = () => {
            if (saveId)
                GLib.source_remove(saveId);
            saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                saveId = 0;
                flush();
                return GLib.SOURCE_REMOVE;
            });
        };
        page.connect('unrealize', () => saveId && flush());

        const addMenu = new Gio.Menu();
        for (const [type, label] of Object.entries(ITEM_TYPES))
            addMenu.append(label, `items.add::${type}`);
        const addButton = new Gtk.MenuButton({
            icon_name: 'list-add-symbolic',
            menu_model: addMenu,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Add item',
        });
        const actions = new Gio.SimpleActionGroup();
        const addAction = new Gio.SimpleAction({name: 'add', parameter_type: new GLib.VariantType('s')});
        actions.add_action(addAction);
        page.insert_action_group('items', actions);

        let group = null;
        const rebuild = (expandId = null) => {
            if (group) {
                group.header_suffix = null;
                page.remove(group);
            }
            group = new Adw.PreferencesGroup({
                title: 'Panel items',
                description: 'Left to right as they appear in the top bar. Click → primary action, hover → details and controls, right-click → pinned popup, middle-click → open in Home Assistant.',
                header_suffix: addButton,
            });
            page.add(group);
            if (!items.length) {
                group.add(new Adw.ActionRow({title: 'No items yet', subtitle: 'Use + to add a progress bar or a toggle.'}));
                return;
            }
            const rooms = () => itemRooms(items);
            items.forEach((item, idx) => group.add(this._itemRow(item, idx, items.length, entities, rooms, {
                changed: save,
                move: delta => {
                    const j = idx + delta;
                    [items[idx], items[j]] = [items[j], items[idx]];
                    flush();
                    rebuild(item.id);
                },
                remove: () => {
                    items.splice(idx, 1);
                    flush();
                    rebuild();
                },
                retype: type => {
                    items[idx] = normalizeItem({...newItem(type), id: item.id, label: item.label, room: item.room});
                    flush();
                    rebuild(item.id);
                },
            }, item.id === expandId)));
        };
        addAction.connect('activate', (_a, param) => {
            const item = newItem(param.unpack());
            items.push(item);
            flush();
            rebuild(item.id);
        });

        // External changes (e.g. gsettings set) → reload.
        settings.connect('changed::items', () => {
            if (saveId)
                return;
            const fresh = settings.get_string('items');
            if (fresh !== JSON.stringify(items)) {
                items = parseItems(fresh);
                rebuild();
            }
        });

        rebuild();
        return page;
    }

    _itemRow(item, idx, count, entities, rooms, cb, expanded) {
        const describe = () => item.label || item.entity || item.entities?.join(', ') || '(unnamed)';
        const subtitle = () => GLib.markup_escape_text(item.room ? `${ITEM_TYPES[item.type]} · ${item.room}` : ITEM_TYPES[item.type], -1);
        const exp = new Adw.ExpanderRow({
            title: GLib.markup_escape_text(describe(), -1),
            subtitle: subtitle(),
            expanded,
        });
        exp.add_prefix(item.icon?.startsWith('mdi-')
            ? new Gtk.Image({gicon: bundledIcon(item.icon)})
            : new Gtk.Image({icon_name: item.icon || 'image-missing-symbolic'}));

        const set = (key, value) => {
            item[key] = value;
            exp.title = GLib.markup_escape_text(describe(), -1);
            exp.subtitle = subtitle();
            cb.changed();
        };

        // header buttons
        const up = new Gtk.Button({icon_name: 'go-previous-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'], sensitive: idx > 0, tooltip_text: 'Move left'});
        const down = new Gtk.Button({icon_name: 'go-next-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'], sensitive: idx < count - 1, tooltip_text: 'Move right'});
        const del = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat', 'error'], tooltip_text: 'Remove'});
        up.connect('clicked', () => cb.move(-1));
        down.connect('clicked', () => cb.move(1));
        del.connect('clicked', () => cb.remove());
        // ExpanderRow packs suffixes right-to-left
        exp.add_suffix(del);
        exp.add_suffix(down);
        exp.add_suffix(up);

        exp.add_row(comboRow('Type', ITEM_TYPES, item.type, t => t !== item.type && cb.retype(t)));
        exp.add_row(entryRow('Label', item.label, v => set('label', v)));
        exp.add_row(roomRow(item.room, rooms, v => set('room', v.trim())));

        if (item.type === 'bar') {
            exp.add_row(entityRow('Value entity (0…max)', item.entity, entities, {}, v => set('entity', v.trim())));
            const max = new Adw.SpinRow({
                title: 'Maximum value',
                subtitle: '100 for percentages',
                adjustment: new Gtk.Adjustment({lower: 0.001, upper: 1e9, step_increment: 1, page_increment: 10, value: item.max}),
                digits: 0,
            });
            max.connect('notify::value', () => set('max', max.value));
            exp.add_row(max);
            exp.add_row(entityRow('Remaining-time entity (optional)', item.remainingEntity, entities,
                {subtitle: 'Duration sensor (h / min / s) or a timestamp sensor for the end time'}, v => set('remainingEntity', v.trim())));
            exp.add_row(entityRow('Status entity (optional)', item.statusEntity, entities, {}, v => set('statusEntity', v.trim())));
            const hide = entryRow('Hide while status is (comma separated)', item.hideStates, v => set('hideStates', v));
            hide.tooltip_text = 'E.g. "idle, offline". The item is also hidden whenever the value entity is unavailable/unknown.';
            exp.add_row(hide);
            exp.add_row(switchRow('Hide at 0', 'Useful for appliances that report 0 % when idle', item.hideZero, v => set('hideZero', v)));
            exp.add_row(comboRow('Style in the panel', BAR_STYLES, item.barStyle, v => set('barStyle', v)));
            exp.add_row(comboRow('Text next to the bar', PANEL_TEXT, item.panelText, v => set('panelText', v)));
            exp.add_row(comboRow('Bar color', COLOR_MODES, item.colorMode, v => set('colorMode', v)));
            exp.add_row(entityRow('Extra entities in popup', item.details.join(', '), entities, {multi: true}, v => set('details', splitList(v))));
            exp.add_row(entityRow('Camera in popup (optional)', item.camera, entities,
                {domains: ['camera'], subtitle: 'Snapshot refreshed every 1.5 s while the popup is open'}, v => set('camera', v.trim())));
            exp.add_row(iconRow('Icon', item.icon, v => set('icon', v.trim())));
        } else if (item.type === 'climate') {
            exp.add_row(entityRow('Climate entity', item.entity, entities, {domains: ['climate']}, v => set('entity', v.trim())));
            exp.add_row(comboRow('Text next to the icon', CLIMATE_TEXT, item.panelText, v => set('panelText', v)));
            exp.add_row(entityRow('Extra entities in popup', item.details.join(', '), entities, {multi: true}, v => set('details', splitList(v))));
            exp.add_row(iconRow('Icon', item.icon, v => set('icon', v.trim())));
        } else {
            exp.add_row(entityRow('Entities', item.entities.join(', '), entities,
                {multi: true, domains: ['light', 'switch', 'fan', 'input_boolean', 'cover', 'media_player', 'climate', 'automation', 'script', 'scene', 'group']},
                v => set('entities', splitList(v))));
            exp.add_row(iconRow('Icon (any on)', item.icon, v => set('icon', v.trim())));
            exp.add_row(iconRow('Icon (all off)', item.iconOff, v => set('iconOff', v.trim())));
        }

        exp.add_row(switchRow('Show label in panel', null, item.showLabel, v => set('showLabel', v)));
        const urlRow = entryRow('Custom URL', item.clickUrl, v => set('clickUrl', v.trim()));
        urlRow.visible = item.clickAction === 'url';
        exp.add_row(comboRow('Click action', CLICK_ACTIONS, item.clickAction, v => {
            set('clickAction', v);
            urlRow.visible = v === 'url';
        }));
        exp.add_row(urlRow);
        return exp;
    }

    // -------------------------------------------------------------- connection & layout

    _connectionPage(settings, invalidateEntities) {
        const page = new Adw.PreferencesPage({title: 'Connection', icon_name: 'network-server-symbolic'});

        const conn = new Adw.PreferencesGroup({
            title: 'Home Assistant',
            description: 'Create a long-lived access token in Home Assistant under Profile → Security.',
        });
        page.add(conn);

        const url = new Adw.EntryRow({title: 'URL', text: settings.get_string('ha-url')});
        url.connect('changed', () => {
            settings.set_string('ha-url', url.text.trim());
            invalidateEntities();
        });
        conn.add(url);

        const token = new Adw.PasswordEntryRow({title: 'Long-lived access token', text: settings.get_string('ha-token')});
        token.connect('changed', () => {
            settings.set_string('ha-token', token.text.trim());
            invalidateEntities();
        });
        conn.add(token);

        const insecure = new Adw.SwitchRow({title: 'Accept invalid TLS certificates', subtitle: 'Only for self-signed setups'});
        settings.bind('allow-insecure-tls', insecure, 'active', Gio.SettingsBindFlags.DEFAULT);
        conn.add(insecure);

        const test = new Adw.ActionRow({title: 'Test connection', subtitle: ''});
        const testBtn = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
        testBtn.connect('clicked', async () => {
            test.subtitle = 'Connecting…';
            try {
                const cfg = await haGet(settings, '/api/config');
                test.subtitle = `✓ Connected to “${GLib.markup_escape_text(cfg.location_name ?? 'Home Assistant', -1)}” (version ${cfg.version})`;
            } catch (e) {
                test.subtitle = `✗ ${GLib.markup_escape_text(e.message, -1)}`;
            }
        });
        test.add_suffix(testBtn);
        conn.add(test);

        const layout = new Adw.PreferencesGroup({title: 'Layout'});
        page.add(layout);

        const boxes = {left: 'Left', center: 'Center', right: 'Right'};
        layout.add(comboRow('Panel area', boxes, settings.get_string('panel-box'), v => settings.set_string('panel-box', v)));

        const spin = (key, title, subtitle, lower, upper, step) => {
            const row = new Adw.SpinRow({
                title,
                subtitle,
                adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            layout.add(row);
        };
        spin('panel-index', 'Position in panel area', '0 = leftmost', 0, 50, 1);
        spin('bar-width', 'Bar width', 'Logical pixels', 16, 200, 2);
        spin('hover-delay', 'Hover delay', 'Milliseconds before the popup opens', 0, 2000, 50);

        return page;
    }
}
