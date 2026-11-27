// Runs in the page's own JavaScript world at document_start, before page scripts.
// Records console output, uncaught errors and fetch/XHR traffic into an in-page
// buffer. Nothing leaves the page from here: the service worker reads the buffer
// on demand (see page-functions.js) when an agent calls a tool.
//
// Every hook is wrapped in try/catch and always calls the original, so a bug
// here can never break the page.

(() => {
  const KEY = Symbol.for('page-mcp-bridge');
  if (window[KEY]) return;

  const MAX_CONSOLE = 1000;
  const MAX_NETWORK = 500;
  const MAX_TEXT = 5000;
  const MAX_BODY = 20000;
  const MAX_BODY_READ_BYTES = 2_000_000;
  const TEXTUAL = /json|text\/|xml|javascript|graphql|x-www-form-urlencoded|csv|yaml/i;

  const state = {
    version: 1,
    startedAt: Date.now(),
    console: [],
    network: [],
    dropped: { console: 0, network: 0 },
    seq: 0,
    netSeq: 0,
  };
  Object.defineProperty(window, KEY, { value: state, enumerable: false });

  // URL of this script, so our own frames can be skipped when finding a caller.
  const SELF = (new Error().stack || '').match(/(chrome-extension:\/\/[^/\s]+\/)/)?.[1] || '\u0000';

  const truncate = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);

  function push(list, item, max, kind) {
    list.push(item);
    if (list.length > max) {
      const extra = list.length - max;
      list.splice(0, extra);
      state.dropped[kind] += extra;
    }
  }

  function describeNode(node) {
    if (node.nodeType === 1) {
      let s = `<${node.tagName.toLowerCase()}`;
      if (node.id) s += `#${node.id}`;
      if (typeof node.className === 'string' && node.className.trim()) {
        s += `.${node.className.trim().split(/\s+/).slice(0, 3).join('.')}`;
      }
      return `${s}>`;
    }
    if (node.nodeType === 3) return `#text ${JSON.stringify(truncate(node.textContent, 80))}`;
    if (node.nodeType === 9) return '#document';
    return node.nodeName;
  }

  function describe(value, depth = 0, seen = new WeakSet()) {
    try {
      if (value === null) return 'null';
      const t = typeof value;
      if (t === 'string') return depth === 0 ? value : JSON.stringify(truncate(value, 300));
      if (t === 'bigint') return `${value}n`;
      if (t === 'number' || t === 'boolean' || t === 'undefined') return String(value);
      if (t === 'symbol') return value.toString();
      if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
      if (value instanceof Error) {
        const head = `${value.name}: ${value.message}`;
        if (depth > 0 || !value.stack) return head;
        return value.stack.startsWith(value.name) ? value.stack : `${head}\n${value.stack}`;
      }
      if (typeof Node !== 'undefined' && value instanceof Node) return describeNode(value);
      if (value === window) return '[Window]';
      if (seen.has(value)) return '[Circular]';
      if (depth >= 3) return Array.isArray(value) ? `[Array(${value.length})]` : '{…}';
      seen.add(value);

      if (Array.isArray(value)) {
        const items = value.slice(0, 50).map((v) => describe(v, depth + 1, seen));
        if (value.length > 50) items.push(`…${value.length - 50} more`);
        return `[${items.join(', ')}]`;
      }
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
      if (value instanceof RegExp) return String(value);
      if (value instanceof Map) {
        const items = [...value].slice(0, 30).map(([k, v]) => `${describe(k, depth + 1, seen)} => ${describe(v, depth + 1, seen)}`);
        return `Map(${value.size}) {${items.join(', ')}}`;
      }
      if (value instanceof Set) {
        const items = [...value].slice(0, 30).map((v) => describe(v, depth + 1, seen));
        return `Set(${value.size}) {${items.join(', ')}}`;
      }

      const ctor = value.constructor?.name;
      const prefix = ctor && ctor !== 'Object' ? `${ctor} ` : '';
      const keys = Object.keys(value);
      const items = keys.slice(0, 30).map((k) => {
        try {
          return `${k}: ${describe(value[k], depth + 1, seen)}`;
        } catch {
          return `${k}: [unreadable]`;
        }
      });
      if (keys.length > 30) items.push(`…${keys.length - 30} more`);
      return `${prefix}{${items.join(', ')}}`;
    } catch {
      return '[unserializable]';
    }
  }

  // Applies console format specifiers (%s %d %i %f %o %O %c) like DevTools does.
  function format(args) {
    if (!args.length) return '';
    let rest = args;
    let head = '';
    if (typeof args[0] === 'string' && /%[sdifoOc]/.test(args[0])) {
      let i = 1;
      head = args[0].replace(/%([sdifoOc%])/g, (match, spec) => {
        if (spec === '%') return '%';
        if (i >= args.length) return match;
        const arg = args[i++];
        if (spec === 'c') return '';
        if (spec === 'd' || spec === 'i') return String(parseInt(arg, 10));
        if (spec === 'f') return String(parseFloat(arg));
        if (spec === 's') return typeof arg === 'string' ? arg : describe(arg, 1);
        return describe(arg, 1);
      });
      rest = args.slice(i);
    } else {
      head = describe(args[0]);
      rest = args.slice(1);
    }
    return [head, ...rest.map((a) => describe(a))].join(' ');
  }

  function callerFrame() {
    const lines = (new Error().stack || '').split('\n').slice(1);
    const line = lines.find((l) => !l.includes(SELF));
    return line ? line.trim().replace(/^at\s+/, '') : undefined;
  }

  function record(level, text, source) {
    const entry = { seq: ++state.seq, level, time: Date.now(), text: truncate(text, MAX_TEXT) };
    if (source) entry.source = source;
    push(state.console, entry, MAX_CONSOLE, 'console');
  }

  // ----------------------------------------------------------- console

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    console[level] = function (...args) {
      try {
        record(level, format(args), level === 'warn' || level === 'error' ? callerFrame() : undefined);
      } catch {}
      return original.apply(this, args);
    };
  }

  window.addEventListener(
    'error',
    (event) => {
      try {
        if (event instanceof ErrorEvent) {
          const text = event.error ? describe(event.error) : event.message;
          const source = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined;
          record('exception', `Uncaught ${text}`, source);
          return;
        }
        const target = event.target;
        if (target && target !== window && target.tagName) {
          const url = target.currentSrc || target.src || target.href;
          if (url) record('error', `Failed to load <${target.tagName.toLowerCase()}>: ${url}`);
        }
      } catch {}
    },
    true,
  );

  window.addEventListener('unhandledrejection', (event) => {
    try {
      record('exception', `Unhandled promise rejection: ${describe(event.reason)}`);
    } catch {}
  });

  document.addEventListener(
    'securitypolicyviolation',
    (event) => {
      try {
        const where = event.sourceFile ? `${event.sourceFile}:${event.lineNumber}` : undefined;
        record('warn', `Content Security Policy blocked ${event.blockedURI || 'inline code'} (directive: ${event.violatedDirective})`, where);
      } catch {}
    },
    true,
  );

  // ----------------------------------------------------------- network

  function absolutize(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url);
    }
  }

  function headersToObject(headers) {
    if (!headers) return {};
    try {
      if (headers instanceof Headers) return Object.fromEntries(headers.entries());
      if (Array.isArray(headers)) return Object.fromEntries(headers.map(([k, v]) => [k, String(v)]));
      return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)]));
    } catch {
      return {};
    }
  }

  function parseRawHeaders(raw) {
    const out = {};
    for (const line of (raw || '').trim().split(/[\r\n]+/)) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return out;
  }

  function describeBody(body) {
    try {
      if (body == null) return null;
      if (typeof body === 'string') return truncate(body, MAX_BODY);
      if (body instanceof URLSearchParams) return truncate(body.toString(), MAX_BODY);
      if (body instanceof FormData) {
        const parts = [];
        for (const [k, v] of body) {
          parts.push(`${k}=${typeof v === 'string' ? truncate(v, 200) : `[File ${v.name}, ${v.size} bytes]`}`);
        }
        return `[FormData] ${parts.join('&')}`;
      }
      if (body instanceof Blob) return `[Blob ${body.type || 'unknown type'}, ${body.size} bytes]`;
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[Binary, ${body.byteLength} bytes]`;
      if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return '[ReadableStream]';
      if (typeof Document !== 'undefined' && body instanceof Document) {
        return truncate(new XMLSerializer().serializeToString(body), MAX_BODY);
      }
      return truncate(String(body), MAX_BODY);
    } catch {
      return '[unreadable body]';
    }
  }

  function startRequest(kind, method, url, requestHeaders, requestBody) {
    const entry = {
      id: `n${++state.netSeq}`,
      kind,
      method: String(method || 'GET').toUpperCase(),
      url: absolutize(url),
      startTime: Date.now(),
      t0: performance.now(),
      state: 'pending',
      status: null,
      statusText: '',
      contentType: null,
      requestHeaders,
      requestBody,
      responseHeaders: null,
      responseBody: null,
      durationMs: null,
      error: null,
    };
    push(state.network, entry, MAX_NETWORK, 'network');
    return entry;
  }

  function finish(entry, error) {
    entry.durationMs = Math.round(performance.now() - entry.t0);
    entry.error = error || null;
    entry.state = error ? 'failed' : 'done';
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function fetch(input, init) {
      let entry = null;
      try {
        const isRequest = typeof Request !== 'undefined' && input instanceof Request;
        const method = init?.method || (isRequest ? input.method : 'GET');
        const url = isRequest ? input.url : input instanceof URL ? input.href : String(input);
        const headers = headersToObject(init?.headers ?? (isRequest ? input.headers : null));
        const hasInitBody = init != null && 'body' in init;
        entry = startRequest('fetch', method, url, headers, hasInitBody ? describeBody(init.body) : null);
        if (isRequest && !hasInitBody && !/^(GET|HEAD)$/i.test(method)) {
          const target = entry;
          input
            .clone()
            .text()
            .then((t) => (target.requestBody = truncate(t, MAX_BODY)), () => {});
        }
      } catch {}

      const promise = nativeFetch.apply(this, arguments);

      if (entry) {
        const target = entry;
        promise.then(
          (response) => {
            try {
              target.status = response.status;
              target.statusText = response.statusText;
              target.responseHeaders = headersToObject(response.headers);
              target.contentType = response.headers.get('content-type');
              if (response.type === 'opaque') target.note = 'opaque (no-cors) response: status and body hidden by the browser';
              finish(target, null);
              const length = Number(response.headers.get('content-length') || 0);
              const type = target.contentType || '';
              if (type.includes('event-stream')) {
                target.responseBody = '[event stream, not captured]';
              } else if (length > MAX_BODY_READ_BYTES) {
                target.responseBody = `[not captured: ${length} bytes]`;
              } else if (!type || TEXTUAL.test(type)) {
                response
                  .clone()
                  .text()
                  .then((t) => (target.responseBody = truncate(t, MAX_BODY)), () => {});
              } else {
                target.responseBody = `[not captured: ${type}]`;
              }
            } catch {}
          },
          (err) => {
            try {
              finish(target, err?.name === 'AbortError' ? 'aborted' : describe(err, 1));
            } catch {}
          },
        );
      }
      return promise;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (typeof XHR === 'function') {
    const META = Symbol('page-mcp-bridge-xhr');
    const proto = XHR.prototype;
    const { open, send, setRequestHeader } = proto;

    proto.open = function (method, url) {
      try {
        this[META] = { method, url: String(url), headers: {} };
      } catch {}
      return open.apply(this, arguments);
    };

    proto.setRequestHeader = function (name, value) {
      try {
        if (this[META]) this[META].headers[name] = String(value);
      } catch {}
      return setRequestHeader.apply(this, arguments);
    };

    proto.send = function (body) {
      try {
        const meta = this[META];
        if (meta) {
          const xhr = this;
          const entry = startRequest('xhr', meta.method, meta.url, meta.headers, describeBody(body));
          let failure = null;
          xhr.addEventListener('error', () => (failure = 'network error'));
          xhr.addEventListener('abort', () => (failure = 'aborted'));
          xhr.addEventListener('timeout', () => (failure = 'timed out'));
          xhr.addEventListener('loadend', () => {
            try {
              entry.status = xhr.status;
              entry.statusText = xhr.statusText;
              entry.responseHeaders = parseRawHeaders(xhr.getAllResponseHeaders());
              entry.contentType = xhr.getResponseHeader('content-type');
              if (!failure) {
                const type = xhr.responseType;
                if (type === '' || type === 'text') entry.responseBody = truncate(xhr.responseText, MAX_BODY);
                else if (type === 'json') entry.responseBody = truncate(JSON.stringify(xhr.response), MAX_BODY);
                else entry.responseBody = `[responseType "${type}", not captured]`;
              }
              finish(entry, failure);
            } catch {}
          });
        }
      } catch {}
      return send.apply(this, arguments);
    };
  }
})();
