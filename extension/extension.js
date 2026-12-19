import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {HAClient, Status} from './lib/haClient.js';
import {
    parseItems, itemEntities, isUnavailable, numeric, friendlyName, shortName,
    remainingMinutes, formatDuration, formatClock, formatState, splitList,
} from './lib/items.js';

const CLOSE_DELAY_MS = 350;
const SERVICE_DEBOUNCE_MS = 200;

// ------------------------------------------------------------------ helpers

function commonWordPrefix(names) {
    const lists = names.filter(Boolean).map(n => n.split(' '));
    if (lists.length < 2)
        return '';
    const out = [];
    for (let i = 0; ; i++) {
        const w = lists[0][i];
        if (w === undefined || !lists.every(l => l[i] === w && l.length > i + 1))
            break;
        out.push(w);
    }
    return out.join(' ');
}

/** Longest word prefix shared by at least two names (and leaving a remainder), e.g. "Ambiente Alexander". */
function sharedWordPrefix(names) {
    const lists = names.filter(Boolean).map(n => n.split(' '));
    let best = '';
    for (const l of lists) {
        for (let k = l.length - 1; k > 0; k--) {
            const cand = l.slice(0, k).join(' ');
            if (cand.length <= best.length)
                break;
            const n = lists.filter(o => o.length > k && o.slice(0, k).join(' ') === cand).length;
            if (n >= 2) {
                best = cand;
                break;
            }
        }
    }
    return best;
}

function removeTimeout(obj, key) {
    if (obj[key]) {
        GLib.source_remove(obj[key]);
        obj[key] = 0;
    }
}

// ------------------------------------------------------------------ widgets

const ProgressBar = GObject.registerClass(
class HassProgressBar extends St.Widget {
    _init(params = {}) {
        super._init({
            style_class: 'hass-bar-track',
            y_align: Clutter.ActorAlign.CENTER,
            ...params,
        });
        this._fill = new St.Widget({style_class: 'hass-bar-fill'});
        this.add_child(this._fill);
        this._fraction = 0;
    }

    set fraction(f) {
        f = Math.max(0, Math.min(1, Number.isFinite(f) ? f : 0));
        if (f === this._fraction)
            return;
        this._fraction = f;
        this.queue_relayout();
    }

    get fraction() {
        return this._fraction;
    }

    setLevelClass(cls) {
        for (const c of ['hass-level-low', 'hass-level-mid', 'hass-level-high', 'hass-level-done'])
            this._fill.remove_style_class_name(c);
        if (cls)
            this._fill.add_style_class_name(cls);
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const content = this.get_theme_node().get_content_box(box);
        const w = content.x2 - content.x1;
        const fillBox = new Clutter.ActorBox();
        fillBox.x1 = content.x1;
        fillBox.y1 = content.y1;
        fillBox.x2 = content.x1 + Math.round(w * this._fraction);
        fillBox.y2 = content.y2;
        this._fill.allocate(fillBox);
    }
});

/** A non-interactive popup row: key label on the left, value on the right. */
const InfoRow = GObject.registerClass(
class HassInfoRow extends PopupMenu.PopupBaseMenuItem {
    _init(key) {
        super._init({reactive: false, can_focus: false, style_class: 'hass-info-row'});
        this._key = new St.Label({text: key, x_expand: true, style_class: 'hass-info-key', y_align: Clutter.ActorAlign.CENTER});
        this._value = new St.Label({text: '', style_class: 'hass-info-value', y_align: Clutter.ActorAlign.CENTER, opacity: 190});
        this.add_child(this._key);
        this.add_child(this._value);
    }

    set key(t) {
        this._key.text = t;
    }

    set value(t) {
        this._value.text = t ?? '';
    }
});

// ------------------------------------------------------------------ indicators

/**
 * Base: panel button whose primary click runs an action and whose hover shows a
 * non-modal popup. Right-click opens the popup modally ("pinned"); Esc/click-outside closes it.
 */
const HassIndicator = GObject.registerClass(
class HassIndicator extends PanelMenu.Button {
    _init(ext, item, name) {
        super._init(0.5, name, true);
        this._ext = ext;
        this.item = item;
        this.add_style_class_name('hass-indicator');

        this._box = new St.BoxLayout({style_class: 'hass-box', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._box);

        this._popup = new PopupMenu.PopupMenu(this, 0.5, St.Side.TOP);
        this._popup.actor.add_style_class_name('panel-menu');
        this._popup.actor.add_style_class_name('hass-popup');
        this._popup.itemActivated = () => {}; // keep open when switches are toggled
        this._popup.actor.track_hover = true;
        Main.uiGroup.add_child(this._popup.actor);
        this._popup.actor.hide();
        this._pinned = false;
        this._dragging = 0;

        this._popup.connect('open-state-changed', (_m, open) => {
            if (open) {
                this.add_style_pseudo_class('active');
                this._onPopupOpened?.();
            } else {
                this.remove_style_pseudo_class('active');
                if (this._pinned) {
                    this._pinned = false;
                    // let the menu manager drop its grab first
                    this._unpinId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        this._unpinId = 0;
                        Main.panel.menuManager.removeMenu(this._popup);
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
        });

        this.connect('notify::hover', () => this._syncHover());
        this._popup.actor.connect('notify::hover', () => this._syncHover());

        const click = new Clutter.ClickGesture();
        click.connect('recognize', g => this._onClick(g.get_button()));
        this.add_action(click);
    }

    // --- popup helpers

    addRow(row) {
        this._popup.addMenuItem(row);
        return row;
    }

    trackSliderDrag(slider) {
        slider.connect('drag-begin', () => this._dragging++);
        slider.connect('drag-end', () => {
            this._dragging = Math.max(0, this._dragging - 1);
            this._syncHover();
        });
    }

    _syncHover() {
        if (this._pinned)
            return;
        const hovered = this.hover || this._popup.actor.hover || this._dragging > 0;
        const delay = this._ext.settings.get_int('hover-delay');
        if (hovered) {
            removeTimeout(this, '_closeId');
            if (!this._popup.isOpen && !this._openId && this.hover) {
                this._openId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    this._openId = 0;
                    if (this.hover && !Main.panel.menuManager.activeMenu && this.container.visible)
                        this._popup.open({animate: true, fadeOnly: true});
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else {
            removeTimeout(this, '_openId');
            if (this._popup.isOpen && !this._closeId) {
                this._closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_DELAY_MS, () => {
                    this._closeId = 0;
                    if (!this._pinned)
                        this._popup.close({animate: true, fadeOnly: true});
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
    }

    togglePinned() {
        removeTimeout(this, '_openId');
        removeTimeout(this, '_closeId');
        if (this._pinned) {
            this._popup.close();
            return;
        }
        if (this._popup.isOpen)
            this._popup.close({animate: false});
        this._pinned = true;
        Main.panel.menuManager.addMenu(this._popup);
        this._popup.open({animate: true});
    }

    _onClick(button) {
        removeTimeout(this, '_openId');
        if (button === Clutter.BUTTON_SECONDARY)
            this.togglePinned();
        else if (button === Clutter.BUTTON_MIDDLE)
            this.openInHA();
        else
            this.primaryAction();
    }

    primaryAction() {
        let action = this.item.clickAction;
        if (action === 'default')
            action = this.defaultAction;
        switch (action) {
        case 'toggle': this.toggleAll?.(); break;
        case 'device': this.openInHA(); break;
        case 'history': this._ext.openUrl(this._ext.historyUrl(this.mainEntity)); break;
        case 'url': if (this.item.clickUrl) this._ext.openUrl(this.item.clickUrl); break;
        case 'popup': this.togglePinned(); break;
        }
    }

    get defaultAction() {
        return 'device';
    }

    get mainEntity() {
        return '';
    }

    async openInHA() {
        this._popup.close();
        this._ext.openUrl(await this._ext.deviceUrl(this.mainEntity));
    }

    setShown(shown) {
        this.container.visible = shown;
        if (!shown && this._popup.isOpen)
            this._popup.close({animate: false});
    }

    setStale(stale) {
        this._box.opacity = stale ? 128 : 255;
    }

    makeIcon(name, extraClass = '') {
        return new St.Icon({
            gicon: this._ext.gicon(name),
            style_class: `system-status-icon hass-icon ${extraClass}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _onDestroy() {
        removeTimeout(this, '_openId');
        removeTimeout(this, '_closeId');
        removeTimeout(this, '_unpinId');
        Main.panel.menuManager.removeMenu(this._popup);
        this._popup.destroy();
        super._onDestroy();
    }
});

// ---------------------------------------------------------------- progress bar

const BarIndicator = GObject.registerClass(
class HassBarIndicator extends HassIndicator {
    _init(ext, item) {
        super._init(ext, item, item.label || item.entity);

        if (item.icon) {
            this._icon = this.makeIcon(item.icon);
            this._box.add_child(this._icon);
        }
        if (item.showLabel && item.label)
            this._box.add_child(new St.Label({text: item.label, style_class: 'hass-label', y_align: Clutter.ActorAlign.CENTER}));

        this._bar = new ProgressBar({style: `width: ${ext.settings.get_int('bar-width')}px;`});
        this._box.add_child(this._bar);
        this._valueLabel = new St.Label({style_class: 'hass-value', y_align: Clutter.ActorAlign.CENTER});
        this._box.add_child(this._valueLabel);

        // popup
        this._title = this.addRow(new InfoRow(''));
        this._title.add_style_class_name('hass-popup-title');
        const barRow = this.addRow(new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false}));
        this._bigBar = new ProgressBar({style_class: 'hass-bar-track hass-bar-large', x_expand: true});
        this._bigValue = new St.Label({style_class: 'hass-info-value', y_align: Clutter.ActorAlign.CENTER});
        barRow.add_child(this._bigBar);
        barRow.add_child(this._bigValue);
        this._remainingRow = this.addRow(new InfoRow('Remaining'));
        this._detailRows = item.details.map(id => [id, this.addRow(new InfoRow(id))]);
        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        const open = this.addRow(new PopupMenu.PopupMenuItem('Open in Home Assistant'));
        open.connect('activate', () => this.openInHA());
    }

    get mainEntity() {
        return this.item.entity;
    }

    sync() {
        const {item} = this;
        const ha = this._ext.client;
        const main = ha.getState(item.entity);
        const value = numeric(main);
        const status = item.statusEntity ? ha.getState(item.statusEntity) : null;
        const hideStates = splitList(item.hideStates).map(s => s.toLowerCase());

        let shown = value !== null;
        if (shown && item.statusEntity)
            shown = !isUnavailable(status) && !hideStates.includes(String(status.state).toLowerCase());
        if (shown && item.hideZero && value <= 0)
            shown = false;
        this.setShown(shown);
        if (!shown)
            return;

        const frac = value / item.max;
        const pct = `${Math.round(frac * 100)}%`;
        const remainingSt = item.remainingEntity ? ha.getState(item.remainingEntity) : null;
        const remMin = remainingMinutes(remainingSt);
        const rem = formatDuration(remMin);

        let levelClass = null;
        if (item.colorMode === 'level')
            levelClass = frac < 0.2 ? 'hass-level-low' : frac < 0.5 ? 'hass-level-mid' : 'hass-level-high';
        else if (frac >= 1)
            levelClass = 'hass-level-done';

        for (const bar of [this._bar, this._bigBar]) {
            bar.fraction = frac;
            bar.setLevelClass(levelClass);
        }

        let text;
        switch (item.panelText) {
        case 'none': text = ''; break;
        case 'remaining': text = rem || pct; break;
        case 'both': text = rem ? `${pct} · ${rem}` : pct; break;
        default: text = pct;
        }
        this._valueLabel.text = text;
        this._valueLabel.visible = text !== '';
        this.accessible_name = `${item.label || friendlyName(main, item.entity)}: ${pct}${rem ? `, ${rem} remaining` : ''}`;

        // popup
        const names = itemEntities(item).map(id => friendlyName(ha.getState(id), ''));
        const prefix = commonWordPrefix(names);
        this._title.key = item.label || prefix || friendlyName(main, item.entity);
        this._title.value = status && !isUnavailable(status) ? formatState(status) : '';
        this._bigValue.text = pct;
        this._remainingRow.visible = remMin !== null;
        if (remMin !== null)
            this._remainingRow.value = remMin > 0 ? `${rem}  ·  ≈ ${formatClock(remMin)}` : 'done';
        for (const [id, row] of this._detailRows) {
            const st = ha.getState(id);
            row.visible = !!st && !isUnavailable(st);
            if (row.visible) {
                row.key = shortName(friendlyName(st, id), prefix);
                row.value = formatState(st);
            }
        }
    }
});

// ---------------------------------------------------------------- toggles

const ON_STATES = new Set(['on', 'open', 'playing', 'home', 'cleaning', 'heat', 'cool']);

const ToggleIndicator = GObject.registerClass(
class HassToggleIndicator extends HassIndicator {
    _init(ext, item) {
        super._init(ext, item, item.label || item.entities.join(', '));

        this._icon = this.makeIcon(item.icon || 'mdi-lightbulb');
        this._box.add_child(this._icon);
        if (item.showLabel && item.label)
            this._box.add_child(new St.Label({text: item.label, style_class: 'hass-label', y_align: Clutter.ActorAlign.CENTER}));

        this._title = this.addRow(new InfoRow(item.label || 'Home Assistant'));
        this._title.add_style_class_name('hass-popup-title');

        this._rows = new Map();
        for (const id of item.entities)
            this._rows.set(id, this._buildEntityRows(id));

        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        const open = this.addRow(new PopupMenu.PopupMenuItem('Open in Home Assistant'));
        open.connect('activate', () => this.openInHA());
    }

    get defaultAction() {
        return 'toggle';
    }

    get mainEntity() {
        return this.item.entities[0] ?? '';
    }

    _buildEntityRows(id) {
        const rows = {};
        rows.switch = this.addRow(new PopupMenu.PopupSwitchMenuItem(id, false));
        rows.switch.connect('toggled', (_i, state) => {
            if (this._syncing)
                return;
            this._ext.callService('homeassistant', state ? 'turn_on' : 'turn_off', [id]);
        });

        if (id.startsWith('light.')) {
            rows.brightness = this._sliderRow('display-brightness-symbolic', v =>
                this._ext.callService('light', 'turn_on', [id], {brightness_pct: Math.max(1, Math.round(v * 100))}));
            rows.temp = this._sliderRow('weather-clear-symbolic', v => {
                const st = this._ext.client.getState(id);
                const min = st?.attributes?.min_color_temp_kelvin ?? 2000;
                const max = st?.attributes?.max_color_temp_kelvin ?? 6500;
                this._ext.callService('light', 'turn_on', [id], {color_temp_kelvin: Math.round(min + v * (max - min))});
            });
            rows.temp.add_style_class_name('hass-temp-row');
        }
        return rows;
    }

    _sliderRow(iconName, send) {
        const row = this.addRow(new PopupMenu.PopupBaseMenuItem({activate: false, style_class: 'hass-slider-row'}));
        const icon = new St.Icon({icon_name: iconName, style_class: 'popup-menu-icon'});
        const slider = new Slider.Slider(0);
        row.add_child(icon);
        row.add_child(slider);
        row.slider = slider;
        this.trackSliderDrag(slider);
        let timer = 0;
        const flush = () => {
            if (timer)
                GLib.source_remove(timer);
            timer = 0;
            send(slider.value);
        };
        slider.connect('notify::value', () => {
            if (this._syncing)
                return;
            if (timer)
                GLib.source_remove(timer);
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SERVICE_DEBOUNCE_MS, () => {
                timer = 0;
                send(slider.value);
                return GLib.SOURCE_REMOVE;
            });
        });
        slider.connect('drag-end', () => {
            if (timer)
                flush();
        });
        slider.connect('destroy', () => {
            if (timer)
                GLib.source_remove(timer);
            timer = 0;
        });
        return row;
    }

    _isOn(st) {
        return !!st && ON_STATES.has(st.state);
    }

    toggleAll() {
        const ha = this._ext.client;
        const avail = this.item.entities.filter(id => !isUnavailable(ha.getState(id)));
        if (!avail.length)
            return;
        const anyOn = avail.some(id => this._isOn(ha.getState(id)));
        this._ext.callService('homeassistant', anyOn ? 'turn_off' : 'turn_on', avail);
    }

    sync() {
        const ha = this._ext.client;
        const {item} = this;
        const states = item.entities.map(id => ha.getState(id));
        const avail = states.filter(st => !isUnavailable(st));
        this.setShown(avail.length > 0);
        if (!avail.length)
            return;

        const nOn = avail.filter(st => this._isOn(st)).length;
        const anyOn = nOn > 0;
        this._icon.gicon = this._ext.gicon(anyOn ? item.icon : item.iconOff || item.icon);
        this._icon.opacity = anyOn ? 255 : 150;
        this.accessible_name = `${item.label || 'Lights'}: ${nOn} of ${avail.length} on`;

        const prefix = sharedWordPrefix(avail.map(st => friendlyName(st, '')));
        this._title.value = `${nOn}/${avail.length} on`;

        this._syncing = true;
        try {
            for (const id of item.entities) {
                const st = ha.getState(id);
                const rows = this._rows.get(id);
                const ok = !isUnavailable(st);
                rows.switch.visible = ok;
                if (rows.brightness)
                    rows.brightness.visible = false;
                if (rows.temp)
                    rows.temp.visible = false;
                if (!ok)
                    continue;
                const on = this._isOn(st);
                rows.switch.label.text = shortName(friendlyName(st, id), prefix);
                rows.switch.state = on;

                const a = st.attributes ?? {};
                const modes = a.supported_color_modes ?? [];
                const dimmable = modes.some(m => m !== 'onoff');
                if (rows.brightness && dimmable) {
                    rows.brightness.visible = true;
                    if (!this._isDragging(rows.brightness.slider))
                        rows.brightness.slider.value = on ? (a.brightness ?? 0) / 255 : 0;
                }
                if (rows.temp && modes.includes('color_temp') && on) {
                    rows.temp.visible = true;
                    const min = a.min_color_temp_kelvin ?? 2000;
                    const max = a.max_color_temp_kelvin ?? 6500;
                    const k = a.color_temp_kelvin;
                    if (!this._isDragging(rows.temp.slider))
                        rows.temp.slider.value = k ? (k - min) / (max - min) : 0.5;
                }
            }
        } finally {
            this._syncing = false;
        }
    }

    _isDragging(slider) {
        return !!slider._grab;
    }
});

// ---------------------------------------------------------------- connection status

const StatusIndicator = GObject.registerClass(
class HassStatusIndicator extends HassIndicator {
    _init(ext) {
        super._init(ext, {clickAction: 'prefs'}, 'Home Assistant');
        this._box.add_child(this.makeIcon('mdi-home-assistant', 'hass-warning'));
        this._row = this.addRow(new InfoRow('Home Assistant'));
        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        this.addRow(new PopupMenu.PopupMenuItem('Settings…')).connect('activate', () => {
            this._popup.close();
            ext.openPreferences();
        });
    }

    primaryAction() {
        this._ext.openPreferences();
    }

    setStatus(text) {
        this._row.value = text;
        this.accessible_name = `Home Assistant: ${text}`;
    }
});

// ---------------------------------------------------------------- extension

export default class HassPanelExtension extends Extension {
    enable() {
        this.settings = this.getSettings();
        this._indicators = [];
        this._deviceCache = new Map();
        this._iconCache = new Map();

        this.client = new HAClient({
            onStates: changed => this._onStates(changed),
            onStatus: (status, detail) => this._onStatus(status, detail),
            log: msg => console.log(`[hass-panel] ${msg}`),
        });

        this.settings.connectObject(
            'changed::items', () => this._rebuild(),
            'changed::panel-box', () => this._rebuild(),
            'changed::panel-index', () => this._rebuild(),
            'changed::bar-width', () => this._rebuild(),
            'changed::ha-url', () => this._configure(),
            'changed::ha-token', () => this._configure(),
            'changed::allow-insecure-tls', () => this._configure(),
            this);

        // refresh timestamp-based "remaining" values
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._indicators.forEach(i => i.sync());
            return GLib.SOURCE_CONTINUE;
        });

        this._rebuild();
    }

    disable() {
        removeTimeout(this, '_tickId');
        this.settings.disconnectObject(this);
        this._destroyIndicators();
        this._statusIndicator?.destroy();
        this._statusIndicator = null;
        this.client.destroy();
        this.client = null;
        this.settings = null;
        this._deviceCache = null;
        this._iconCache = null;
    }

    // --- setup

    _destroyIndicators() {
        this._indicators.forEach(i => i.destroy());
        this._indicators = [];
    }

    _rebuild() {
        this._destroyIndicators();
        this._items = parseItems(this.settings.get_string('items'));
        const box = this.settings.get_string('panel-box');
        const index = this.settings.get_int('panel-index');

        this._items.forEach((item, i) => {
            const Cls = item.type === 'toggle' ? ToggleIndicator : BarIndicator;
            const ind = new Cls(this, item);
            Main.panel.addToStatusArea(`hass-panel-${this.uuid}-${item.id}-${i}`, ind, index + i, box);
            ind.sync();
            ind.setStale(this.client.status !== Status.CONNECTED);
            this._indicators.push(ind);
        });
        this._configure();
    }

    _configure() {
        this.client.configure({
            url: this.settings.get_string('ha-url'),
            token: this.settings.get_string('ha-token'),
            insecure: this.settings.get_boolean('allow-insecure-tls'),
            entities: this._items.flatMap(itemEntities),
        });
        this._onStatus(this.client.status, '');
    }

    _onStates(changed) {
        for (const ind of this._indicators) {
            if (itemEntities(ind.item).some(id => changed.has(id)))
                ind.sync();
        }
    }

    _onStatus(status, detail) {
        const connected = status === Status.CONNECTED;
        this._indicators.forEach(i => i.setStale(!connected && status !== Status.CONNECTING));

        const text = {
            [Status.UNCONFIGURED]: 'Not configured — click to set URL and token',
            [Status.AUTH_FAILED]: `Authentication failed${detail ? `: ${detail}` : ''}`,
            [Status.DISCONNECTED]: `Disconnected${detail ? ` (${detail})` : ''}, retrying…`,
        }[status];

        if (text) {
            if (!this._statusIndicator) {
                this._statusIndicator = new StatusIndicator(this);
                Main.panel.addToStatusArea(`hass-panel-${this.uuid}-status`, this._statusIndicator,
                    this.settings.get_int('panel-index'), this.settings.get_string('panel-box'));
            }
            this._statusIndicator.setStatus(text);
        } else if (connected || status === Status.CONNECTING) {
            if (connected) {
                this._statusIndicator?.destroy();
                this._statusIndicator = null;
                this._indicators.forEach(i => i.sync());
            }
        }
    }

    // --- services for indicators

    gicon(name) {
        name ||= 'mdi-home-assistant';
        let icon = this._iconCache.get(name);
        if (icon)
            return icon;
        if (name.startsWith('mdi-')) {
            const file = Gio.File.new_for_path(`${this.path}/icons/${name}-symbolic.svg`);
            icon = file.query_exists(null) ? new Gio.FileIcon({file}) : Gio.ThemedIcon.new('dialog-question-symbolic');
        } else if (name.startsWith('/')) {
            icon = new Gio.FileIcon({file: Gio.File.new_for_path(name)});
        } else {
            icon = Gio.ThemedIcon.new(name);
        }
        this._iconCache.set(name, icon);
        return icon;
    }

    callService(domain, service, entityIds, data = {}) {
        this.client.callService(domain, service, entityIds, data).catch(e => {
            Main.notifyError('Home Assistant', `${domain}.${service} failed: ${e.message}`);
        });
    }

    historyUrl(entityId) {
        return `${this.client.baseUrl}/history?entity_id=${encodeURIComponent(entityId)}`;
    }

    async deviceUrl(entityId) {
        if (!entityId)
            return this.client.baseUrl;
        if (!this._deviceCache.has(entityId)) {
            try {
                const entry = await this.client.request({type: 'config/entity_registry/get', entity_id: entityId});
                this._deviceCache?.set(entityId, entry?.device_id ?? null);
            } catch {
                return this.historyUrl(entityId); // not cached: may be a transient error
            }
        }
        const deviceId = this._deviceCache?.get(entityId);
        return deviceId
            ? `${this.client.baseUrl}/config/devices/device/${deviceId}`
            : this.historyUrl(entityId);
    }

    openUrl(url) {
        if (!url)
            return;
        try {
            Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1));
            Main.overview.hide();
        } catch (e) {
            Main.notifyError('Home Assistant', `Could not open ${url}: ${e.message}`);
        }
    }
}
