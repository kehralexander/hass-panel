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
    .filter(([k]) => k.startsWith('hass-panel-') && !k.endsWith('-status')).map(([, v]) => v);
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
        check('six indicators created', inds.length === 6, String(inds.length));
        for (const [id, visible] of [['kobrax', true], ['kobra4', false], ['washer', true], ['dishwasher', false], ['battery', true], ['ambiente', true]])
            check(`${id} visible=${visible}`, byId(id)?.container.visible === visible);
        check('kobrax text', byId('kobrax').accessible_name === 'Kobra X: 95%, 11m remaining', byId('kobrax').accessible_name);
        check('battery text', byId('battery').accessible_name === 'Hausbatterie: 40%', byId('battery').accessible_name);
        check('lights all on', byId('ambiente').accessible_name === 'Ambiente: 3 of 3 on', byId('ambiente').accessible_name);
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
        await shot('02-hover-kobrax');
        await away();
        check('leaving closes popup', !kx._popup.isOpen);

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

        // disable / enable cycle
        await Main.extensionManager.disableExtension(UUID);
        await sleep(500);
        check('disable removes all indicators', hassIndicators().length === 0 && statusIndicators().length === 0);
        await Main.extensionManager.enableExtension(UUID);
        await sleep(1500);
        check('re-enable restores indicators', hassIndicators().length === 6, String(hassIndicators().length));

        // auth failure → status indicator, recovery
        const settings = Main.extensionManager.lookup(UUID).stateObj.settings;
        settings.set_string('ha-token', 'bad');
        await sleep(2000);
        check('bad token shows status indicator', statusIndicators().length === 1);
        await shot('05-bad-token', 0, 0, 1600, 40);
        settings.set_string('ha-token', 'good');
        await sleep(2000);
        check('good token removes status indicator', statusIndicators().length === 0);
    }
}
