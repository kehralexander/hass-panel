// Shared item model + helpers. Pure JS: imported by both extension.js and prefs.js.

export const ITEM_TYPES = {
    bar: 'Progress bar',
    toggle: 'Toggle (lights / switches)',
    climate: 'Climate (thermostat)',
};

export const CLICK_ACTIONS = {
    default: 'Default (bar: open device, toggle: toggle, climate: pin popup)',
    toggle: 'Toggle entities',
    device: 'Open device page in Home Assistant',
    history: 'Open history in Home Assistant',
    url: 'Open custom URL',
    popup: 'Pin the popup open',
    none: 'Nothing',
};

export const PANEL_TEXT = {
    percent: 'Percentage',
    remaining: 'Time remaining',
    both: 'Percentage + time remaining',
    none: 'Bar only',
};

export const CLIMATE_TEXT = {
    current: 'Current temperature',
    target: 'Target temperature',
    both: 'Current → target',
    none: 'Icon only',
};

export const BAR_STYLES = {
    horizontal: 'Horizontal bar',
    vertical: 'Vertical bar (battery-like)',
    circle: 'Circle',
};

export const COLOR_MODES = {
    accent: 'Accent color',
    level: 'Level (red → yellow → green, e.g. batteries)',
};

export const BUNDLED_ICONS = [
    'mdi-printer-3d', 'mdi-printer-3d-nozzle', 'mdi-washing-machine', 'mdi-dishwasher',
    'mdi-home-battery', 'mdi-home-battery-outline', 'mdi-battery', 'mdi-solar-power',
    'mdi-lightbulb', 'mdi-lightbulb-outline', 'mdi-lightbulb-group', 'mdi-lightbulb-group-outline',
    'mdi-fan', 'mdi-power-socket-de', 'mdi-toggle-switch', 'mdi-thermometer',
    'mdi-water-boiler', 'mdi-robot-vacuum', 'mdi-gauge', 'mdi-home-assistant',
    'mdi-thermostat', 'mdi-radiator', 'mdi-floor-plan',
];

const DEFAULTS = {
    common: {
        label: '',
        icon: '',
        clickAction: 'default',
        clickUrl: '',
        showLabel: false,
        room: '',
        yellowStates: '',
        redStates: '',
    },
    bar: {
        icon: 'mdi-gauge',
        entity: '',
        remainingEntity: '',
        statusEntity: '',
        hideStates: '',
        hideZero: false,
        max: 100,
        colorMode: 'accent',
        panelText: 'percent',
        details: [],
        camera: '',
        barStyle: 'horizontal',
    },
    toggle: {
        icon: 'mdi-lightbulb',
        iconOff: 'mdi-lightbulb-outline',
        entities: [],
    },
    climate: {
        icon: 'mdi-thermostat',
        entity: '',
        panelText: 'current',
        details: [],
    },
};

/** Allowed values of enum fields, per type where they differ. */
const ENUMS = {
    bar: {panelText: PANEL_TEXT, colorMode: COLOR_MODES, barStyle: BAR_STYLES},
    climate: {panelText: CLIMATE_TEXT},
};

export function newId() {
    return Math.random().toString(36).slice(2, 10);
}

export function newItem(type) {
    return normalizeItem({type, id: newId()});
}

export function normalizeItem(raw) {
    const type = raw?.type in ITEM_TYPES ? raw.type : 'bar';
    const item = {...DEFAULTS.common, ...DEFAULTS[type], ...raw, type};
    item.id ||= newId();
    for (const key of ['details', 'entities']) {
        if (key in DEFAULTS[type] && !Array.isArray(item[key]))
            item[key] = typeof item[key] === 'string' ? splitList(item[key]) : [];
    }
    if ('max' in DEFAULTS[type])
        item.max = Number(item.max) > 0 ? Number(item.max) : 100;
    for (const [key, choices] of Object.entries(ENUMS[type] ?? {})) {
        if (!(item[key] in choices))
            item[key] = DEFAULTS[type][key];
    }
    item.room = String(item.room ?? '').trim();
    return item;
}

export function parseItems(json) {
    try {
        const arr = JSON.parse(json);
        return Array.isArray(arr) ? arr.map(normalizeItem) : [];
    } catch {
        return [];
    }
}

/** All entity ids an item depends on (its state subscription). The camera is fetched separately. */
export function itemEntities(item) {
    if (item.type === 'toggle')
        return [...item.entities];
    if (item.type === 'climate')
        return [item.entity, ...item.details].filter(Boolean);
    return [item.entity, item.remainingEntity, item.statusEntity, ...item.details].filter(Boolean);
}

/** Distinct rooms in order of first use. */
export function itemRooms(items) {
    return [...new Set(items.map(i => i.room).filter(Boolean))];
}

/** Items without a room are always shown; '' as current room means "all rooms". */
export function inRoom(item, currentRoom) {
    return !item.room || !currentRoom || item.room === currentRoom;
}

/** The room after `current` (wrapping; from "all" or an unknown room → the first). */
export function nextRoom(rooms, current, dir = 1) {
    if (!rooms.length)
        return '';
    const i = rooms.indexOf(current);
    if (i < 0)
        return dir > 0 ? rooms[0] : rooms[rooms.length - 1];
    return rooms[(i + dir + rooms.length) % rooms.length];
}

export function splitList(s) {
    return String(s ?? '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
}

// ---------- state helpers ----------

export function isUnavailable(st) {
    return !st || st.state === 'unavailable' || st.state === 'unknown' || st.state === '' || st.state == null;
}

export function numeric(st) {
    if (isUnavailable(st))
        return null;
    const n = parseFloat(st.state);
    return Number.isFinite(n) ? n : null;
}

export function friendlyName(st, fallback) {
    return st?.attributes?.friendly_name || fallback;
}

/** Strip a shared device prefix from an entity's friendly name ("Kobra X Status" -> "Status"). */
export function shortName(name, prefix) {
    if (prefix && name.toLowerCase().startsWith(prefix.toLowerCase()) && name.length > prefix.length + 1)
        return name.slice(prefix.length).trim();
    return name;
}

/** Remaining time in minutes from a duration or timestamp sensor, or null. */
export function remainingMinutes(st, nowMs = Date.now()) {
    if (isUnavailable(st))
        return null;
    const attrs = st.attributes ?? {};
    if (attrs.device_class === 'timestamp') {
        const end = Date.parse(st.state);
        return Number.isFinite(end) ? Math.max(0, (end - nowMs) / 60000) : null;
    }
    const n = parseFloat(st.state);
    if (!Number.isFinite(n))
        return null;
    switch (attrs.unit_of_measurement) {
    case 'd': return n * 1440;
    case 'h': return n * 60;
    case 's': return n / 60;
    case 'ms': return n / 60000;
    default: return n; // min, or unit-less (most integrations use minutes)
    }
}

export function formatDuration(min) {
    if (min == null)
        return '';
    const total = Math.round(min);
    if (total < 1)
        return '<1m';
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h === 0)
        return `${m}m`;
    if (h >= 24)
        return `${Math.floor(h / 24)}d ${h % 24}h`;
    return `${h}h ${String(m).padStart(2, '0')}m`;
}

export function formatClock(min, nowMs = Date.now()) {
    if (min == null)
        return '';
    const d = new Date(nowMs + min * 60000);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatState(st) {
    if (!st)
        return '—';
    if (isUnavailable(st))
        return st.state || '—';
    const unit = st.attributes?.unit_of_measurement;
    const n = Number(st.state);
    let value = st.state;
    if (st.state !== '' && Number.isFinite(n))
        value = Number.isInteger(n) ? String(n) : n.toFixed(Math.abs(n) < 10 ? 2 : 1).replace(/\.?0+$/, '');
    else if (st.attributes?.device_class === 'timestamp' && Date.parse(st.state))
        value = new Date(st.state).toLocaleString();
    else
        value = String(value).replace(/_/g, ' ');
    return unit ? `${value} ${unit}` : value;
}

/**
 * 'red', 'yellow' or null: the color the whole item takes in the panel. A bar is judged by its
 * status entity (else its value entity), the other types by their entities; red wins.
 */
export function highlightColor(item, getState) {
    const ids = item.type === 'toggle' ? item.entities
        : [item.type === 'bar' && item.statusEntity || item.entity];
    const states = ids.map(id => getState(id)).filter(Boolean).map(st => String(st.state).toLowerCase());
    const matches = list => {
        const wanted = String(list ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        return states.some(s => wanted.includes(s));
    };
    if (matches(item.redStates))
        return 'red';
    return matches(item.yellowStates) ? 'yellow' : null;
}

// ---------- climate ----------

export function formatTemp(n, unit = '°') {
    if (n == null || !Number.isFinite(Number(n)))
        return '';
    return `${Number(n).toFixed(1).replace(/\.0$/, '')}${unit}`;
}

/** Target temperature moved by `steps` × target_temp_step, snapped to the step and clamped to min/max. */
export function stepTemp(attrs, steps) {
    const step = Number(attrs?.target_temp_step) || 0.5;
    const min = Number.isFinite(attrs?.min_temp) ? attrs.min_temp : 5;
    const max = Number.isFinite(attrs?.max_temp) ? attrs.max_temp : 35;
    const cur = Number.isFinite(attrs?.temperature) ? attrs.temperature : (min + max) / 2;
    const v = Math.round((cur + steps * step) / step) * step;
    return Math.min(max, Math.max(min, Math.round(v * 100) / 100));
}
