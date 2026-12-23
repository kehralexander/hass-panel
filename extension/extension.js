import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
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
    itemRooms, inRoom, nextRoom, formatTemp, stepTemp, highlightColor,
} from './lib/items.js';

const CLOSE_DELAY_MS = 350;
const SERVICE_DEBOUNCE_MS = 200;
const CAMERA_REFRESH_MS = 1500; // pause between frames while the popup is open
const CAMERA_RETRY_MS = 5000;
const TARGET_DEBOUNCE_MS = 700; // wait for more +/- clicks before calling climate.set_temperature
const TARGET_HOLD_MS = 5000; // show the sent target until HA confirms it (or this long)
// settings that only restyle the group; anything else rebuilds
const GROUP_STYLE_KEYS = [
    'item-padding', 'alternate-shade', 'alternate-strength', 'group-pill', 'pill-color',
    'pill-border-color', 'pill-border-width', 'pill-radius', 'pill-padding', 'pill-inset',
];
const LEVEL_CLASSES = ['hass-level-low', 'hass-level-mid', 'hass-level-high', 'hass-level-done'];

// ------------------------------------------------------------------ helpers

/** A user-supplied CSS color, or transparent if it doesn't parse (keeps the inline style valid). */
function cssColor(text) {
    const [ok] = Cogl.Color.from_string(text.trim());
    return ok ? text.trim() : 'transparent';
}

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
    _init({vertical = false, ...params} = {}) {
        super._init({
            style_class: vertical ? 'hass-bar-track hass-bar-vertical' : 'hass-bar-track',
            y_align: Clutter.ActorAlign.CENTER,
            ...params,
        });
        this._vertical = vertical;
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
        for (const c of LEVEL_CLASSES)
            this._fill.remove_style_class_name(c);
        if (cls)
            this._fill.add_style_class_name(cls);
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const content = this.get_theme_node().get_content_box(box);
        const fillBox = new Clutter.ActorBox();
        fillBox.x1 = content.x1;
        fillBox.x2 = content.x2;
        fillBox.y1 = content.y1;
        fillBox.y2 = content.y2;
        if (this._vertical) // fills from the bottom up
            fillBox.y1 = content.y2 - Math.round((content.y2 - content.y1) * this._fraction);
        else
            fillBox.x2 = content.x1 + Math.round((content.x2 - content.x1) * this._fraction);
        this._fill.allocate(fillBox);
    }
});

/**
 * Circular progress: a ring drawn clockwise from 12 o'clock. The fill colour is the CSS `color`
 * (level classes change it), the track `-hass-track-color`, the stroke `-hass-ring-width`.
 */
const RingBar = GObject.registerClass(
class HassRingBar extends St.DrawingArea {
    _init(params = {}) {
        super._init({style_class: 'hass-ring', y_align: Clutter.ActorAlign.CENTER, ...params});
        this._fraction = 0;
    }

    set fraction(f) {
        f = Math.max(0, Math.min(1, Number.isFinite(f) ? f : 0));
        if (f === this._fraction)
            return;
        this._fraction = f;
        this.queue_repaint();
    }

    get fraction() {
        return this._fraction;
    }

    setLevelClass(cls) {
        for (const c of LEVEL_CLASSES)
            this.remove_style_class_name(c);
        if (cls)
            this.add_style_class_name(cls);
    }

    vfunc_repaint() {
        const node = this.get_theme_node();
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        const [hasWidth, width] = node.lookup_length('-hass-ring-width', false);
        const lw = hasWidth ? width : 3;
        const r = Math.min(w, h) / 2 - lw / 2;
        const rgba = c => cr.setSourceRGBA(c.red / 255, c.green / 255, c.blue / 255, c.alpha / 255);
        cr.setLineWidth(lw);
        const [hasTrack, track] = node.lookup_color('-hass-track-color', false);
        if (hasTrack) {
            rgba(track);
            cr.arc(w / 2, h / 2, r, 0, 2 * Math.PI);
            cr.stroke();
        }
        if (this._fraction > 0) {
            rgba(node.get_foreground_color());
            const start = -Math.PI / 2;
            cr.arc(w / 2, h / 2, r, start, start + 2 * Math.PI * this._fraction);
            cr.stroke();
        }
        cr.$dispose();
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

function decodeImage(bytes, cancellable) {
    return new Promise((resolve, reject) => {
        GdkPixbuf.Pixbuf.new_from_stream_async(Gio.MemoryInputStream.new_from_bytes(bytes), cancellable, (_o, res) => {
            try {
                resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function isCancelled(e) {
    return e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

/**
 * Camera snapshot that refreshes while running (i.e. while its popup is open).
 * Frames come from HA's /api/camera_proxy, scaled server-side to the widget's width;
 * the next one is requested CAMERA_REFRESH_MS after the previous one is shown.
 */
const CameraView = GObject.registerClass(
class HassCameraView extends St.Widget {
    _init(client, entityId) {
        super._init({
            style_class: 'hass-camera',
            x_expand: true,
            layout_manager: new Clutter.BinLayout(),
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        this._client = client;
        this._entity = entityId;
        this._aspect = 9 / 16;
        this._content = null;
        this._cancellable = null;
        this._timerId = 0;
        this._label = new St.Label({
            style_class: 'hass-camera-label',
            text: 'Loading camera…',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);
        this.connect('destroy', () => this.stop());
    }

    // width comes from CSS min-width + x_expand, never from the (possibly long) status label
    vfunc_get_preferred_width(_forHeight) {
        return this.get_theme_node().adjust_preferred_width(0, 0);
    }

    vfunc_get_preferred_height(forWidth) {
        if (forWidth < 0)
            [, forWidth] = this.get_preferred_width(-1);
        const h = Math.round(forWidth * this._aspect);
        return [h, h];
    }

    get running() {
        return this._cancellable !== null;
    }

    start() {
        if (this.running)
            return;
        this._cancellable = new Gio.Cancellable();
        this._loop(this._cancellable);
    }

    stop() {
        removeTimeout(this, '_timerId');
        this._cancellable?.cancel();
        this._cancellable = null;
    }

    async _loop(cancellable) {
        let delay = CAMERA_REFRESH_MS;
        try {
            // request ≥ the shown size (device pixels), rounded so HA/Frigate can cache it
            const width = Math.max(320, Math.ceil((this.width || 400) / 80) * 80);
            const bytes = await this._client.fetchBytes(`/api/camera_proxy/${this._entity}`,
                {width, height: Math.round(width * this._aspect)}, cancellable);
            const pixbuf = await decodeImage(bytes, cancellable);
            if (cancellable.is_cancelled())
                return;
            this._show(pixbuf);
        } catch (e) {
            if (isCancelled(e) || cancellable.is_cancelled())
                return;
            this._label.text = `Camera unavailable: ${e.message}`;
            this._label.show();
            if (this._content)
                this.opacity = 128;
            delay = CAMERA_RETRY_MS;
        }
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timerId = 0;
            if (!cancellable.is_cancelled())
                this._loop(cancellable);
            return GLib.SOURCE_REMOVE;
        });
    }

    _show(pixbuf) {
        const w = pixbuf.get_width(), h = pixbuf.get_height();
        if (!this._content || this._content.get_preferred_width() !== w || this._content.get_preferred_height() !== h) {
            this._content = St.ImageContent.new_with_preferred_size(w, h);
            this.content = this._content;
        }
        const aspect = h / w;
        if (Math.abs(aspect - this._aspect) > 0.001) {
            this._aspect = aspect;
            this.queue_relayout();
        }
        this._content.set_bytes(
            this.get_context().get_backend().get_cogl_context(),
            pixbuf.read_pixel_bytes(),
            pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
            w, h, pixbuf.get_rowstride());
        this._label.hide();
        this.opacity = 255;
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
                this._onPopupClosed?.();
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

    /** Shown according to the entity states (unavailable, hide states…). */
    setShown(shown) {
        this._stateShown = shown;
        this._updateVisible();
    }

    /** Shown according to the selected room. */
    setRoomShown(shown) {
        this._roomShown = shown;
        this._updateVisible();
    }

    _updateVisible() {
        const shown = this._stateShown !== false && this._roomShown !== false;
        this.container.visible = shown;
        if (!shown && this._popup.isOpen)
            this._popup.close({animate: false});
    }

    /** Colors the whole item while an entity is in one of its yellow/red states. */
    syncHighlight() {
        const color = highlightColor(this.item, id => this._ext.client.getState(id));
        if (color === (this.highlight ?? null))
            return;
        if (this.highlight)
            this.remove_style_class_name(`hass-highlight-${this.highlight}`);
        if (color)
            this.add_style_class_name(`hass-highlight-${color}`);
        this.highlight = color;
        this._ext._syncGroup(); // the alternating tint yields to the highlight
    }

    /** Popup rows for the item's extra `details` entities. */
    addDetailRows() {
        this._detailRows = (this.item.details ?? []).map(id => [id, this.addRow(new InfoRow(id))]);
    }

    syncDetailRows(prefix) {
        for (const [id, row] of this._detailRows ?? []) {
            const st = this._ext.client.getState(id);
            row.visible = !!st && !isUnavailable(st);
            if (row.visible) {
                row.key = shortName(friendlyName(st, id), prefix);
                row.value = formatState(st);
            }
        }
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

        if (item.barStyle === 'circle')
            this._bar = new RingBar();
        else if (item.barStyle === 'vertical')
            this._bar = new ProgressBar({vertical: true});
        else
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
        if (item.camera) {
            const camRow = this.addRow(new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'hass-camera-row'}));
            this._camera = new CameraView(ext.client, item.camera);
            camRow.add_child(this._camera);
        }
        this._remainingRow = this.addRow(new InfoRow('Remaining'));
        this.addDetailRows();
        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        const open = this.addRow(new PopupMenu.PopupMenuItem('Open in Home Assistant'));
        open.connect('activate', () => this.openInHA());
    }

    get mainEntity() {
        return this.item.entity;
    }

    _onPopupOpened() {
        this._camera?.start();
    }

    _onPopupClosed() {
        this._camera?.stop();
    }

    sync() {
        this.syncHighlight();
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
        this.syncDetailRows(prefix);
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
        this.syncHighlight();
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

// ---------------------------------------------------------------- climate

const HVAC_LABELS = {off: 'Off', heat: 'Heat', cool: 'Cool', heat_cool: 'Heat/Cool', auto: 'Auto', dry: 'Dry', fan_only: 'Fan'};
const hvacLabel = s => HVAC_LABELS[s] ?? String(s).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

const ClimateIndicator = GObject.registerClass(
class HassClimateIndicator extends HassIndicator {
    _init(ext, item) {
        super._init(ext, item, item.label || item.entity);
        this._targetTimer = 0;
        this._pending = null; // {temp, at}: target the user set that HA has not confirmed yet

        this._icon = this.makeIcon(item.icon || 'mdi-thermostat');
        this._box.add_child(this._icon);
        if (item.showLabel && item.label)
            this._box.add_child(new St.Label({text: item.label, style_class: 'hass-label', y_align: Clutter.ActorAlign.CENTER}));
        this._valueLabel = new St.Label({style_class: 'hass-value', y_align: Clutter.ActorAlign.CENTER});
        this._box.add_child(this._valueLabel);

        // popup
        this._title = this.addRow(new InfoRow(''));
        this._title.add_style_class_name('hass-popup-title');
        this._currentRow = this.addRow(new InfoRow('Current'));

        const tRow = this.addRow(new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'hass-info-row hass-climate-target'}));
        tRow.add_child(new St.Label({text: 'Target', x_expand: true, style_class: 'hass-info-key', y_align: Clutter.ActorAlign.CENTER}));
        const stepButton = (icon, dir) => {
            const b = new St.Button({
                style_class: 'button hass-step-button',
                can_focus: true,
                child: new St.Icon({icon_name: icon, icon_size: 14}),
                accessible_name: dir < 0 ? 'Lower target temperature' : 'Raise target temperature',
            });
            b.connect('clicked', () => this.stepTarget(dir));
            return b;
        };
        this._minus = stepButton('list-remove-symbolic', -1);
        this._plus = stepButton('list-add-symbolic', 1);
        this._targetLabel = new St.Label({style_class: 'hass-info-value hass-climate-target-value', y_align: Clutter.ActorAlign.CENTER});
        tRow.add_child(this._minus);
        tRow.add_child(this._targetLabel);
        tRow.add_child(this._plus);
        this._targetRow = tRow;

        this._modeRow = this.addRow(new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'hass-climate-modes'}));
        this._modeBox = new St.BoxLayout({style_class: 'hass-mode-box', x_expand: true});
        this._modeRow.add_child(this._modeBox);
        this._modeButtons = new Map();

        this._presetItem = new PopupMenu.PopupSubMenuMenuItem('Preset');
        this._presetItem.menu.itemActivated = () => {}; // keep the popup open on selection
        this.addRow(this._presetItem);
        this._presetKeys = '';

        this.addDetailRows();
        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        const open = this.addRow(new PopupMenu.PopupMenuItem('Open in Home Assistant'));
        open.connect('activate', () => this.openInHA());
    }

    get defaultAction() {
        return 'popup';
    }

    get mainEntity() {
        return this.item.entity;
    }

    get _state() {
        return this._ext.client.getState(this.item.entity);
    }

    _target(a) {
        const p = this._pending;
        if (p && (this._targetTimer || (Date.now() - p.at < TARGET_HOLD_MS && a.temperature !== p.temp)))
            return p.temp;
        this._pending = null;
        return a.temperature;
    }

    stepTarget(dir) {
        const a = this._state?.attributes ?? {};
        const temp = stepTemp({...a, temperature: this._target(a)}, dir);
        this._pending = {temp, at: Date.now()};
        removeTimeout(this, '_targetTimer');
        this._targetTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TARGET_DEBOUNCE_MS, () => {
            this._targetTimer = 0;
            this._pending.at = Date.now();
            this._ext.callService('climate', 'set_temperature', [this.item.entity], {temperature: temp});
            return GLib.SOURCE_REMOVE;
        });
        this.sync();
    }

    setMode(mode) {
        this._ext.callService('climate', 'set_hvac_mode', [this.item.entity], {hvac_mode: mode});
    }

    /** Off ↔ the last active mode (or the first non-off mode). */
    toggleAll() {
        const st = this._state;
        if (isUnavailable(st))
            return;
        const modes = st.attributes?.hvac_modes ?? [];
        if (st.state !== 'off') {
            this.setMode('off');
            return;
        }
        const on = modes.includes(this._lastMode) ? this._lastMode : modes.find(m => m !== 'off');
        if (on)
            this.setMode(on);
    }

    _syncModes(modes, current) {
        if (modes.join() !== [...this._modeButtons.keys()].join()) {
            this._modeBox.destroy_all_children();
            this._modeButtons.clear();
            for (const m of modes) {
                const b = new St.Button({label: hvacLabel(m), style_class: 'button hass-mode-button', toggle_mode: true, can_focus: true, x_expand: true});
                b.connect('clicked', () => {
                    b.checked = true; // the state update unchecks the others
                    if (this._state?.state !== m)
                        this.setMode(m);
                });
                this._modeBox.add_child(b);
                this._modeButtons.set(m, b);
            }
        }
        for (const [m, b] of this._modeButtons)
            b.checked = m === current;
        this._modeRow.visible = modes.length > 1;
    }

    _syncPresets(presets, current) {
        this._presetItem.visible = presets.length > 0;
        this._presetItem.label.text = `Preset: ${current ? hvacLabel(current) : '—'}`;
        if (presets.join() !== this._presetKeys) {
            this._presetKeys = presets.join();
            this._presetItem.menu.removeAll();
            this._presetRows = new Map();
            for (const p of presets) {
                const row = new PopupMenu.PopupMenuItem(hvacLabel(p));
                row.connect('activate', () =>
                    this._ext.callService('climate', 'set_preset_mode', [this.item.entity], {preset_mode: p}));
                this._presetItem.menu.addMenuItem(row);
                this._presetRows.set(p, row);
            }
        }
        for (const [p, row] of this._presetRows ?? [])
            row.setOrnament(p === current ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
    }

    sync() {
        this.syncHighlight();
        const {item} = this;
        const st = this._state;
        this.setShown(!isUnavailable(st));
        if (isUnavailable(st))
            return;

        const a = st.attributes ?? {};
        const off = st.state === 'off';
        if (!off)
            this._lastMode = st.state;
        const unit = a.temperature_unit ?? '°';
        const cur = formatTemp(a.current_temperature);
        const target = this._target(a);
        const tgt = formatTemp(target);
        const action = a.hvac_action ?? '';

        this._icon.opacity = off ? 150 : 255;
        this._icon.remove_style_class_name('hass-heating');
        this._icon.remove_style_class_name('hass-cooling');
        if (action === 'heating' || action === 'preheating')
            this._icon.add_style_class_name('hass-heating');
        else if (action === 'cooling')
            this._icon.add_style_class_name('hass-cooling');

        let text;
        switch (item.panelText) {
        case 'none': text = ''; break;
        case 'target': text = off ? 'off' : tgt; break;
        case 'both': text = off || !tgt ? cur : `${cur} → ${tgt}`; break;
        default: text = cur;
        }
        this._valueLabel.text = text;
        this._valueLabel.visible = text !== '';
        this.accessible_name = `${item.label || friendlyName(st, item.entity)}: ${cur || '—'}` +
            `${off ? ', off' : tgt ? `, target ${tgt}` : ''}${action && action !== 'off' ? `, ${action}` : ''}`;

        // popup
        this._title.key = item.label || friendlyName(st, item.entity);
        this._title.value = hvacLabel(action && action !== 'off' ? action : st.state);
        const current = [formatTemp(a.current_temperature, ` ${unit}`),
            a.current_humidity != null ? `${Math.round(a.current_humidity)} %` : ''].filter(Boolean).join('  ·  ');
        this._currentRow.value = current;
        this._currentRow.visible = current !== '';
        const hasTarget = target != null;
        this._targetRow.visible = hasTarget;
        if (hasTarget) {
            this._targetLabel.text = formatTemp(target, ` ${unit}`);
            this._targetLabel.opacity = off ? 128 : 255;
            this._minus.reactive = target > (a.min_temp ?? -Infinity);
            this._plus.reactive = target < (a.max_temp ?? Infinity);
        }
        this._syncModes(a.hvac_modes ?? [], st.state);
        this._syncPresets(a.preset_modes ?? [], a.preset_mode);

        const names = itemEntities(item).map(id => friendlyName(this._ext.client.getState(id), ''));
        this.syncDetailRows(commonWordPrefix(names));
    }

    _onDestroy() {
        removeTimeout(this, '_targetTimer');
        super._onDestroy();
    }
});

// ---------------------------------------------------------------- room switcher

/** Shows the selected room; click / scroll cycles rooms, hover lists them. */
const RoomIndicator = GObject.registerClass(
class HassRoomIndicator extends HassIndicator {
    _init(ext, rooms) {
        super._init(ext, {clickAction: 'default'}, 'Room');
        this.add_style_class_name('hass-room-indicator');
        this._rooms = rooms;
        this._box.add_child(this.makeIcon('mdi-floor-plan'));
        this._label = new St.Label({
            style_class: 'hass-label',
            y_align: Clutter.ActorAlign.CENTER,
            visible: ext.settings.get_boolean('room-show-name'),
        });
        this._box.add_child(this._label);

        const title = this.addRow(new InfoRow('Room'));
        title.add_style_class_name('hass-popup-title');
        this._rows = new Map();
        const add = (room, text) => {
            const row = this.addRow(new PopupMenu.PopupMenuItem(text));
            row.connect('activate', () => ext.setRoom(room));
            this._rows.set(room, row);
        };
        rooms.forEach(r => add(r, r));
        this.addRow(new PopupMenu.PopupSeparatorMenuItem());
        add('', 'All rooms');
        this._lastScroll = 0;
    }

    get room() {
        return this._room ?? '';
    }

    setRoom(room) {
        this._room = room;
        this._label.text = room || 'All rooms';
        this.accessible_name = `Room: ${room || 'all rooms'}`;
        for (const [r, row] of this._rows)
            row.setOrnament(r === room ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
    }

    primaryAction() {
        this._ext.setRoom(nextRoom(this._rooms, this.room, 1));
    }

    vfunc_scroll_event(event) {
        let dir = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            dir = -1; break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            dir = 1; break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [dx, dy] = event.get_scroll_delta();
            const d = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            dir = Math.sign(d);
            break;
        }
        }
        // one step per gesture-ish burst, so touchpads don't spin through all rooms
        const now = GLib.get_monotonic_time();
        if (dir && now - this._lastScroll > 250000) {
            this._lastScroll = now;
            this._ext.setRoom(nextRoom(this._rooms, this.room, dir));
        }
        return Clutter.EVENT_STOP;
    }

    sync() {}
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
            'changed::room-switcher-position', () => this._rebuild(),
            'changed::room-show-name', () => this._rebuild(),
            ...GROUP_STYLE_KEYS.flatMap(k => [`changed::${k}`, () => this._syncGroup()]),
            'changed::current-room', () => this._applyRoom(),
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
        const group = this._group;
        this._group = null; // stops _syncGroup while children go away
        // the status indicator outlives rebuilds: take it out before the group goes
        if (this._statusIndicator)
            group?.remove_child(this._statusIndicator.container);
        this._indicators.forEach(i => i.destroy());
        this._indicators = [];
        this._roomIndicator?.destroy();
        this._roomIndicator = null;
        group?.destroy();
    }

    /**
     * Registers the indicator with the panel (statusArea, menu manager) and moves its
     * container into the extension's group box, so all items sit next to each other
     * and can share one pill background.
     */
    _addToGroup(role, indicator, atStart = false) {
        Main.panel.addToStatusArea(role, indicator, 0, this.settings.get_string('panel-box'));
        const container = indicator.container;
        container.get_parent()?.remove_child(container);
        if (atStart)
            this._group.insert_child_at_index(container, 0);
        else
            this._group.add_child(container);
        container.connect('notify::visible', () => this._syncGroup());
    }

    _rebuild() {
        this._destroyIndicators();
        this._items = parseItems(this.settings.get_string('items'));

        const boxes = {left: Main.panel._leftBox, center: Main.panel._centerBox, right: Main.panel._rightBox};
        const panelBox = boxes[this.settings.get_string('panel-box')] ?? Main.panel._rightBox;
        this._group = new St.BoxLayout({style_class: 'hass-group', y_align: Clutter.ActorAlign.FILL});
        panelBox.insert_child_at_index(this._group, this.settings.get_int('panel-index'));
        if (this._statusIndicator) // its notify::visible handler from _addToGroup still applies
            this._group.add_child(this._statusIndicator.container);

        this._rooms = itemRooms(this._items);
        const roomAtStart = this.settings.get_string('room-switcher-position') === 'start';
        const addRoom = () => {
            this._roomIndicator = new RoomIndicator(this, this._rooms);
            this._addToGroup(`hass-panel-${this.uuid}-room`, this._roomIndicator);
        };
        if (this._rooms.length && roomAtStart)
            addRoom();

        const classes = {toggle: ToggleIndicator, climate: ClimateIndicator, bar: BarIndicator};
        this._items.forEach((item, i) => {
            const ind = new classes[item.type](this, item);
            this._addToGroup(`hass-panel-${this.uuid}-${item.id}-${i}`, ind);
            ind.sync();
            ind.setStale(this.client.status !== Status.CONNECTED);
            this._indicators.push(ind);
        });

        if (this._rooms.length && !roomAtStart)
            addRoom();
        this._applyRoom();
        this._syncGroup();
        this._configure();
    }

    /** Spacing, alternating tints and the optional pill; reruns whenever an item shows or hides. */
    _syncGroup() {
        const group = this._group;
        if (!group)
            return;
        const s = this.settings;
        const pill = s.get_boolean('group-pill');
        const pad = s.get_int('item-padding');
        const radius = s.get_int('pill-radius');
        const shade = s.get_string('alternate-shade');
        const tint = {lighter: '255, 255, 255', darker: '0, 0, 0'}[shade];
        const alpha = s.get_int('alternate-strength') / 100;

        const shown = group.get_children().filter(c => c.visible);
        group.visible = shown.length > 0;
        group.style = pill
            ? `background-color: ${cssColor(s.get_string('pill-color'))};
               border: ${s.get_int('pill-border-width')}px solid ${cssColor(s.get_string('pill-border-color'))};
               border-radius: ${radius}px;
               padding: 0 ${s.get_int('pill-padding')}px;
               margin: ${s.get_int('pill-inset')}px 0;`
            : null;

        shown.forEach((container, i) => {
            const button = container.get_child();
            if (!button)
                return;
            const hpad = button.highlight ? Math.max(pad, 8) : pad; // keep text off the colored edge
            let style = `-natural-hpadding: ${hpad}px; -minimum-hpadding: ${Math.min(hpad, 6)}px;`;
            if (pill) // the pill already insets from the panel edge: let hover fill it
                style += `border-width: 0; border-radius: ${radius}px;`;
            if (tint && i % 2 === 1 && !button.highlight)
                style += `background-color: rgba(${tint}, ${alpha});`;
            button.style = style;
        });
    }

    /** The selected room; a room that no longer exists means all rooms. */
    get currentRoom() {
        const room = this.settings.get_string('current-room');
        return this._rooms?.includes(room) ? room : '';
    }

    setRoom(room) {
        this.settings.set_string('current-room', room);
    }

    _applyRoom() {
        const room = this.currentRoom;
        this._roomIndicator?.setRoom(room);
        this._indicators.forEach(i => i.setRoomShown(inRoom(i.item, room)));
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
                this._addToGroup(`hass-panel-${this.uuid}-status`, this._statusIndicator, true);
                this._syncGroup();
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
