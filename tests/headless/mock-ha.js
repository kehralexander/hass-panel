// Mock Home Assistant WebSocket API for testing the panel extension.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const now = Date.now() / 1000;
const S = (s, a = {}) => ({s, a, lc: now});
const states = {
  'sensor.anycubic_kobra_x_progress': S('95', {unit_of_measurement: '%', friendly_name: 'Anycubic Kobra X Progress'}),
  'sensor.anycubic_kobra_x_time_remaining': S('0.183333333333333', {unit_of_measurement: 'h', device_class: 'duration', friendly_name: 'Anycubic Kobra X Time remaining'}),
  'sensor.anycubic_kobra_x_status': S('printing', {friendly_name: 'Anycubic Kobra X Status'}),
  'sensor.anycubic_kobra_x_file_name': S('Werkzeug Abmantlungszange Gridfinity bin 3x6x3_Anycubic Kobra X_PLA_0.2mm_3h59m25s.gcode', {friendly_name: 'Anycubic Kobra X File name'}),
  'sensor.anycubic_kobra_x_current_layer': S('99', {friendly_name: 'Anycubic Kobra X Current layer'}),
  'sensor.anycubic_kobra_x_total_layers': S('123', {friendly_name: 'Anycubic Kobra X Total layers'}),
  'sensor.anycubic_kobra_x_nozzle_temperature': S('205', {unit_of_measurement: '°C', friendly_name: 'Anycubic Kobra X Nozzle temperature'}),
  'sensor.anycubic_kobra_x_bed_temperature': S('60', {unit_of_measurement: '°C', friendly_name: 'Anycubic Kobra X Bed temperature'}),
  'sensor.anycubic_kobra_4_progress': S('unknown', {unit_of_measurement: '%', friendly_name: 'Anycubic Kobra 4 Progress'}),
  'sensor.anycubic_kobra_4_time_remaining': S('unknown', {unit_of_measurement: 'h', friendly_name: 'Anycubic Kobra 4 Time remaining'}),
  'sensor.anycubic_kobra_4_status': S('idle', {friendly_name: 'Anycubic Kobra 4 Status'}),
  'sensor.washing_machine_fortschritt': S('42', {unit_of_measurement: '%', friendly_name: 'Washing Machine Fortschritt'}),
  'sensor.washing_machine_verbleibende_zeit': S('38', {unit_of_measurement: 'min', device_class: 'duration', friendly_name: 'Washing Machine Verbleibende Zeit'}),
  'sensor.washing_machine_programm': S('Baumwolle', {friendly_name: 'Washing Machine Programm'}),
  'sensor.geschirrspuler_fortschritt': S('0', {unit_of_measurement: '%', friendly_name: 'Geschirrspüler Fortschritt'}),
  'sensor.geschirrspuler_programmphase': S('not_running', {friendly_name: 'Geschirrspüler Programmphase'}),
  'sensor.geschirrspuler_verbleibende_zeit': S('unknown', {friendly_name: 'Geschirrspüler Verbleibende Zeit'}),
  'sensor.pytes_battery_id_512_ladestand': S('40.0', {unit_of_measurement: '%', device_class: 'battery', friendly_name: 'Pytes battery (ID: 512) Ladestand'}),
  'light.ambiente_alexander_sideboard': S('on', {supported_color_modes: ['brightness'], brightness: 255, friendly_name: 'Ambiente Alexander Sideboard'}),
  'light.ambiente_alexander_sideboard_wand': S('on', {supported_color_modes: ['brightness'], brightness: 128, friendly_name: 'Wand'}),
  'light.ambiente_alexander_schreibtisch': S('on', {supported_color_modes: ['color_temp', 'xy'], brightness: 200, color_temp_kelvin: 3000, min_color_temp_kelvin: 1801, max_color_temp_kelvin: 6535, friendly_name: 'Ambiente Alexander Schreibtisch'}),
};

const server = new Soup.Server();
const subs = [];
server.add_websocket_handler('/api/websocket', null, null, (_s, _m, _p, conn) => {
  conn.send_text(JSON.stringify({type: 'auth_required', ha_version: 'mock'}));
  conn.connect('message', (_c, _t, bytes) => {
    const msg = JSON.parse(new TextDecoder().decode(bytes.toArray()));
    print('RECV', JSON.stringify(msg).replace(/"access_token":"[^"]*"/, '"access_token":"…"'));
    const send = o => conn.send_text(JSON.stringify(o));
    if (msg.type === 'auth') return send(msg.access_token === 'good' ? {type: 'auth_ok', ha_version: 'mock'} : {type: 'auth_invalid', message: 'bad token'});
    if (msg.type === 'subscribe_entities') {
      send({id: msg.id, type: 'result', success: true, result: null});
      const a = {};
      for (const id of msg.entity_ids) if (states[id]) a[id] = states[id];
      send({id: msg.id, type: 'event', event: {a}});
      subs.push({conn, id: msg.id, ids: new Set(msg.entity_ids)});
      return;
    }
    if (msg.type === 'unsubscribe_events') return send({id: msg.id, type: 'result', success: true, result: null});
    if (msg.type === 'config/entity_registry/get') return send({id: msg.id, type: 'result', success: true, result: {entity_id: msg.entity_id, device_id: 'mockdevice123'}});
    if (msg.type === 'call_service') {
      send({id: msg.id, type: 'result', success: true, result: {context: {}}});
      const c = {};
      for (const id of [].concat(msg.target.entity_id)) {
        const st = states[id]; if (!st) continue;
        const plus = {lc: Date.now() / 1000};
        if (msg.service === 'turn_off') { st.s = 'off'; plus.s = 'off'; plus.a = {brightness: null}; st.a.brightness = null; }
        if (msg.service === 'turn_on') {
          st.s = 'on'; plus.s = 'on'; plus.a = {};
          const d = msg.service_data ?? {};
          st.a.brightness = d.brightness_pct ? Math.round(d.brightness_pct * 2.55) : (st.a.brightness ?? 255);
          plus.a.brightness = st.a.brightness;
          if (d.color_temp_kelvin) plus.a.color_temp_kelvin = st.a.color_temp_kelvin = d.color_temp_kelvin;
        }
        c[id] = {'+': plus};
      }
      for (const sub of subs) {
        const cc = Object.fromEntries(Object.entries(c).filter(([id]) => sub.ids.has(id)));
        if (Object.keys(cc).length) sub.conn.send_text(JSON.stringify({id: sub.id, type: 'event', event: {c: cc}}));
      }
    }
  });
});
const PORT = Number(GLib.getenv('MOCK_HA_PORT') ?? 18123);
server.listen_local(PORT, 0);
print(`mock HA listening on ${PORT}`);
new GLib.MainLoop(null, false).run();
