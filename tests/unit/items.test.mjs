import {test} from 'node:test';
import assert from 'node:assert/strict';

import * as I from '../../extension/lib/items.js';

const st = (state, attributes = {}) => ({state, attributes});

test('normalizeItem fills defaults and coerces lists', () => {
    const t = I.normalizeItem({type: 'toggle', entities: 'light.a, light.b'});
    assert.deepEqual(t.entities, ['light.a', 'light.b']);
    assert.equal(t.icon, 'mdi-lightbulb');
    assert.ok(t.id);
    const b = I.normalizeItem({type: 'nope', max: -3});
    assert.equal(b.type, 'bar');
    assert.equal(b.max, 100);
    assert.deepEqual(b.details, []);
    assert.equal(b.camera, '');
});

test('parseItems tolerates garbage', () => {
    assert.deepEqual(I.parseItems('not json'), []);
    assert.deepEqual(I.parseItems('{}'), []);
    assert.equal(I.parseItems('[{"type":"bar","id":"x"}]')[0].id, 'x');
});

test('itemEntities', () => {
    const bar = I.normalizeItem({type: 'bar', entity: 'sensor.p', remainingEntity: 'sensor.r', details: ['sensor.d']});
    assert.deepEqual(I.itemEntities(bar), ['sensor.p', 'sensor.r', 'sensor.d']);
    // the camera is fetched over REST, not subscribed (its access_token rotates every 5 min)
    const cam = I.normalizeItem({type: 'bar', entity: 'sensor.p', camera: 'camera.c'});
    assert.deepEqual(I.itemEntities(cam), ['sensor.p']);
    const tog = I.normalizeItem({type: 'toggle', entities: ['light.a']});
    assert.deepEqual(I.itemEntities(tog), ['light.a']);
});

test('availability and numbers', () => {
    assert.equal(I.isUnavailable(undefined), true);
    assert.equal(I.isUnavailable(st('unavailable')), true);
    assert.equal(I.isUnavailable(st('unknown')), true);
    assert.equal(I.numeric(st('42.5')), 42.5);
    assert.equal(I.numeric(st('printing')), null);
    assert.equal(I.numeric(st('unknown')), null);
});

test('remainingMinutes handles units and timestamps', () => {
    assert.equal(Math.round(I.remainingMinutes(st('0.183333333', {unit_of_measurement: 'h'}))), 11);
    assert.equal(I.remainingMinutes(st('38', {unit_of_measurement: 'min'})), 38);
    assert.equal(I.remainingMinutes(st('90', {unit_of_measurement: 's'})), 1.5);
    const now = Date.parse('2026-01-01T10:00:00Z');
    assert.equal(I.remainingMinutes(st('2026-01-01T10:30:00+00:00', {device_class: 'timestamp'}), now), 30);
    assert.equal(I.remainingMinutes(st('2026-01-01T09:00:00+00:00', {device_class: 'timestamp'}), now), 0);
    assert.equal(I.remainingMinutes(st('unknown')), null);
});

test('formatDuration', () => {
    assert.equal(I.formatDuration(null), '');
    assert.equal(I.formatDuration(0.4), '<1m');
    assert.equal(I.formatDuration(11), '11m');
    assert.equal(I.formatDuration(95), '1h 35m');
    assert.equal(I.formatDuration(60 * 26), '1d 2h');
});

test('formatState', () => {
    assert.equal(I.formatState(st('40.0', {unit_of_measurement: '%'})), '40 %');
    assert.equal(I.formatState(st('19.97')), '20');
    assert.equal(I.formatState(st('0.18333', {unit_of_measurement: 'h'})), '0.18 h');
    assert.equal(I.formatState(st('not_running')), 'not running');
    assert.equal(I.formatState(undefined), '—');
});

test('shortName strips a device prefix only when something remains', () => {
    assert.equal(I.shortName('Anycubic Kobra X File name', 'Anycubic Kobra X'), 'File name');
    assert.equal(I.shortName('Anycubic Kobra X', 'Anycubic Kobra X'), 'Anycubic Kobra X');
    assert.equal(I.shortName('Wand', 'Ambiente Alexander'), 'Wand');
});

test('climate items', () => {
    const c = I.normalizeItem({type: 'climate', entity: 'climate.x', details: 'sensor.w', panelText: 'percent'});
    assert.equal(c.icon, 'mdi-thermostat');
    assert.equal(c.panelText, 'current'); // bar-only value falls back
    assert.equal('max' in c, false);
    assert.deepEqual(I.itemEntities(c), ['climate.x', 'sensor.w']);
});

test('bar style is validated', () => {
    assert.equal(I.normalizeItem({type: 'bar'}).barStyle, 'horizontal');
    assert.equal(I.normalizeItem({type: 'bar', barStyle: 'circle'}).barStyle, 'circle');
    assert.equal(I.normalizeItem({type: 'bar', barStyle: 'round'}).barStyle, 'horizontal');
});

test('rooms', () => {
    const items = [{room: 'Büro'}, {room: ''}, {room: 'Küche'}, {room: 'Büro'}].map(I.normalizeItem);
    assert.deepEqual(I.itemRooms(items), ['Büro', 'Küche']);
    assert.equal(I.inRoom(items[0], 'Büro'), true);
    assert.equal(I.inRoom(items[0], 'Küche'), false);
    assert.equal(I.inRoom(items[1], 'Küche'), true); // no room: always
    assert.equal(I.inRoom(items[2], ''), true); // all rooms
    assert.equal(I.nextRoom(['a', 'b'], 'a'), 'b');
    assert.equal(I.nextRoom(['a', 'b'], 'b'), 'a');
    assert.equal(I.nextRoom(['a', 'b'], ''), 'a');
    assert.equal(I.nextRoom(['a', 'b'], '', -1), 'b');
    assert.equal(I.nextRoom([], 'a'), '');
});

test('highlightColor', () => {
    const states = {'sensor.p': st('40'), 'sensor.s': st('Paused'), 'light.a': st('off'), 'light.b': st('on')};
    const color = raw => I.highlightColor(I.normalizeItem(raw), id => states[id] ?? null);
    const bar = {type: 'bar', entity: 'sensor.p', statusEntity: 'sensor.s'};
    assert.equal(color(bar), null);
    assert.equal(color({...bar, yellowStates: 'pause, paused'}), 'yellow');
    assert.equal(color({...bar, yellowStates: 'paused', redStates: 'paused'}), 'red');
    assert.equal(color({...bar, yellowStates: '40'}), null); // the status entity decides
    assert.equal(color({type: 'bar', entity: 'sensor.p', redStates: '40'}), 'red');
    assert.equal(color({type: 'toggle', entities: ['light.a', 'light.b'], yellowStates: 'on'}), 'yellow');
    assert.equal(color({type: 'climate', entity: 'climate.missing', redStates: 'off'}), null);
});

test('temperatures', () => {
    assert.equal(I.formatTemp(18.3), '18.3°');
    assert.equal(I.formatTemp(18), '18°');
    assert.equal(I.formatTemp(null), '');
    assert.equal(I.formatTemp(21.5, ' °C'), '21.5 °C');
    const a = {temperature: 18.5, target_temp_step: 0.5, min_temp: 4, max_temp: 35};
    assert.equal(I.stepTemp(a, 1), 19);
    assert.equal(I.stepTemp(a, -3), 17);
    assert.equal(I.stepTemp({...a, temperature: 34.8}, 2), 35);
    assert.equal(I.stepTemp({...a, temperature: 18.3}, 0), 18.5); // snaps to the step
});
