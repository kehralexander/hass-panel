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
});

test('parseItems tolerates garbage', () => {
    assert.deepEqual(I.parseItems('not json'), []);
    assert.deepEqual(I.parseItems('{}'), []);
    assert.equal(I.parseItems('[{"type":"bar","id":"x"}]')[0].id, 'x');
});

test('itemEntities', () => {
    const bar = I.normalizeItem({type: 'bar', entity: 'sensor.p', remainingEntity: 'sensor.r', details: ['sensor.d']});
    assert.deepEqual(I.itemEntities(bar), ['sensor.p', 'sensor.r', 'sensor.d']);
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
