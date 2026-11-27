// Functions injected into the page with chrome.scripting.executeScript.
//
// IMPORTANT: Chrome serializes each function with Function.prototype.toString,
// so every function here must be fully self-contained: no imports, no shared
// helpers, no references to module-level names. Helpers are duplicated inside
// the functions that need them on purpose.
//
// Errors are returned as { __error } instead of thrown, so the service worker
// gets a readable message on every Chrome version.

export function hooksPresent() {
  return Boolean(window[Symbol.for('page-mcp-bridge')]);
}

export function pageInfo() {
  try {
    const meta = (name) =>
      document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content') ?? undefined;
    const nav = performance.getEntriesByType('navigation')[0];
    const capture = window[Symbol.for('page-mcp-bridge')];

    const frameworks = [];
    if (window.__NEXT_DATA__ || document.getElementById('__next')) frameworks.push('Next.js');
    if (window.__NUXT__ || window.$nuxt) frameworks.push('Nuxt');
    if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__?.renderers?.size || document.querySelector('[data-reactroot]')) frameworks.push('React');
    if (window.__VUE__ || document.querySelector('[data-v-app]')) frameworks.push('Vue');
    const ngVersion = document.querySelector('[ng-version]')?.getAttribute('ng-version');
    if (ngVersion) frameworks.push(`Angular ${ngVersion}`);
    if (document.querySelector('[class*="svelte-"]')) frameworks.push('Svelte');
    if (window.jQuery) frameworks.push(`jQuery ${window.jQuery.fn?.jquery ?? ''}`.trim());
    if (document.querySelector('astro-island')) frameworks.push('Astro');

    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      lang: document.documentElement.lang || undefined,
      charset: document.characterSet,
      referrer: document.referrer || undefined,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      documentSize: {
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      },
      meta: {
        description: meta('description'),
        viewport: meta('viewport'),
        robots: meta('robots'),
        ogTitle: meta('og:title'),
        canonical: document.querySelector('link[rel="canonical"]')?.href,
      },
      navigation: nav
        ? {
            type: nav.type,
            httpStatus: nav.responseStatus || undefined,
            domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
            loadMs: Math.round(nav.loadEventEnd) || undefined,
            transferBytes: nav.transferSize,
          }
        : undefined,
      counts: {
        elements: document.getElementsByTagName('*').length,
        links: document.links.length,
        images: document.images.length,
        forms: document.forms.length,
        iframes: document.getElementsByTagName('iframe').length,
        scripts: document.scripts.length,
      },
      frameworks,
      capture: capture
        ? {
            since: new Date(capture.startedAt).toISOString(),
            consoleEntries: capture.console.length,
            consoleErrors: capture.console.filter((e) => e.level === 'error' || e.level === 'exception').length,
            networkRequests: capture.network.length,
          }
        : 'not active on this page',
    };
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function getDom({ selector, mode = 'outline', maxDepth = 15, maxChars = 40000 }) {
  try {
    const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
    let root;
    try {
      root = selector
        ? document.querySelector(selector)
        : mode === 'text'
          ? document.body || document.documentElement
          : document.documentElement;
    } catch {
      return { __error: `Invalid CSS selector: ${selector}` };
    }
    if (!root) return { __error: `No element matches selector: ${selector}` };

    const finishText = (text, extra = {}) => {
      const truncated = text.length > maxChars;
      return {
        mode,
        selector: selector || null,
        chars: text.length,
        truncated,
        ...extra,
        _text: truncated ? `${text.slice(0, maxChars)}\n… [truncated ${text.length - maxChars} chars]` : text,
      };
    };

    if (mode === 'text') return finishText(root.innerText ?? root.textContent ?? '');

    if (mode === 'html') {
      const clone = root.cloneNode(true);
      const strip = (el) => {
        for (const node of el.querySelectorAll('script, style')) {
          if (node.textContent.trim()) node.textContent = `/* ${node.textContent.length} chars stripped */`;
        }
        for (const svg of el.querySelectorAll('svg')) {
          if (svg.innerHTML.length > 200) svg.innerHTML = '<!-- svg content stripped -->';
        }
      };
      if (clone.querySelectorAll) strip(clone);
      return finishText(clone.outerHTML ?? '');
    }

    // outline
    // HEAD is skipped below the root (get_page_info covers title and meta);
    // pass selector "head" to see it.
    const SKIP = new Set(['HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'BASE']);
    const ATTRS = ['role', 'aria-label', 'aria-expanded', 'aria-hidden', 'href', 'src', 'alt', 'title', 'type', 'name',
      'placeholder', 'for', 'action', 'method', 'data-testid', 'data-test', 'data-cy', 'disabled', 'checked', 'selected',
      'required', 'readonly', 'contenteditable', 'target'];
    const lines = [];
    let chars = 0;
    let nodes = 0;
    let stopped = false;

    const ownText = (el) => {
      let text = '';
      for (const child of el.childNodes) if (child.nodeType === 3) text += child.textContent;
      return text.replace(/\s+/g, ' ').trim();
    };

    const describe = (el) => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += `#${el.id}`;
      const cls = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
      const classes = cls.trim().split(/\s+/).filter(Boolean);
      if (classes.length) s += `.${classes.slice(0, 4).join('.')}${classes.length > 4 ? '…' : ''}`;
      const attrs = [];
      for (const name of ATTRS) {
        if (!el.hasAttribute(name)) continue;
        const value = el.getAttribute(name);
        attrs.push(value === '' ? name : `${name}="${truncate(value, 80)}"`);
      }
      if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && el.type !== 'password' && el.value) {
        attrs.push(`value="${truncate(String(el.value), 60)}"`);
      }
      if (attrs.length) s += ` [${attrs.join(' ')}]`;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) s += ' (hidden)';
      const text = ownText(el);
      if (text) s += ` "${truncate(text, 100)}"`;
      return s;
    };

    const emit = (line) => {
      if (chars + line.length > maxChars) {
        stopped = true;
        return;
      }
      lines.push(line);
      chars += line.length + 1;
    };

    const walk = (el, depth) => {
      if (stopped || (el !== root && SKIP.has(el.tagName))) return;
      if (el.hasAttribute('data-page-mcp-bridge')) return; // our action highlight
      nodes++;
      const indent = '  '.repeat(depth);
      emit(indent + describe(el));
      if (stopped) return;
      if (el.tagName === 'svg' || el.tagName === 'SVG') return;
      if (el.tagName === 'IFRAME') return;
      const children = [...el.children].filter((c) => !SKIP.has(c.tagName));
      if (el.shadowRoot) {
        emit(`${indent}  #shadow-root`);
        for (const child of el.shadowRoot.children) walk(child, depth + 2);
      }
      if (!children.length) return;
      if (depth >= maxDepth) {
        emit(`${indent}  … ${children.length} child element(s), raise maxDepth or use a selector`);
        return;
      }
      for (const child of children) {
        if (stopped) break;
        walk(child, depth + 1);
      }
    };

    walk(root, 0);
    if (stopped) lines.push(`… [output truncated at ${maxChars} chars; narrow it with a selector]`);
    return { mode, selector: selector || null, elementsShown: nodes, truncated: stopped, _text: lines.join('\n') };
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function querySelector({ selector, limit = 20, styles }) {
  try {
    let matches;
    try {
      matches = document.querySelectorAll(selector);
    } catch {
      return { __error: `Invalid CSS selector: ${selector}` };
    }
    const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
    const props = styles?.length
      ? styles
      : ['display', 'visibility', 'opacity', 'position', 'z-index', 'width', 'height', 'color', 'background-color', 'font-size'];

    const cssPath = (el) => {
      const parts = [];
      while (el && el.nodeType === 1 && el !== document.documentElement) {
        if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) {
          parts.unshift(`#${CSS.escape(el.id)}`);
          break;
        }
        let part = el.tagName.toLowerCase();
        const parent = el.parentElement;
        if (parent) {
          const same = [...parent.children].filter((c) => c.tagName === el.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(el) + 1})`;
        }
        parts.unshift(part);
        el = parent;
      }
      return parts.join(' > ') || 'html';
    };

    const elements = [...matches].slice(0, limit).map((el, index) => {
      const rect = el.getBoundingClientRect();
      const computed = getComputedStyle(el);
      const attributes = {};
      for (const attr of el.attributes) {
        if (attr.name === 'value' && el.type === 'password') continue;
        attributes[attr.name] = truncate(attr.value, 200);
      }
      const styleOut = {};
      for (const p of props) styleOut[p] = computed.getPropertyValue(p);
      const visible = typeof el.checkVisibility === 'function'
        ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        : rect.width > 0 && rect.height > 0;
      return {
        index,
        path: cssPath(el),
        tag: el.tagName.toLowerCase(),
        attributes,
        text: truncate((el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim(), 300),
        ...(el.matches('input, textarea, select') && el.type !== 'password' ? { value: truncate(String(el.value), 200) } : {}),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        visible,
        inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
        childElementCount: el.childElementCount,
        styles: styleOut,
      };
    });
    return { selector, totalMatches: matches.length, returned: elements.length, elements };
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function readConsole({ levels, search, limit = 100, clear = false }) {
  try {
    const state = window[Symbol.for('page-mcp-bridge')];
    if (!state) return { __error: 'Capture is not active on this page.' };
    const all = state.console;
    let entries = all;
    if (levels?.length) entries = entries.filter((e) => levels.includes(e.level));
    if (search) {
      const q = search.toLowerCase();
      entries = entries.filter((e) => e.text.toLowerCase().includes(q));
    }
    const counts = {};
    for (const e of all) counts[e.level] = (counts[e.level] || 0) + 1;
    const shown = entries.slice(-limit);
    const time = (t) => new Date(t).toISOString().slice(11, 23);
    const lines = shown.map(
      (e) => `[${time(e.time)}] ${e.level.toUpperCase().padEnd(9)} ${e.text}${e.source ? `\n    at ${e.source}` : ''}`,
    );
    const result = {
      pageUrl: location.href,
      capturingSince: new Date(state.startedAt).toISOString(),
      countsByLevel: counts,
      matched: entries.length,
      returned: shown.length,
      ...(state.dropped.console ? { droppedOldest: state.dropped.console } : {}),
      ...(clear ? { cleared: true } : {}),
      _text: lines.length ? lines.join('\n') : '(no matching console entries)',
    };
    if (clear) all.length = 0;
    return result;
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function readNetwork({ search, method, onlyFailed = false, includeResources = false, limit = 50, clear = false }) {
  try {
    const state = window[Symbol.for('page-mcp-bridge')];
    if (!state) return { __error: 'Capture is not active on this page.' };
    const q = search?.toLowerCase();
    const isFailed = (e) => e.state === 'failed' || (e.status != null && e.status >= 400);
    const size = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

    let requests = state.network;
    if (q) requests = requests.filter((e) => e.url.toLowerCase().includes(q));
    if (method) requests = requests.filter((e) => e.method === method.toUpperCase());
    if (onlyFailed) requests = requests.filter(isFailed);
    const shown = requests.slice(-limit);

    const lines = shown.map((e) => {
      const status = e.state === 'pending' ? 'pending' : e.error ? `FAILED (${e.error})` : String(e.status);
      const duration = e.durationMs != null ? `${e.durationMs}ms` : '';
      const type = e.contentType ? e.contentType.split(';')[0] : '';
      const bodyLen = typeof e.responseBody === 'string' && !e.responseBody.startsWith('[') ? size(e.responseBody.length) : '';
      return [e.id.padEnd(5), e.method.padEnd(6), status.padEnd(7), duration.padStart(7), e.kind.padEnd(5), e.url,
        type || bodyLen ? `(${[type, bodyLen].filter(Boolean).join(', ')})` : ''].join(' ').trimEnd();
    });

    const sections = [`fetch/XHR requests (${shown.length} of ${requests.length} matching):`];
    sections.push(lines.length ? lines.join('\n') : '(none)');

    let resourceCount;
    if (includeResources) {
      let resources = performance.getEntriesByType('resource')
        .filter((r) => r.initiatorType !== 'fetch' && r.initiatorType !== 'xmlhttprequest');
      if (q) resources = resources.filter((r) => r.name.toLowerCase().includes(q));
      if (onlyFailed) resources = resources.filter((r) => r.responseStatus >= 400);
      resourceCount = resources.length;
      const resLines = resources.slice(-limit).map((r) => {
        const cached = r.transferSize === 0 && r.decodedBodySize > 0 ? 'cache' : '';
        return [String(r.responseStatus || '-').padEnd(4), `${Math.round(r.duration)}ms`.padStart(7),
          r.initiatorType.padEnd(10), r.name, `(${[size(r.decodedBodySize), cached].filter(Boolean).join(', ')})`].join(' ');
      });
      sections.push('', `Static resources (${resLines.length} of ${resources.length}, from Resource Timing; no ids, no bodies):`);
      sections.push(resLines.length ? resLines.join('\n') : '(none)');
    }

    const result = {
      pageUrl: location.href,
      capturingSince: new Date(state.startedAt).toISOString(),
      totals: {
        captured: state.network.length,
        failed: state.network.filter(isFailed).length,
        pending: state.network.filter((e) => e.state === 'pending').length,
        ...(resourceCount != null ? { resources: resourceCount } : {}),
      },
      ...(state.dropped.network ? { droppedOldest: state.dropped.network } : {}),
      ...(clear ? { cleared: true } : {}),
      _text: sections.join('\n'),
    };
    if (clear) state.network.length = 0;
    return result;
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function readNetworkEntry({ id, revealSecrets = false }) {
  try {
    const state = window[Symbol.for('page-mcp-bridge')];
    if (!state) return { __error: 'Capture is not active on this page.' };
    const entry = state.network.find((e) => e.id === id);
    if (!entry) return { __error: `No captured request with id "${id}" (it may have been cleared, dropped, or the page reloaded).` };

    const SECRET = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
    const redact = (headers) => {
      if (!headers) return headers;
      const out = {};
      for (const [k, v] of Object.entries(headers)) {
        out[k] = !revealSecrets && SECRET.test(k) ? `[redacted, ${String(v).length} chars]` : v;
      }
      return out;
    };
    const pretty = (body, contentType) => {
      if (typeof body !== 'string') return body ?? '(none)';
      if (/json/i.test(contentType || '') || /^\s*[{[]/.test(body)) {
        try {
          return JSON.stringify(JSON.parse(body), null, 2);
        } catch {}
      }
      return body;
    };

    return {
      id: entry.id,
      kind: entry.kind,
      method: entry.method,
      url: entry.url,
      state: entry.state,
      status: entry.status,
      statusText: entry.statusText || undefined,
      error: entry.error || undefined,
      note: entry.note,
      startedAt: new Date(entry.startTime).toISOString(),
      durationMs: entry.durationMs,
      contentType: entry.contentType,
      requestHeaders: redact(entry.requestHeaders),
      responseHeaders: redact(entry.responseHeaders),
      ...(revealSecrets ? {} : { secrets: 'auth and cookie headers redacted (the user can allow secrets in the extension popup)' }),
      _text: `--- request body ---\n${pretty(entry.requestBody, entry.requestHeaders?.['content-type'] || entry.requestHeaders?.['Content-Type'])}\n\n--- response body ---\n${entry.state === 'pending' ? '(still pending)' : pretty(entry.responseBody, entry.contentType)}`,
    };
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

export function readStorage({ area = 'local', search, maxValueChars = 2000 }) {
  try {
    const storage = area === 'session' ? window.sessionStorage : window.localStorage;
    const q = search?.toLowerCase();
    const entries = [];
    let totalChars = 0;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      const value = storage.getItem(key) ?? '';
      totalChars += key.length + value.length;
      if (q && !key.toLowerCase().includes(q) && !value.toLowerCase().includes(q)) continue;
      entries.push({
        key,
        length: value.length,
        value: value.length > maxValueChars ? `${value.slice(0, maxValueChars)}… [${value.length - maxValueChars} more chars]` : value,
      });
    }
    entries.sort((a, b) => a.key.localeCompare(b.key));
    return { area: `${area}Storage`, origin: location.origin, totalKeys: storage.length, matched: entries.length, totalChars, entries };
  } catch (err) {
    return { __error: `Cannot read ${area}Storage: ${err?.message || err}` };
  }
}

export async function readIndexedDb({ database, store, limit = 25, maxValueChars = 2000 }) {
  try {
    if (!window.indexedDB?.databases) return { __error: 'IndexedDB is not available on this page.' };
    const req = (r) => new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const dbs = await indexedDB.databases();

    // Only open databases that already exist: indexedDB.open() on an unknown
    // name would create an empty database on the user's site.
    const openDb = (name) => new Promise((resolve, reject) => {
      if (!dbs.some((d) => d.name === name)) {
        reject(new Error(`No IndexedDB database named "${name}". Existing: ${dbs.map((d) => d.name).join(', ') || 'none'}`));
        return;
      }
      const r = indexedDB.open(name);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error(`Database "${name}" is blocked by another connection.`));
    });

    const preview = (value) => {
      let text;
      try {
        text = JSON.stringify(value, (k, v) => {
          if (v instanceof Blob) return `[Blob ${v.type} ${v.size} bytes]`;
          if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return `[Binary ${v.byteLength} bytes]`;
          if (typeof v === 'bigint') return `${v}n`;
          if (v instanceof Map) return Object.fromEntries(v);
          if (v instanceof Set) return [...v];
          return v;
        });
      } catch {
        text = String(value);
      }
      text ??= String(value);
      return text.length > maxValueChars ? `${text.slice(0, maxValueChars)}… [${text.length - maxValueChars} more chars]` : text;
    };

    if (!database) {
      const out = [];
      for (const info of dbs) {
        try {
          const db = await openDb(info.name);
          const stores = [];
          for (const name of db.objectStoreNames) {
            const tx = db.transaction(name, 'readonly');
            const os = tx.objectStore(name);
            stores.push({
              name,
              keyPath: os.keyPath,
              autoIncrement: os.autoIncrement,
              indexes: [...os.indexNames],
              count: await req(os.count()),
            });
          }
          db.close();
          out.push({ name: info.name, version: info.version, stores });
        } catch (err) {
          out.push({ name: info.name, version: info.version, error: String(err?.message || err) });
        }
      }
      return { origin: location.origin, databases: out };
    }

    const db = await openDb(database);
    try {
      if (!store) {
        return { database, version: db.version, stores: [...db.objectStoreNames], hint: 'Pass store to read records.' };
      }
      if (!db.objectStoreNames.contains(store)) {
        return { __error: `No object store "${store}" in "${database}". Stores: ${[...db.objectStoreNames].join(', ')}` };
      }
      const os = db.transaction(store, 'readonly').objectStore(store);
      const total = await req(os.count());
      const records = await new Promise((resolve, reject) => {
        const rows = [];
        const cursorReq = os.openCursor();
        cursorReq.onerror = () => reject(cursorReq.error);
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || rows.length >= limit) return resolve(rows);
          rows.push({ key: preview(cursor.key), value: preview(cursor.value) });
          cursor.continue();
        };
      });
      return { database, store, keyPath: os.keyPath, total, returned: records.length, records };
    } finally {
      db.close();
    }
  } catch (err) {
    return { __error: String(err?.message || err) };
  }
}

// ----------------------------------------------------------- action support

// Where the console buffer stands, so errors caused by an action can be told apart.
export function consoleMarker() {
  const state = window[Symbol.for('page-mcp-bridge')];
  return state ? { seq: state.seq, startedAt: state.startedAt } : null;
}

// Errors logged since a marker. If the page navigated (a new buffer), returns
// all errors of the new page.
export function consoleSince(marker) {
  const state = window[Symbol.for('page-mcp-bridge')];
  if (!state || !marker) return [];
  const samePage = marker.startedAt === state.startedAt;
  return state.console
    .filter((e) => (e.level === 'error' || e.level === 'exception') && (!samePage || e.seq > marker.seq))
    .slice(-10)
    .map((e) => `${e.level}: ${e.text.length > 500 ? `${e.text.slice(0, 500)}…` : e.text}`);
}

// Called with `this` bound to the value to serialize (Runtime.callFunctionOn).
// Turns any JavaScript value into JSON-friendly data an agent can read.
export function serializeThis() {
  const seen = new WeakSet();
  const ser = (v, depth) => {
    if (v === null || v === undefined) return v ?? null;
    const t = typeof v;
    if (t === 'string') return v.length > 20000 ? `${v.slice(0, 20000)}… [${v.length - 20000} more chars]` : v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'boolean') return v;
    if (t === 'bigint') return `${v}n`;
    if (t === 'symbol') return v.toString();
    if (t === 'function') return `[Function ${v.name || 'anonymous'}]`;
    if (v instanceof Error) return { error: `${v.name}: ${v.message}`, stack: v.stack };
    if (typeof Node !== 'undefined' && v instanceof Node) {
      if (v.nodeType !== 1) return `[${v.nodeName}]`;
      const cls = typeof v.className === 'string' && v.className.trim() ? `.${v.className.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
      const html = v.outerHTML;
      return { element: `<${v.tagName.toLowerCase()}${v.id ? `#${v.id}` : ''}${cls}>`, outerHTML: html.length > 500 ? `${html.slice(0, 500)}…` : html };
    }
    if (v === window) return '[Window]';
    if (depth > 6) return Array.isArray(v) ? `[Array(${v.length})]` : '[Object]';
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    if (Array.isArray(v) || (typeof NodeList !== 'undefined' && v instanceof NodeList) || (typeof HTMLCollection !== 'undefined' && v instanceof HTMLCollection)) {
      const arr = [...v];
      const out = arr.slice(0, 200).map((x) => ser(x, depth + 1));
      if (arr.length > 200) out.push(`… ${arr.length - 200} more`);
      return out;
    }
    if (v instanceof Map) return { Map: [...v].slice(0, 200).map(([k, x]) => [ser(k, depth + 1), ser(x, depth + 1)]) };
    if (v instanceof Set) return { Set: [...v].slice(0, 200).map((x) => ser(x, depth + 1)) };
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `[${v.constructor.name} ${v.byteLength} bytes]`;
    const out = {};
    const keys = Object.keys(v);
    for (const k of keys.slice(0, 200)) {
      try {
        out[k] = ser(v[k], depth + 1);
      } catch {
        out[k] = '[unreadable]';
      }
    }
    if (keys.length > 200) out['…'] = `${keys.length - 200} more keys`;
    return out;
  };
  return ser(this, 0);
}

// @store-strip-start (runs to the end of the file)
// Fallback for evaluate_js without the debugger. Uses eval in the page's world,
// so pages whose Content Security Policy forbids eval will refuse it.
export async function evalInPage(code) {
  // eval gives the value of the last statement but has no top-level await.
  // For code that awaits, run it as an async function: as an expression
  // first, else as a function body (where `return` gives the result).
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = async () => {
    try {
      return await (0, eval)(code);
    } catch (err) {
      // V8 reports a stray await as e.g. "Unexpected identifier", so look at the code.
      if (!(err instanceof SyntaxError) || !/\bawait\b/.test(code)) throw err;
    }
    let fn;
    try {
      fn = new AsyncFunction(`return (${code}
);`);
    } catch {
      fn = new AsyncFunction(code);
    }
    return fn();
  };
  let value;
  try {
    value = await run();
  } catch (err) {
    if (err instanceof EvalError || /Content Security Policy|unsafe-eval/i.test(String(err?.message))) {
      return { __error: "This page's Content Security Policy blocks eval. Turn on real input (Chrome debugger) in the extension popup to run JavaScript here." };
    }
    return { __error: `${err?.name ?? 'Error'}: ${err?.message ?? err}` };
  }
  const seen = new WeakSet();
  const ser = (v, depth) => {
    if (v === null || v === undefined) return v ?? null;
    const t = typeof v;
    if (t === 'string') return v.length > 20000 ? `${v.slice(0, 20000)}…` : v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'boolean') return v;
    if (t === 'bigint') return `${v}n`;
    if (t === 'symbol' || t === 'function') return t === 'function' ? `[Function ${v.name || 'anonymous'}]` : v.toString();
    if (v instanceof Error) return { error: `${v.name}: ${v.message}`, stack: v.stack };
    if (v instanceof Node) return v.nodeType === 1 ? { element: `<${v.tagName.toLowerCase()}${v.id ? `#${v.id}` : ''}>`, outerHTML: v.outerHTML.slice(0, 500) } : `[${v.nodeName}]`;
    if (v === window) return '[Window]';
    if (depth > 6) return '[…]';
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection) return [...v].slice(0, 200).map((x) => ser(x, depth + 1));
    if (v instanceof Map) return { Map: [...v].slice(0, 200).map(([k, x]) => [ser(k, depth + 1), ser(x, depth + 1)]) };
    if (v instanceof Set) return { Set: [...v].slice(0, 200).map((x) => ser(x, depth + 1)) };
    if (v instanceof Date) return v.toISOString();
    const out = {};
    for (const k of Object.keys(v).slice(0, 200)) {
      try {
        out[k] = ser(v[k], depth + 1);
      } catch {
        out[k] = '[unreadable]';
      }
    }
    return out;
  };
  return { result: ser(value, 0), type: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value };
}
