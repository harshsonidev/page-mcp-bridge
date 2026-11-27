// Service worker: keeps a WebSocket open to the local MCP server and answers
// its tool requests. Read-only tools live here; page control is in control.js.

import * as page from './page-functions.js';
import {
  DEFAULT_SETTINGS, getSettings, requireSetting, resolveTab, isInspectable, assertInspectable, tabMeta, runInPage,
  getWorkingTab, focusedTab, backgroundNote,
} from './lib.js';
import {
  CONTROL_HANDLERS, CONTROL_TOOLS, waitFor, detachAll, resetDebuggerRefusal, captureWithDebugger,
} from './control.js';

const APP = 'page-mcp-bridge';
const RECONNECT_ALARM = 'reconnect';
const MAX_ACTIVITY = 30;

let socket = null;
let connecting = false;
let reconnectWhenDone = false; // settings changed while a connection attempt was in flight
let reconnectTimer = null;
let backoffMs = 1000;

// ------------------------------------------------------------- settings/status

async function setStatus(status) {
  await chrome.storage.session.set({ status: { ...status, updatedAt: Date.now() } });
  const connected = status.state === 'connected';
  await chrome.action.setBadgeText({ text: connected ? 'ON' : '' });
  if (connected) await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
  await chrome.action.setTitle({
    title: connected ? `Page MCP Bridge: connected (port ${status.port})` : 'Page MCP Bridge: not connected',
  });
}

async function logActivity(item) {
  const { activity = [] } = await chrome.storage.session.get('activity');
  activity.unshift({ ...item, time: Date.now() });
  await chrome.storage.session.set({ activity: activity.slice(0, MAX_ACTIVITY) });
}

// ------------------------------------------------------------------ connection

async function connect() {
  if (connecting) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  try {
    const settings = await getSettings();
    if (!settings.enabled) {
      await setStatus({ state: 'disabled', port: settings.port });
      return;
    }
    clearTimeout(reconnectTimer);

    // Check over plain HTTP first. Chrome lists every refused WebSocket
    // connection under the extension's Errors on chrome://extensions, even when
    // the code handles it, but a caught fetch() failure logs nothing. So while
    // no agent is running, retries stay silent.
    const probe = await probeServer(settings.port);
    if (!probe.ok) {
      await setStatus({ state: 'disconnected', port: settings.port, lastError: probe.reason });
      scheduleReconnect();
      return;
    }

    const ws = new WebSocket(`ws://127.0.0.1:${settings.port}`);
    socket = ws;
    await setStatus({ state: 'connecting', port: settings.port });

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'hello',
        role: 'extension',
        app: APP,
        version: chrome.runtime.getManifest().version,
        userAgent: navigator.userAgent,
      }));
    };
    ws.onmessage = (event) => onMessage(ws, event.data, settings.port);
    ws.onerror = () => {}; // onclose follows with the details
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      const lastError = event.code === 1006
        ? `No MCP server is listening on port ${settings.port}.`
        : event.reason || `Connection closed (code ${event.code}).`;
      setStatus({ state: 'disconnected', port: settings.port, lastError });
      scheduleReconnect();
    };
  } finally {
    connecting = false;
    if (reconnectWhenDone) {
      reconnectWhenDone = false;
      disconnect('settings changed');
      connect();
    }
  }
}

async function probeServer(port) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/health`, { cache: 'no-store', signal: AbortSignal.timeout(2000) });
  } catch {
    return { ok: false, reason: `No MCP server is listening on port ${port}.` };
  }
  // 426 = a WebSocket-only server, such as a bridge from before /health existed.
  if (res.status === 426) return { ok: true };
  try {
    const body = res.ok ? await res.json() : null;
    if (body?.app === APP) return { ok: true };
  } catch {}
  return { ok: false, reason: `Port ${port} is used by another program. Pick another port here and set PAGE_MCP_PORT to match.` };
}

function disconnect(reason) {
  const ws = socket;
  socket = null;
  ws?.close(1000, reason);
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoffMs);
  backoffMs = Math.min(backoffMs * 2, 15000);
}

async function onMessage(ws, data, port) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg.type === 'ping') {
    ws.send(JSON.stringify({ type: 'pong' }));
  } else if (msg.type === 'hello-ack') {
    if (msg.app !== APP) {
      ws.close(1000, 'not a Page MCP Bridge server');
      return;
    }
    backoffMs = 1000;
    await setStatus({ state: 'connected', port, since: Date.now() });
  } else if (msg.type === 'request') {
    handleRequest(ws, msg);
  }
}

async function handleRequest(ws, msg) {
  const started = Date.now();
  let response;
  let target;
  try {
    const handler = HANDLERS[msg.method];
    if (!handler && msg.method === 'evaluate_js') {
      throw new Error(
        'Running JavaScript is not available in the Chrome Web Store version of Page MCP Bridge. ' +
          'Use get_dom, query_selector and the action tools instead.',
      );
    }
    if (!handler) throw new Error(`Unknown tool: ${msg.method}`);
    const result = await handler(msg.params || {});
    if (result?.tab?.tabId != null && msg.method !== 'list_tabs') {
      const note = await backgroundNote(result.tab.tabId).catch(() => null);
      if (note) result.workingTab = note;
    }
    target = result?.tab?.url ?? result?.opened?.url ?? result?.closed?.url ?? result?.active?.url;
    response = { type: 'response', id: msg.id, result };
  } catch (err) {
    response = { type: 'response', id: msg.id, error: { message: err?.message || String(err) } };
  }
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(response));
  logActivity({
    tool: msg.method,
    act: CONTROL_TOOLS.has(msg.method),
    target: target ? safeHost(target) : undefined,
    ok: !response.error,
    error: response.error?.message,
    ms: Date.now() - started,
  });
}

function safeHost(url) {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

// --------------------------------------------------------------------- helpers

// Pages opened before the extension was installed or reloaded have no capture
// hooks. Install them now so capture starts from this moment.
async function ensureCapture(tab) {
  if (await runInPage(tab, page.hooksPresent)) return null;
  await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: 'MAIN',
    files: ['page-hooks.js'],
  });
  return 'Capture was not active on this tab (it was opened before the extension started), so it started just now and earlier events are missing. Ask the user to reload the tab to capture from page load.';
}

// -------------------------------------------------------------------- handlers

const STORAGE_OFF = 'Storage access is turned off in the Page MCP Bridge extension popup. Ask the user to enable it if needed.';
const SCREENSHOTS_OFF = 'Screenshots are turned off in the Page MCP Bridge extension popup. Ask the user to enable it if needed.';

const HANDLERS = {
  async list_tabs() {
    const focused = await focusedTab();
    const working = await getWorkingTab();
    const target = working ?? focused;
    const tabs = await chrome.tabs.query({});
    return {
      defaultTabId: target?.id ?? null,
      userTabId: focused?.id ?? null,
      ...(working && working.id !== focused?.id
        ? { note: `Tools without tabId target the working tab ${working.id} (in the background), not the tab the user is looking at (${focused?.id}).` }
        : {}),
      tabs: tabs.map((t) => ({
        tabId: t.id,
        windowId: t.windowId,
        active: t.active,
        isDefaultTarget: t.id === target?.id,
        isUserTab: t.id === focused?.id,
        title: t.title,
        url: t.url,
        status: t.status,
        inspectable: isInspectable(t.url),
      })),
    };
  },

  async get_page_info({ tabId }) {
    const tab = await resolveTab(tabId);
    const info = await runInPage(tab, page.pageInfo);
    return { tab: tabMeta(tab), ...info };
  },

  async get_dom({ tabId, selector, mode, maxDepth, maxChars }) {
    const tab = await resolveTab(tabId);
    const result = await runInPage(tab, page.getDom, [{ selector, mode, maxDepth, maxChars }]);
    return { tab: tabMeta(tab), ...result };
  },

  async query_selector({ tabId, selector, limit, styles }) {
    const tab = await resolveTab(tabId);
    const result = await runInPage(tab, page.querySelector, [{ selector, limit, styles }]);
    return { tab: tabMeta(tab), ...result };
  },

  async get_console_logs({ tabId, levels, search, limit, clear }) {
    const tab = await resolveTab(tabId);
    const note = await ensureCapture(tab);
    const result = await runInPage(tab, page.readConsole, [{ levels, search, limit, clear }]);
    return { tab: tabMeta(tab), ...(note ? { note } : {}), ...result };
  },

  async get_network_requests({ tabId, search, method, onlyFailed, includeResources, limit, clear }) {
    const tab = await resolveTab(tabId);
    const note = await ensureCapture(tab);
    const result = await runInPage(tab, page.readNetwork, [{ search, method, onlyFailed, includeResources, limit, clear }]);
    return { tab: tabMeta(tab), ...(note ? { note } : {}), ...result };
  },

  async get_network_request({ tabId, id }) {
    const tab = await resolveTab(tabId);
    const { revealSecrets } = await getSettings();
    const result = await runInPage(tab, page.readNetworkEntry, [{ id, revealSecrets }]);
    return { tab: tabMeta(tab), ...result };
  },

  async get_storage({ tabId, area, search, maxValueChars }) {
    await requireSetting('allowStorage', STORAGE_OFF);
    const tab = await resolveTab(tabId);
    const result = await runInPage(tab, page.readStorage, [{ area, search, maxValueChars }]);
    return { tab: tabMeta(tab), ...result };
  },

  async get_indexeddb({ tabId, database, store, limit, maxValueChars }) {
    await requireSetting('allowStorage', STORAGE_OFF);
    if (store && !database) throw new Error('Pass database together with store.');
    const tab = await resolveTab(tabId);
    const result = await runInPage(tab, page.readIndexedDb, [{ database, store, limit, maxValueChars }]);
    return { tab: tabMeta(tab), ...result };
  },

  async get_cookies({ tabId }) {
    const tab = await resolveTab(tabId);
    assertInspectable(tab);
    const { revealSecrets } = await getSettings();
    const cookies = await chrome.cookies.getAll({ url: tab.url });
    return {
      tab: tabMeta(tab),
      count: cookies.length,
      ...(revealSecrets ? {} : { values: 'hidden (the user can allow secrets in the extension popup)' }),
      cookies: cookies.map((c) => ({
        name: c.name,
        value: revealSecrets ? c.value : `[hidden, ${c.value.length} chars]`,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        expires: c.session ? 'session' : new Date(c.expirationDate * 1000).toISOString(),
        ...(c.partitionKey ? { partitioned: true } : {}),
      })),
    };
  },

  async take_screenshot({ tabId, format = 'jpeg', quality = 80 }) {
    await requireSetting('allowScreenshots', SCREENSHOTS_OFF);
    const tab = await resolveTab(tabId);
    if (!tab.active) {
      // Hidden tabs can only be captured through the debugger.
      const shot = await captureWithDebugger(tab, format, quality);
      return { ...shot, tab: tabMeta(tab) };
    }
    let dataUrl;
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, format === 'png' ? { format: 'png' } : { format: 'jpeg', quality });
    } catch (err) {
      throw new Error(`Screenshot failed: ${err.message}`);
    }
    const [header, data] = dataUrl.split(',');
    return { data, mimeType: header.slice(5, header.indexOf(';')), tab: tabMeta(tab) };
  },

  wait_for: waitFor,

  ...CONTROL_HANDLERS,
};

// ------------------------------------------------------------------- lifecycle

// The service worker sleeps when idle and setTimeout timers die with it. The
// alarm wakes it every 30s so it can find a server that started later.
chrome.alarms.get(RECONNECT_ALARM).then((alarm) => {
  if (!alarm) chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = { ...DEFAULT_SETTINGS, ...changes.settings.oldValue };
  const after = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
  if (before.enabled !== after.enabled || before.port !== after.port) {
    backoffMs = 1000;
    if (connecting) reconnectWhenDone = true; // the attempt in flight still uses the old settings
    disconnect('settings changed');
    connect();
  }
  const controlOff = (before.allowActions && !after.allowActions) || (before.allowScripts && !after.allowScripts && !after.allowActions);
  if (controlOff || (before.trustedInput && !after.trustedInput) || !after.enabled) detachAll();
  if (after.trustedInput && !before.trustedInput) resetDebuggerRefusal();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'reconnect') {
    backoffMs = 1000;
    disconnect('manual reconnect');
    connect().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

connect();
