// Test driver: runs inside a headless GNOME Shell next to hass-panel, drives the
// pointer, asserts behaviour, takes screenshots and terminates the shell.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const UUID = 'hass-panel@alexanderkehr.local';
const OUT = GLib.getenv('HASS_TEST_OUT') ?? '/tmp';
const SHOTS = GLib.getenv('HASS_TEST_SHOTS') ?? OUT;
const lines = [];
const log = s => {
    lines.push(s);
    GLib.file_set_contents(`${OUT}/driver.log`, `${lines.join('\n')}\n`);
};
let failures = 0;
const check = (name, ok, detail = '') => {
    if (!ok)
        failures++;
    log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));

async function shot(name, x = 600, y = 0, w = 1000, h = 520) {
    const stream = Gio.File.new_for_path(`${SHOTS}/${name}.png`).replace(null, false, 0, null);
    await new Shell.Screenshot().screenshot_area(x, y, w, h, stream);
    stream.close(null);
}

const hassIndicators = () => Object.entries(Main.panel.statusArea)
    .filter(([k]) => k.startsWith('hass-panel-') && !k.endsWith('-status') && !k.endsWith('-room')).map(([, v]) => v);
const roomIndicator = () => Object.entries(Main.panel.statusArea).find(([k]) => k.startsWith('hass-panel-') && k.endsWith('-room'))?.[1];
const statusIndicators = () => Object.keys(Main.panel.statusArea).filter(k => k.startsWith('hass-panel-') && k.endsWith('-status'));

export default class Driver extends Extension {
    enable() {
        // GNOME re-enables later extensions when one before it is toggled; run only once.
        if (globalThis.__hassPanelTestStarted)
            return;
        globalThis.__hassPanelTestStarted = true;
        this._run()
            .catch(e => check('driver ran without exceptions', false, `${e}\n${e.stack}`))
            .finally(() => {
                log(failures ? `RESULT FAIL ${failures}` : 'RESULT OK');
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    global.context.terminate();
                    return GLib.SOURCE_REMOVE;
                });
            });
    }

    disable() {}

    async _run() {
        await sleep(Number(GLib.getenv('HASS_TEST_STARTUP_MS') ?? 5000));
        Main.overview.hide();
        await sleep(1000);

        const inds = hassIndicators();
        const byId = id => inds.find(i => i.item?.id === id);
        const center = a => {
            const [x, y] = a.get_transformed_position();
            const [w, h] = a.get_transformed_size();
            return [x + w / 2, y + h / 2];
        };
        const ext = Main.extensionManager.lookup(UUID);
        check('extension enabled without errors', ext?.state === 1 && !(ext.errors?.length), JSON.stringify(ext?.errors ?? []));
        check('seven indicators created', inds.length === 7, String(inds.length));
        for (const [id, visible] of [['kobrax', true], ['kobra4', false], ['washer', true], ['dishwasher', false], ['battery', true], ['ambiente', true], ['heizung', true]])
            check(`${id} visible=${visible}`, byId(id)?.container.visible === visible);
        check('kobrax text', byId('kobrax').accessible_name === 'Kobra X: 95%, 11m remaining', byId('kobrax').accessible_name);
        check('battery text', byId('battery').accessible_name === 'Hausbatterie: 40%', byId('battery').accessible_name);
        check('lights all on', byId('ambiente').accessible_name === 'Ambiente: 3 of 3 on', byId('ambiente').accessible_name);
        check('battery is a ring at 40%', byId('battery')._bar.constructor.name === 'HassRingBar' && Math.abs(byId('battery')._bar.fraction - 0.4) < 1e-6);
        check('washer bar is vertical', byId('washer')._bar._vertical === true && byId('washer')._bar.height > byId('washer')._bar.width,
            `${byId('washer')._bar.width}x${byId('washer')._bar.height}`);
        const hz = byId('heizung');
        check('climate text', hz.accessible_name === 'Heizung: 18.3°, target 18.5°, heating', hz.accessible_name);
        check('climate panel value', hz._valueLabel.text === '18.3° → 18.5°', hz._valueLabel.text);
        check('room switcher shows all rooms', roomIndicator()?._label.text === 'All rooms', roomIndicator()?._label.text);
        await shot('01-panel', 0, 0, 1600, 40);

        const seat = global.stage.context.get_backend().get_default_seat();
        const ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        const t = () => GLib.get_monotonic_time();
        const move = async (x, y) => {
            ptr.notify_absolute_motion(t(), x, y);
            await sleep(50);
        };
        const click = async button => {
            ptr.notify_button(t(), button, Clutter.ButtonState.PRESSED);
            await sleep(40);
            ptr.notify_button(t(), button, Clutter.ButtonState.RELEASED);
        };
        const away = async () => {
            await move(100, 500);
            await sleep(900);
        };

        // hover popup
        const kx = byId('kobrax');
        await move(100, 500);
        await move(...center(kx));
        await sleep(800);
        check('hover opens popup', kx._popup.isOpen);
        await sleep(700);
        const cam = kx._camera;
        check('camera runs while popup is open', cam?.running === true);
        check('camera shows a frame', !!cam?.content && !cam._label.visible, cam?._label.text);
        check('camera keeps 16:9', Math.abs(cam.height / cam.width - 9 / 16) < 0.02, `${cam.width}x${cam.height}`);
        await shot('02-hover-kobrax', 600, 0, 1000, 720);
        await away();
        check('leaving closes popup', !kx._popup.isOpen);
        check('camera stops when popup closes', !cam.running);

        const li = byId('ambiente');
        await move(...center(li));
        await sleep(800);
        check('hover opens lights popup', li._popup.isOpen);
        await shot('03-hover-lights');
        const [px, py] = li._popup.actor.get_transformed_position();
        const [pw, ph] = li._popup.actor.get_transformed_size();
        await move(px + pw / 2, py + ph / 2);
        await sleep(900);
        check('popup stays open while pointer inside', li._popup.isOpen);
        await away();
        check('popup closes after leaving it', !li._popup.isOpen);

        // primary click: toggle group
        await move(...center(li));
        await click(Clutter.BUTTON_PRIMARY);
        await sleep(1200);
        check('click toggles all lights off', li.accessible_name === 'Ambiente: 0 of 3 on', li.accessible_name);
        await away();

        // right click: pinned modal popup
        await move(...center(kx));
        await click(Clutter.BUTTON_SECONDARY);
        await sleep(500);
        await away();
        check('right-click pins popup', kx._popup.isOpen && Main.panel.menuManager.activeMenu === kx._popup);
        await click(Clutter.BUTTON_PRIMARY);
        await sleep(800);
        check('click outside closes pinned popup', !kx._popup.isOpen && !Main.panel.menuManager.activeMenu);

        // popup controls
        li._popup.open({animate: false});
        await sleep(300);
        const rows = li._rows.get('light.ambiente_alexander_schreibtisch');
        rows.switch.toggle();
        await sleep(800);
        rows.brightness.slider.value = 0.3;
        await sleep(1000);
        check('popup switch turns one light on', li.accessible_name === 'Ambiente: 1 of 3 on', li.accessible_name);
        check('color temperature row shown for on CT light', rows.temp.visible);
        check('names stripped of shared prefix', rows.switch.label.text === 'Schreibtisch', rows.switch.label.text);
        await shot('04-lights-popup');
        li._popup.close({animate: false});

        // climate popup: +2 steps → one debounced set_temperature, mode → off
        hz._popup.open({animate: false});
        await sleep(300);
        check('climate modes listed', [...hz._modeButtons.keys()].join() === 'heat,off' && hz._modeButtons.get('heat').checked);
        check('climate presets listed', hz._presetItem.visible && hz._presetItem.label.text === 'Preset: None', hz._presetItem.label.text);
        check('window detail row', hz._detailRows[0][1].visible);
        hz._plus.emit('clicked', 1);
        hz._plus.emit('clicked', 1);
        check('target updates immediately', hz._targetLabel.text === '19.5 °C', hz._targetLabel.text);
        await shot('06-climate-popup');
        await sleep(1500);
        check('target confirmed by HA', hz._ext.client.getState(hz.item.entity).attributes.temperature === 19.5);
        hz._modeButtons.get('off').emit('clicked', 1);
        await sleep(800);
        check('mode off applied', hz.accessible_name === 'Heizung: 18.3°, off', hz.accessible_name);
        hz._popup.close({animate: false});

        // rooms: click cycles Waschküche → Arbeitszimmer; no-room items always visible
        const room = roomIndicator();
        await move(...center(room));
        await click(Clutter.BUTTON_PRIMARY);
        await sleep(500);
        const vis = id => byId(id).container.visible;
        check('room Waschküche selected', room._label.text === 'Waschküche', room._label.text);
        check('Waschküche shows washer only', vis('washer') && !vis('ambiente') && !vis('heizung') && vis('kobrax') && vis('battery'));
        await shot('07-room-waschkueche', 0, 0, 1600, 40);
        const right = () => room.get_transformed_position()[0] + room.get_transformed_size()[0];
        const rx = right();
        await move(...center(room));
        await click(Clutter.BUTTON_PRIMARY);
        await sleep(500);
        check('room switcher stays put in the right box', Math.abs(right() - rx) < 1, `${rx} → ${right()}`);
        check('room Arbeitszimmer selected', room._label.text === 'Arbeitszimmer', room._label.text);
        check('Arbeitszimmer shows lights and climate', !vis('washer') && vis('ambiente') && vis('heizung') && vis('kobrax'));
        await away();
        await move(...center(room));
        await sleep(900);
        check('room popup lists rooms', room._popup.isOpen && room._rows.size === 3);
        await shot('08-room-popup');
        room._rows.get('').activate(Clutter.get_current_event());
        await sleep(300);
        check('all rooms restores everything', vis('washer') && vis('ambiente') && vis('heizung'));
        await away();

        // disable / enable cycle
        await Main.extensionManager.disableExtension(UUID);
        await sleep(500);
        check('disable removes all indicators', hassIndicators().length === 0 && statusIndicators().length === 0);
        await Main.extensionManager.enableExtension(UUID);
        await sleep(1500);
        check('re-enable restores indicators', hassIndicators().length === 7 && !!roomIndicator(), String(hassIndicators().length));

        // auth failure → status indicator, recovery
        const settings = Main.extensionManager.lookup(UUID).stateObj.settings;
        settings.set_string('ha-token', 'bad');
        await sleep(2000);
        check('bad token shows status indicator', statusIndicators().length === 1);
        await shot('05-bad-token', 0, 0, 1600, 40);
        settings.set_string('ha-token', 'good');
        await sleep(2000);
        check('good token removes status indicator', statusIndicators().length === 0);

        // grouping: all items and the room switcher share one box, room switcher last by default
        const group = () => roomIndicator().container.get_parent();
        const kids = () => group().get_children();
        check('items and room switcher share one group', hassIndicators().every(i => i.container.get_parent() === group()));
        check('room switcher after the items', kids().at(-1) === roomIndicator().container);

        // appearance options: pill, alternating tint, tight spacing, icon-only room switcher at the start
        settings.set_boolean('group-pill', true);
        settings.set_string('alternate-shade', 'lighter');
        settings.set_int('alternate-strength', 15);
        settings.set_int('item-padding', 4);
        settings.set_boolean('room-show-name', false);
        settings.set_string('room-switcher-position', 'start');
        await sleep(800);
        check('room switcher first', kids()[0] === roomIndicator().container);
        check('room name hidden', !roomIndicator()._label.visible);
        check('pill styled', (group().style ?? '').includes('border-radius: 99px'), group().style);
        const shown = kids().filter(c => c.visible);
        check('every second item tinted', shown.every((c, i) => (c.get_child().style ?? '').includes('background-color') === (i % 2 === 1)),
            shown.map(c => c.get_child().style).join(' | '));
        await shot('09-pill', 0, 0, 1600, 40);

        // tint follows visibility: hiding an item re-alternates the rest
        settings.set_string('current-room', 'Waschküche');
        await sleep(500);
        const shown2 = kids().filter(c => c.visible);
        check('tint re-alternates after a room change', shown2.every((c, i) => (c.get_child().style ?? '').includes('background-color') === (i % 2 === 1)));
        await shot('10-pill-room', 0, 0, 1600, 40);
        settings.set_string('alternate-shade', 'darker');
        settings.set_boolean('group-pill', false);
        settings.set_int('item-padding', 2);
        await sleep(500);
        check('pill off clears group style', !group().style);
        await shot('11-darker-no-pill', 0, 0, 1600, 40);

        // state highlight: the whole item turns yellow / red, over the alternating tint
        const items = JSON.parse(settings.get_string('items'));
        items.find(i => i.id === 'kobrax').yellowStates = 'printing';
        items.find(i => i.id === 'battery').redStates = '40.0';
        settings.set_string('current-room', '');
        settings.set_string('items', JSON.stringify(items));
        await sleep(1500);
        const button = id => hassIndicators().find(i => i.item.id === id);
        const background = id => {
            const c = button(id).get_theme_node().get_background_color();
            return `${c.red},${c.green},${c.blue},${c.alpha}`;
        };
        check('paused-style state turns item yellow', background('kobrax') === '246,211,45,255', background('kobrax'));
        check('red state turns item red', background('battery') === '192,28,40,255', background('battery'));
        await shot('12-highlight', 0, 0, 1600, 40);
    }
}
