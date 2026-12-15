/**
 * WebSocket relay hub.
 *
 * One host (the machine playing the local files) and zero or more guests.
 * Guests receive every SYNC_STATE frame; the hub caches the latest state so a
 * guest that joins mid-song can jump straight into the right position.
 */

import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import {
  CLOSE,
  FLOOR_EVENTS,
  LIMITS,
  MSG,
  PROTOCOL_VERSION,
  ROLE,
  buildSyncState,
  envelope,
  errorFrame,
  parseMessage,
  validateHello,
  validateSyncPayload,
} from './protocol.js';

export class SyncHub {
  /**
   * @param {{server: import('node:http').Server, logger: object, nodeName: string,
   *          version: string, libraryCount?: number, wsPath?: string,
   *          heartbeatMs?: number, helloTimeoutMs?: number, staleStateMs?: number}} options
   */
  constructor({ server, logger, nodeName, version, libraryCount = 0, libraryCountProvider = null, wsPath = '/ws', heartbeatMs = 15000, helloTimeoutMs = 5000, staleStateMs = 10 * 60 * 1000, floorEvents = FLOOR_EVENTS }) {
    this.server = server;
    this.logger = logger;
    this.nodeName = nodeName;
    this.version = version;
    this.libraryCount = libraryCount;
    // Live size, so WELCOME does not report a snapshot taken at startup.
    this.libraryCountProvider = libraryCountProvider;
    this.wsPath = wsPath;
    this.heartbeatMs = heartbeatMs;
    this.helloTimeoutMs = helloTimeoutMs;
    this.staleStateMs = staleStateMs;
    // Events that may take the playback floor from the current source.
    this.floorEvents = new Set(floorEvents);

    this.serverId = randomUUID();
    this.clients = new Set();
    /** @type {null | {ws: import('ws').WebSocket, nodeName: string}} */
    this.host = null;
    /** @type {null | {ws: import('ws').WebSocket, nodeName: string}} current playback source */
    this.source = null;
    /** @type {Set<{ws: import('ws').WebSocket, nodeName: string}>} */
    this.guests = new Set();
    /** @type {{payload: object, receivedAt: number} | null} */
    this.lastState = null;
    this.heartbeatTimer = null;
    this.closed = false;
    this.startedAt = Date.now();
  }

  /** Wire the hub into the HTTP server's upgrade path. */
  attach() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessageBytes });
    this.wss.on('connection', (ws, req) => this.#onConnection(ws, req));
    this.wss.on('error', (error) => this.logger.error(`websocket server error: ${error.message}`));

    this.server.on('upgrade', this.#onUpgrade);
    this.heartbeatTimer = setInterval(() => this.#heartbeat(), this.heartbeatMs);
    this.heartbeatTimer.unref?.();
    return this;
  }

  /** @param {number} count */
  setLibraryCount(count) {
    this.libraryCount = count;
  }

  status() {
    return {
      hostConnected: Boolean(this.host),
      hostNode: this.host?.nodeName ?? null,
      sourceNode: this.source?.nodeName ?? null,
      guests: this.guests.size,
      clients: this.clients.size,
      lastStateAt: this.lastState?.receivedAt ?? null,
      lastStateAgeMs: this.lastState ? Date.now() - this.lastState.receivedAt : null,
    };
  }

  shutdown() {
    this.closed = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.server.off('upgrade', this.#onUpgrade);
    for (const client of this.clients) {
      try {
        client.ws.close(CLOSE.SERVER_SHUTDOWN, 'daemon shutting down');
      } catch {
        /* already gone */
      }
    }
    this.clients.clear();
    this.guests.clear();
    this.host = null;
    this.source = null;
    this.lastState = null;
    try {
      this.wss?.close();
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // socket lifecycle
  // ---------------------------------------------------------------------------

  #onUpgrade = (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== this.wsPath) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
  };

  #onConnection(ws, req) {
    if (this.closed) {
      ws.close(CLOSE.SERVER_SHUTDOWN, 'daemon shutting down');
      return;
    }
    const client = {
      id: randomUUID().slice(0, 8),
      ws,
      role: null,
      nodeName: null,
      alive: true,
      remote: req?.socket?.remoteAddress ?? 'unknown',
      helloTimer: null,
    };
    this.clients.add(client);
    client.helloTimer = setTimeout(() => {
      if (!client.role) this.#close(client, CLOSE.HELLO_TIMEOUT, 'HELLO expected within 5s');
    }, this.helloTimeoutMs);
    client.helloTimer.unref?.();

    ws.on('message', (data, isBinary) => this.#onMessage(client, data, isBinary));
    ws.on('pong', () => {
      client.alive = true;
      client.missedPings = 0;
    });
    ws.on('close', () => this.#onClose(client));
    ws.on('error', (error) => this.logger.debug(`socket error ${client.id}: ${error.message}`));

    this.logger.debug(`client ${client.id} connected from ${client.remote}`);
  }

  #onClose(client) {
    if (client.helloTimer) clearTimeout(client.helloTimer);
    this.clients.delete(client);

    if (this.host === client) {
      this.host = null;
      this.source = null;
      this.lastState = null;
      this.logger.info(`host ${client.nodeName ?? client.id} disconnected`);
      this.#broadcastToGuests({ type: MSG.SESSION_END, timestamp: Date.now(), payload: { reason: 'host-disconnected' } });
      return;
    }
    if (this.guests.delete(client)) {
      if (this.source === client) {
        this.source = null;
        this.lastState = null;
      }
      this.logger.info(`guest ${client.nodeName ?? client.id} left (${this.guests.size} remaining)`);
      if (this.host) {
        this.#send(this.host, envelope(MSG.GUEST_LEFT, { guests: this.guests.size, nodeName: client.nodeName }));
      }
    }
  }

  #libraryCount() {
    if (typeof this.libraryCountProvider === 'function') {
      try {
        return this.libraryCountProvider();
      } catch {
        /* fall back to the snapshot */
      }
    }
    return this.libraryCount;
  }

  #heartbeat() {
    for (const client of this.clients) {
      if (!client.alive) {
        // One missed pong can just be a throttled/hidden window, so allow a few
        // misses before dropping the connection.
        client.missedPings = (client.missedPings ?? 0) + 1;
        if (client.missedPings >= 3) {
          this.logger.info(`client ${client.id} missed 3 heartbeats; dropping`);
          try {
            client.ws.terminate();
          } catch {
            /* ignore */
          }
          continue;
        }
        this.logger.debug(`client ${client.id} missed heartbeat ${client.missedPings}/3`);
      } else {
        client.missedPings = 0;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // protocol
  // ---------------------------------------------------------------------------

  #onMessage(client, data, isBinary) {
    if (isBinary) {
      this.#fail(client, CLOSE.PROTOCOL_ERROR, 'Binary frames are not supported');
      return;
    }
    const parsed = parseMessage(data);
    if (!parsed.ok) {
      this.#fail(client, CLOSE.PROTOCOL_ERROR, parsed.error);
      return;
    }
    const message = parsed.message;

    switch (message.type) {
      case MSG.HELLO:
        this.#handleHello(client, message.payload);
        return;
      case MSG.SYNC_STATE:
        this.#handleSyncState(client, message);
        return;
      case MSG.REQUEST_STATE:
        this.#handleRequestState(client);
        return;
      case MSG.PING:
        this.#send(client, envelope(MSG.PONG, { timestamp: message.timestamp ?? Date.now() }));
        return;
      case MSG.PONG:
        client.alive = true;
        return;
      case MSG.SESSION_END:
        if (client !== this.host) {
          this.#sendError(client, 'NOT_HOST', 'Only the host can end a session');
          return;
        }
        this.lastState = null;
        this.source = this.host;
        this.logger.info('host ended the session');
        this.#broadcastToGuests({ type: MSG.SESSION_END, timestamp: Date.now(), payload: { reason: 'host-ended' } });
        return;
      default:
        this.#sendError(client, 'UNSUPPORTED', `Clients may not send "${message.type}"`);
    }
  }

  #handleHello(client, payload) {
    if (client.role) {
      this.#sendError(client, 'ALREADY_GREETED', 'HELLO was already received on this connection');
      return;
    }
    const validated = validateHello(payload);
    if (!validated.ok) {
      this.#fail(client, CLOSE.PROTOCOL_ERROR, validated.error);
      return;
    }

    if (validated.role === ROLE.HOST) {
      if (this.host && this.host !== client) {
        const sameNode = this.host.nodeName === validated.nodeName;
        if (sameNode) {
          this.logger.info(`host ${validated.nodeName} reconnected; replacing stale session`);
          this.#sendError(this.host, 'HOST_REPLACED', 'A newer host connection took over');
          if (this.source === this.host) this.source = null;
          this.#close(this.host, CLOSE.HOST_REPLACED, 'replaced by a newer host connection');
        } else {
          this.#sendError(client, 'HOST_TAKEN', `${this.host.nodeName} is already hosting this session`);
          this.#close(client, CLOSE.HOST_TAKEN, 'another host is already connected');
          return;
        }
      }
      this.host = client;
      if (!this.source) this.source = client;
      this.logger.info(`host connected: ${validated.nodeName}`);
    } else {
      this.guests.add(client);
      this.logger.info(`guest connected: ${validated.nodeName} (${this.guests.size} total)`);
    }

    client.role = validated.role;
    client.nodeName = validated.nodeName;
    if (client.helloTimer) clearTimeout(client.helloTimer);

    this.#send(
      client,
      envelope(MSG.WELCOME, {
        serverId: this.serverId,
        nodeName: this.nodeName,
        version: this.version,
        protocolVersion: PROTOCOL_VERSION,
        role: client.role,
        libraryCount: this.#libraryCount(),
        hostConnected: Boolean(this.host),
        guests: this.guests.size,
        wsPath: this.wsPath,
      }),
    );

    if (client.role === ROLE.HOST) {
      this.#broadcastToGuests(envelope(MSG.HOST_STATE, { connected: true, nodeName: client.nodeName }));
      return;
    }

    // Guest: replay the cached state (if fresh) and ask the current source for the truth.
    const source = this.source ?? this.host;
    if (this.lastState && Date.now() - this.lastState.receivedAt < this.staleStateMs) {
      this.#send(client, buildSyncState(this.lastState.payload, { sourceNode: this.lastState.payload.sourceNode ?? source?.nodeName ?? this.nodeName, now: this.lastState.receivedAt }));
    }
    if (this.host) {
      this.#send(this.host, envelope(MSG.GUEST_JOINED, { guests: this.guests.size, nodeName: client.nodeName }));
    }
    if (source) {
      if (source !== this.host) {
        this.#send(source, envelope(MSG.GUEST_JOINED, { guests: this.guests.size, nodeName: client.nodeName }));
      }
      this.#send(source, envelope(MSG.REQUEST_STATE, { requestedBy: client.nodeName }));
    } else {
      this.#send(client, envelope(MSG.HOST_STATE, { connected: false, nodeName: null }));
    }
  }

  #handleSyncState(client, message) {
    if (!client.role) {
      this.#sendError(client, 'HELLO_REQUIRED', 'Send HELLO before SYNC_STATE');
      return;
    }
    const validated = validateSyncPayload(message.payload);
    if (!validated.ok) {
      this.#sendError(client, 'INVALID_PAYLOAD', validated.error);
      return;
    }
    const event = validated.payload.event;
    if (client !== this.source) {
      if (!this.floorEvents.has(event)) {
        // PROGRESS and PAUSE from a listener never move the floor.
        this.logger.debug(`ignored ${event} from non-source ${client.nodeName ?? client.id}`);
        return;
      }
      this.logger.info(`${client.nodeName ?? client.id} took the floor (${event})`);
      this.source = client;
    }
    const now = Date.now();
    const sourceNode = client.nodeName || validated.payload.sourceNode || null;
    const frame = buildSyncState({ ...validated.payload, sourceNode }, { sourceNode: sourceNode ?? this.nodeName, now });
    this.lastState = { payload: frame.payload, receivedAt: now };
    // Everyone, including the source: the echo confirms the floor claim.
    this.#broadcast(frame);
  }

  #handleRequestState(client) {
    if (client.role !== ROLE.GUEST) {
      this.#sendError(client, 'NOT_GUEST', 'REQUEST_STATE is for guests');
      return;
    }
    if (this.lastState) {
      this.#send(client, buildSyncState(this.lastState.payload, { sourceNode: this.lastState.payload.sourceNode ?? this.source?.nodeName ?? this.host?.nodeName ?? this.nodeName, now: this.lastState.receivedAt }));
    }
    const source = this.source ?? this.host;
    if (source && source !== client) {
      this.#send(source, envelope(MSG.REQUEST_STATE, { requestedBy: client.nodeName }));
    }
  }

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  #broadcastToGuests(frame) {
    const data = JSON.stringify(frame);
    for (const guest of this.guests) {
      if (guest.ws.readyState === guest.ws.OPEN) {
        try {
          guest.ws.send(data);
        } catch (error) {
          this.logger.debug(`send to guest failed: ${error.message}`);
        }
      }
    }
  }

  /** Send a frame to every connected client except the sender. */
  #broadcast(frame, except = null) {
    const data = JSON.stringify(frame);
    for (const client of this.clients) {
      if (client === except) continue;
      if (client.ws.readyState !== client.ws.OPEN) continue;
      try {
        client.ws.send(data);
      } catch (error) {
        this.logger.debug(`broadcast failed: ${error.message}`);
      }
    }
  }

  #send(client, frame) {
    if (!client?.ws || client.ws.readyState !== client.ws.OPEN) return;
    try {
      client.ws.send(JSON.stringify(frame));
    } catch (error) {
      this.logger.debug(`send failed: ${error.message}`);
    }
  }

  #sendError(client, code, message) {
    this.#send(client, errorFrame(code, message));
  }

  #fail(client, closeCode, message) {
    this.#sendError(client, 'PROTOCOL_ERROR', message);
    this.#close(client, closeCode, message.slice(0, 120));
  }

  #close(client, code, reason) {
    try {
      client.ws.close(code, reason);
    } catch {
      /* ignore */
    }
    // Do not wait forever for a misbehaving peer.
    setTimeout(() => {
      try {
        client.ws.terminate();
      } catch {
        /* ignore */
      }
    }, 1000).unref?.();
  }
}
