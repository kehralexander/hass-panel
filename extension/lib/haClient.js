// Minimal Home Assistant WebSocket client (libsoup 3).
// Subscribes to a set of entities via `subscribe_entities` and keeps their states in memory.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

export const Status = {
    UNCONFIGURED: 'unconfigured',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
    AUTH_FAILED: 'auth-failed',
    DISCONNECTED: 'disconnected',
};

const MAX_BACKOFF_S = 60;

export class HAClient {
    constructor({onStates, onStatus, log}) {
        this._onStates = onStates;
        this._onStatus = onStatus;
        this._log = log ?? (() => {});

        this._url = '';
        this._token = '';
        this._insecure = false;
        this._entities = [];

        this._states = new Map();
        this._pending = new Map();
        this._nextId = 1;
        this._subId = null;
        this._conn = null;
        this._session = null;
        this._httpSession = null; // REST (camera snapshots)
        this._cancellable = null;
        this._reconnectId = 0;
        this._backoff = 2;
        this.status = Status.UNCONFIGURED;

        this._netMonitor = Gio.NetworkMonitor.get_default();
        this._netId = this._netMonitor.connect('network-changed', (_m, available) => {
            if (available && this.status === Status.DISCONNECTED)
                this._reconnectSoon(1);
        });
    }

    get states() {
        return this._states;
    }

    getState(entityId) {
        return this._states.get(entityId);
    }

    get baseUrl() {
        return this._url;
    }

    /** (Re)configure. Reconnects only when connection params change. */
    configure({url, token, insecure, entities}) {
        url = (url ?? '').trim().replace(/\/+$/, '');
        token = (token ?? '').trim();
        const connChanged = url !== this._url || token !== this._token || insecure !== this._insecure;
        const newEntities = [...new Set(entities)].sort();
        const entitiesChanged = newEntities.join() !== this._entities.join();

        this._url = url;
        this._token = token;
        this._insecure = insecure;
        this._entities = newEntities;

        if (connChanged) {
            this._disconnect();
            this._states.clear();
            this._backoff = 2;
            this._connect();
        } else if (entitiesChanged && this.status === Status.CONNECTED) {
            this._resubscribe();
        }
    }

    callService(domain, service, entityIds, data = {}) {
        return this._send({
            type: 'call_service',
            domain,
            service,
            service_data: data,
            target: {entity_id: entityIds},
        });
    }

    /** Generic request → Promise of the `result` field. */
    request(msg) {
        return this._send(msg);
    }

    /**
     * GET a REST API path (e.g. `/api/camera_proxy/camera.x`) with the token → Promise<GLib.Bytes>.
     * Rejects on HTTP errors; reject with Gio.IOErrorEnum.CANCELLED when `cancellable` fires.
     */
    fetchBytes(path, query = {}, cancellable = null) {
        if (!this._url || !this._token)
            return Promise.reject(new Error('Not configured'));
        const qs = Object.entries(query).filter(([, v]) => v != null)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
        const msg = Soup.Message.new('GET', `${this._url}${path}${qs ? `?${qs}` : ''}`);
        if (!msg)
            return Promise.reject(new Error('Invalid URL'));
        msg.request_headers.append('Authorization', `Bearer ${this._token}`);
        if (this._insecure)
            msg.connect('accept-certificate', () => true);
        this._httpSession ??= new Soup.Session({timeout: 15, max_conns_per_host: 4});
        return new Promise((resolve, reject) => {
            this._httpSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    const code = msg.get_status();
                    if (code !== Soup.Status.OK)
                        throw new Error(`HTTP ${code}${msg.get_reason_phrase() ? ` ${msg.get_reason_phrase()}` : ''}`);
                    resolve(bytes);
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    destroy() {
        this._httpSession?.abort();
        this._httpSession = null;
        if (this._netId)
            this._netMonitor.disconnect(this._netId);
        this._netId = 0;
        this._disconnect();
        this._onStates = this._onStatus = () => {};
    }

    // ---------------------------------------------------------------- internal

    _setStatus(status, detail = '') {
        this.status = status;
        this._onStatus(status, detail);
    }

    _connect() {
        if (!this._url || !this._token) {
            this._setStatus(Status.UNCONFIGURED);
            return;
        }

        let wsUrl;
        try {
            const uri = GLib.Uri.parse(this._url, GLib.UriFlags.NONE);
            const scheme = uri.get_scheme() === 'https' ? 'wss' : 'ws';
            wsUrl = `${scheme}://${uri.get_host()}${uri.get_port() > 0 ? `:${uri.get_port()}` : ''}${uri.get_path().replace(/\/+$/, '')}/api/websocket`;
        } catch (e) {
            this._setStatus(Status.DISCONNECTED, `Invalid URL: ${e.message}`);
            return;
        }

        this._setStatus(Status.CONNECTING);
        this._session = new Soup.Session({timeout: 20});
        this._cancellable = new Gio.Cancellable();
        const msg = Soup.Message.new('GET', wsUrl);
        if (this._insecure)
            msg.connect('accept-certificate', () => true);

        const session = this._session;
        session.websocket_connect_async(msg, null, null, GLib.PRIORITY_DEFAULT, this._cancellable, (s, res) => {
            if (session !== this._session)
                return; // stale attempt
            try {
                this._conn = s.websocket_connect_finish(res);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    this._log(`connect failed: ${e.message}`);
                    this._setStatus(Status.DISCONNECTED, e.message);
                    this._reconnectSoon();
                }
                return;
            }
            this._conn.set_keepalive_interval(30);
            try {
                this._conn.keepalive_pong_timeout = 20;
            } catch {}
            this._conn.max_incoming_payload_size = 0; // unlimited (initial state dumps can be large)
            this._conn.connect('message', (_c, type, bytes) => {
                if (type === Soup.WebsocketDataType.TEXT)
                    this._onMessage(new TextDecoder().decode(bytes.toArray()));
            });
            this._conn.connect('closed', () => this._onClosed());
            this._conn.connect('error', (_c, err) => this._log(`ws error: ${err.message}`));
        });
    }

    _disconnect() {
        if (this._reconnectId)
            GLib.source_remove(this._reconnectId);
        this._reconnectId = 0;
        this._cancellable?.cancel();
        this._cancellable = null;
        const conn = this._conn;
        this._conn = null;
        if (conn && conn.get_state() === Soup.WebsocketState.OPEN)
            conn.close(Soup.WebsocketCloseCode.NORMAL, null);
        this._session?.abort();
        this._session = null;
        this._subId = null;
        for (const {reject} of this._pending.values())
            reject(new Error('Disconnected'));
        this._pending.clear();
    }

    _onClosed() {
        if (!this._conn)
            return; // closed by us
        this._conn = null;
        this._subId = null;
        for (const {reject} of this._pending.values())
            reject(new Error('Connection closed'));
        this._pending.clear();
        if (this.status !== Status.AUTH_FAILED) {
            this._setStatus(Status.DISCONNECTED, 'Connection closed');
            this._reconnectSoon();
        }
    }

    _reconnectSoon(delay = this._backoff) {
        if (this._reconnectId)
            GLib.source_remove(this._reconnectId);
        this._backoff = Math.min(this._backoff * 2, MAX_BACKOFF_S);
        this._reconnectId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delay, () => {
            this._reconnectId = 0;
            this._disconnect();
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sendRaw(obj) {
        if (this._conn?.get_state() !== Soup.WebsocketState.OPEN)
            throw new Error('Not connected');
        this._conn.send_text(JSON.stringify(obj));
    }

    _send(msg) {
        return new Promise((resolve, reject) => {
            if (this.status !== Status.CONNECTED) {
                reject(new Error('Not connected to Home Assistant'));
                return;
            }
            const id = this._nextId++;
            this._pending.set(id, {resolve, reject});
            try {
                this._sendRaw({...msg, id});
            } catch (e) {
                this._pending.delete(id);
                reject(e);
            }
        });
    }

    _onMessage(text) {
        let msg;
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }

        switch (msg.type) {
        case 'auth_required':
            this._sendRaw({type: 'auth', access_token: this._token});
            break;
        case 'auth_ok':
            this._backoff = 2;
            this._setStatus(Status.CONNECTED, msg.ha_version ?? '');
            this._resubscribe();
            break;
        case 'auth_invalid':
            this._setStatus(Status.AUTH_FAILED, msg.message ?? 'Invalid token');
            this._conn?.close(Soup.WebsocketCloseCode.NORMAL, null);
            break;
        case 'result': {
            const p = this._pending.get(msg.id);
            if (!p)
                break;
            this._pending.delete(msg.id);
            if (msg.success)
                p.resolve(msg.result);
            else
                p.reject(new Error(msg.error?.message ?? 'Request failed'));
            break;
        }
        case 'event':
            if (msg.id === this._subId)
                this._applyEntityEvent(msg.event);
            break;
        }
    }

    async _resubscribe() {
        const old = this._subId;
        this._subId = null;
        if (old !== null)
            this._send({type: 'unsubscribe_events', subscription: old}).catch(() => {});

        // Drop states we no longer care about.
        const wanted = new Set(this._entities);
        const removed = [...this._states.keys()].filter(id => !wanted.has(id));
        removed.forEach(id => this._states.delete(id));

        if (this._entities.length === 0) {
            this._onStates(new Set(removed));
            return;
        }

        // Register the id before sending so the first event (sent right after the result) is not lost.
        const id = this._nextId++;
        this._subId = id;
        this._pending.set(id, {resolve: () => {}, reject: e => this._log(`subscribe failed: ${e.message}`)});
        try {
            this._sendRaw({id, type: 'subscribe_entities', entity_ids: this._entities});
        } catch (e) {
            this._log(`subscribe failed: ${e.message}`);
        }
    }

    // Compressed state format, see homeassistant/components/websocket_api/messages.py
    _applyEntityEvent(ev) {
        const changed = new Set();
        for (const [id, s] of Object.entries(ev.a ?? {})) {
            this._states.set(id, {
                entity_id: id,
                state: s.s,
                attributes: s.a ?? {},
                last_changed: s.lc,
                last_updated: s.lu ?? s.lc,
            });
            changed.add(id);
        }
        for (const [id, diff] of Object.entries(ev.c ?? {})) {
            const cur = this._states.get(id);
            if (!cur)
                continue;
            const plus = diff['+'];
            if (plus) {
                if ('s' in plus)
                    cur.state = plus.s;
                if (plus.a)
                    Object.assign(cur.attributes, plus.a);
                if ('lc' in plus)
                    cur.last_changed = cur.last_updated = plus.lc;
                if ('lu' in plus)
                    cur.last_updated = plus.lu;
            }
            for (const key of diff['-']?.a ?? [])
                delete cur.attributes[key];
            changed.add(id);
        }
        for (const id of ev.r ?? []) {
            this._states.delete(id);
            changed.add(id);
        }
        if (changed.size)
            this._onStates(changed);
    }
}
