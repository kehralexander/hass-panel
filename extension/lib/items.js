// Shared item model + helpers. Pure JS: imported by both extension.js and prefs.js.

export const ITEM_TYPES = {
    bar: 'Progress bar',
    toggle: 'Toggle (lights / switches)',
};

export const CLICK_ACTIONS = {
    default: 'Default (bar: open device, toggle: toggle)',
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
];

const DEFAULTS = {
    common: {
        label: '',
        icon: '',
        clickAction: 'default',
        clickUrl: '',
        showLabel: false,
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
    },
    toggle: {
        icon: 'mdi-lightbulb',
        iconOff: 'mdi-lightbulb-outline',
        entities: [],
    },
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
    item.max = Number(item.max) > 0 ? Number(item.max) : 100;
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

/** All entity ids an item depends on. */
export function itemEntities(item) {
    if (item.type === 'toggle')
        return [...item.entities];
    return [item.entity, item.remainingEntity, item.statusEntity, ...item.details].filter(Boolean);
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
