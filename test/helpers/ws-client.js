/** Tiny WebSocket test client with a message queue and typed waits. */

import { WebSocket } from 'ws';

export class TestClient {
  #messages = [];
  #waiters = [];
  #ws = null;

  constructor(url) {
    this.url = url;
    this.closeInfo = null;
    this.welcome = null;
  }

  /**
   * @param {string} url
   * @param {{role: 'host'|'guest', nodeName: string, expectWelcome?: boolean}} options
   */
  static async connect(url, { role, nodeName, expectWelcome = true }) {
    const client = new TestClient(url);
    await client.#open();
    client.send({ type: 'HELLO', payload: { role, nodeName } });
    if (expectWelcome) client.welcome = await client.waitFor('WELCOME');
    return client;
  }

  #open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.#ws = ws;
      const timer = setTimeout(() => reject(new Error('timed out opening websocket')), 5000);
      ws.on('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      ws.on('message', (data) => {
        let parsed;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          parsed = { type: '__unparseable__' };
        }
        this.#deliver(parsed);
      });
      ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: reason?.toString() ?? '' };
        this.#flushWaiters();
      });
    });
  }

  get socket() {
    return this.#ws;
  }

  #deliver(message) {
    const index = this.#waiters.findIndex(
      (waiter) => waiter.type === message.type && (!waiter.predicate || waiter.predicate(message)),
    );
    if (index >= 0) {
      const [waiter] = this.#waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    this.#messages.push(message);
  }

  #flushWaiters() {
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`socket closed while waiting for ${waiter.type}`));
    }
  }

  /**
   * @param {string} type expected message type
   * @param {number} [timeoutMs]
   */
  waitFor(type, timeoutMs = 5000) {
    const bufferedIndex = this.#messages.findIndex((message) => message.type === type);
    if (bufferedIndex >= 0) {
      const [message] = this.#messages.splice(bufferedIndex, 1);
      return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  /**
   * Wait for the next message of `type` that also satisfies `predicate`.
   * Unlike waitFor, non-matching messages stay buffered for later waits.
   * @param {string} type
   * @param {(message: object) => boolean} predicate
   * @param {number} [timeoutMs]
   */
  waitForMatch(type, predicate, timeoutMs = 5000) {
    const bufferedIndex = this.#messages.findIndex((message) => message.type === type && predicate(message));
    if (bufferedIndex >= 0) {
      const [message] = this.#messages.splice(bufferedIndex, 1);
      return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const waiter = { type, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  /** Collect every message of a type within a short window (for broadcast checks). */
  async waitForClose(timeoutMs = 5000) {
    if (this.closeInfo) return this.closeInfo;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for close')), timeoutMs);
      this.#ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason?.toString() ?? '' });
      });
    });
  }

  send(message) {
    this.#ws.send(JSON.stringify(message));
  }

  sendRaw(text) {
    this.#ws.send(text);
  }

  close() {
    try {
      this.#ws?.close();
    } catch {
      /* ignore */
    }
  }

  terminate() {
    try {
      this.#ws?.terminate();
    } catch {
      /* ignore */
    }
  }
}
