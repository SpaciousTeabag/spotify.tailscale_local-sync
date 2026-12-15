/**
 * Tiny fake DOM + Spicetify mock, just rich enough to load `extension/local-sync.js`
 * inside a Node `vm` context and drive it against a real daemon.
 */

export class FakeElement {
  constructor(tagName = 'div', dom = null) {
    this.tagName = String(tagName).toUpperCase();
    this.dom = dom;
    this.children = [];
    this.parent = null;
    this.style = {};
    this.attributes = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    this.listeners = new Map();
    this.queryCache = new Map();
    this.textContent = '';
    this._innerHTML = '';
    this.className = '';
    this.id = '';
    this.title = '';
    this.value = '';
    this.type = '';
    this.placeholder = '';
    this.disabled = false;

    // media element bits
    this.src = '';
    this.volume = 1;
    this.paused = true;
    this.preload = '';
    this.error = null;
    this.duration = Number.NaN;
    this._position = 0;
    this._playingSince = null;
  }

  /** Playback position advances in real time while the element is "playing". */
  get currentTime() {
    if (this._playingSince === null) return this._position;
    return this._position + (Date.now() - this._playingSince) / 1000;
  }

  set currentTime(value) {
    const numeric = Number(value);
    this._position = Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
    if (this._playingSince !== null) this._playingSince = Date.now();
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null;
  }

  removeAttribute(name) {
    delete this.attributes[name];
    // Mirror the real DOM: clearing the src attribute stops the media load.
    if (name === 'src') this.src = '';
  }

  appendChild(child) {
    this.children.push(child);
    child.parent = this;
    if (child.id && this.dom?.registry) this.dom.registry.set(child.id, child);
    return child;
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  prepend(...nodes) {
    for (const node of nodes.reverse()) {
      this.children.unshift(node);
      node.parent = this;
      if (node.id && this.dom?.registry) this.dom.registry.set(node.id, node);
    }
  }

  /** Assigning innerHTML discards children, exactly like the real DOM. */
  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }

  /** True when the element is attached somewhere under document.body/html. */
  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.dom?.document?.body || node === this.dom?.document?.documentElement) return true;
      node = node.parent;
    }
    return false;
  }

  get parentElement() {
    return this.parent ?? null;
  }

  /** Non-null only while the element is in the document, like the real DOM. */
  get offsetParent() {
    return this.isConnected ? (this.parent ?? null) : null;
  }

  /** Layout box; tests can override this to simulate a collapsed container. */
  getBoundingClientRect() {
    return { left: 1000, top: 12, right: 1024, bottom: 36, width: 24, height: 24 };
  }

  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
    if (this.id && this.dom?.registry?.get(this.id) === this) this.dom.registry.delete(this.id);
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((entry) => entry !== handler));
  }

  dispatchEvent(event) {
    const payload = { target: this, ...event };
    for (const handler of [...(this.listeners.get(event.type) ?? [])]) handler(payload);
    return true;
  }

  click() {
    this.dispatchEvent({ type: 'click' });
  }

  querySelector(selector) {
    // Real tag lookups walk actual children so "is the inner <button> still
    // there?" is answerable — that invariant is what broke the first build.
    const tagMatch = /^([a-z][a-z0-9-]*)$/i.exec(selector);
    if (tagMatch) {
      const wanted = tagMatch[1].toUpperCase();
      const stack = [...this.children];
      while (stack.length) {
        const node = stack.shift();
        if (node.tagName === wanted) return node;
        stack.push(...node.children);
      }
      return null;
    }
    if (!this.queryCache.has(selector)) {
      const element = new FakeElement('div', this.dom);
      element.className = selector.replace(/^[.[]|]$/g, '');
      this.queryCache.set(selector, element);
    }
    return this.queryCache.get(selector);
  }

  querySelectorAll() {
    return [];
  }

  /** Media element API used by the guest engine. */
  load() {}

  play() {
    if (this._playingSince === null) this._playingSince = Date.now();
    this.paused = false;
    this.dispatchEvent({ type: 'playing' });
    return Promise.resolve();
  }

  pause() {
    if (this._playingSince !== null) {
      this._position += (Date.now() - this._playingSince) / 1000;
      this._playingSince = null;
    }
    this.paused = true;
  }
}

export function createFakeDom() {
  const registry = new Map();
  const dom = {
    registry,
    listeners: new Map(),
    byTag(tagName) {
      const target = String(tagName).toUpperCase();
      const found = [];
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (child.tagName === target) found.push(child);
          walk(child);
        }
      };
      walk(document.body);
      walk(document.documentElement);
      return found;
    },
  };

  const head = new FakeElement('head', dom);
  const body = new FakeElement('body', dom);
  const documentElement = new FakeElement('html', dom);

  const document = {
    readyState: 'complete',
    head,
    body,
    documentElement,
    createElement(tagName) {
      return new FakeElement(tagName, dom);
    },
    getElementById(id) {
      return registry.get(id) ?? null;
    },
    querySelector(selector) {
      // The extension mounts its top bar button into Spotify's action container.
      if (selector === '.main-actionButtons') {
        if (!registry.has('__mainActionButtons')) {
          const container = new FakeElement('div', dom);
          container.className = 'main-actionButtons';
          registry.set('__mainActionButtons', container);
          body.appendChild(container);
        }
        return registry.get('__mainActionButtons');
      }
      return null;
    },
    addEventListener(type, handler) {
      const list = dom.listeners.get(type) ?? [];
      list.push(handler);
      dom.listeners.set(type, list);
    },
    removeEventListener() {},
    dispatchEvent(event) {
      for (const handler of dom.listeners.get(event.type) ?? []) handler(event);
      return true;
    },
  };

  dom.document = document;
  return dom;
}

/**
 * Minimal Spicetify global: enough player surface for the host/guest engines,
 * plus a Topbar that mirrors the real wrapper's contract (inner <button>,
 * remount on navigation) so regressions like the innerHTML clobber are caught.
 * @param {ReturnType<typeof createFakeDom>} dom
 */
export function createSpicetifyMock(dom) {
  if (!dom) throw new Error('createSpicetifyMock requires the fake dom so elements belong to the same document');
  const listeners = new Map();
  const state = {
    data: null,
    playing: false,
    progress: 0,
    volume: 0.7,
  };
  const calls = { playUri: [], seek: [], play: 0, pause: 0, notifications: [], popups: [], shortcuts: [] };
  const topbarButtons = [];

  /** Mirrors spicetifyWrapper.js: Button(label, icon, onClick, disabled, isRight). */
  class TopbarButton {
    constructor(label, icon, onClick, disabled = false, isRight = false) {
      this.element = dom.document.createElement('div');
      this.element.classList.add('spicetify-topbar-button');
      this.button = dom.document.createElement('button');
      this.icon = icon;
      this.onClick = onClick;
      this.disabled = disabled;
      this.label = label;
      this.isRight = isRight;
      this.element.appendChild(this.button);
      topbarButtons.push(this);
      const container = isRight ? dom.document.querySelector('.main-actionButtons') : null;
      if (container) container.prepend(this.element);
    }

    get icon() {
      return this._icon;
    }

    set icon(value) {
      this._icon = value;
      // The real wrapper substitutes SVGIcons entries, otherwise writes raw HTML.
      this.button.innerHTML = value;
    }

    get onClick() {
      return this._onClick;
    }

    set onClick(handler) {
      this._onClick = handler;
      this.button.onclick = () => this._onClick(this);
    }

    get label() {
      return this._label;
    }

    set label(value) {
      this._label = value;
      this.button.setAttribute('aria-label', value);
    }

    get disabled() {
      return this._disabled;
    }

    set disabled(value) {
      this._disabled = value;
      this.button.disabled = value;
    }
  }

  const Spicetify = {
    Player: null, // filled below
    Topbar: {
      Button: TopbarButton,
      /** Mirrors the wrapper's remount pass; throws if an inner button vanished. */
      __remount() {
        const container = dom.document.querySelector('.main-actionButtons');
        for (const item of topbarButtons) {
          const inner = item.element.querySelector('button');
          inner.className = 'main-actionButtons-button';
          if (!item.element.isConnected && container) container.prepend(item.element);
        }
      },
    },
    PopupModal: {
      display(content) {
        calls.popups.push(content);
      },
      hide() {
        calls.popups.push({ closed: true });
      },
    },
    showNotification(message, isError) {
      calls.notifications.push({ message, isError });
    },
    Keyboard: {
      registerShortcut(keys, callback) {
        calls.shortcuts.push({ keys, callback });
      },
    },
  };

  const player = {
    get data() {
      return state.data;
    },
    addEventListener(type, callback) {
      const list = listeners.get(type) ?? [];
      list.push(callback);
      listeners.set(type, list);
    },
    removeEventListener(type, callback) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((entry) => entry !== callback));
    },
    isPlaying: () => state.playing,
    getProgress: () => state.progress,
    getDuration: () => state.data?.item?.duration?.milliseconds ?? 0,
    getVolume: () => state.volume,
    play() {
      calls.play += 1;
      state.playing = true;
    },
    pause() {
      calls.pause += 1;
      state.playing = false;
    },
    seek(position) {
      calls.seek.push(position);
      state.progress = position;
    },
    async playUri(uri) {
      calls.playUri.push(uri);
      // Mirror Spotify: playUri makes the item the now-playing track, so a
      // listener does not keep seeing a stale URI on every SYNC_STATE.
      if (state.data?.item) state.data = { ...state.data, item: { ...state.data.item, uri } };
      else state.data = { item: { uri, metadata: {} } };
      state.playing = true;
      return undefined;
    },
    /** Test hook: fire a Spicetify player event. */
    emit(type) {
      for (const callback of [...(listeners.get(type) ?? [])]) callback({ data: state.data });
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };

  Spicetify.Player = player;

  return {
    Spicetify,
    state,
    calls,
    player,
    topbarButtons,
  };
}
