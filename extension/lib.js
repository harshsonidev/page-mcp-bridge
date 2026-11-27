// Helpers shared by the service worker modules: settings, tab lookup, and
// running code inside a tab.

export const DEFAULT_SETTINGS = {
  enabled: true,
  port: 17333,
  allowStorage: true,
  allowScreenshots: true,
  revealSecrets: false,
  allowActions: false, // click, type, keys, scroll, drag, upload, navigate, tabs, dialogs
  allowScripts: false, // evaluate_js
  trustedInput: true, // dispatch real input through the Chrome debugger
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// JavaScript dialogs (alert/confirm/prompt/beforeunload) open on a tab, as
// reported by the debugger. While one is open the page is frozen, so scripts
// injected into it would hang.
export const openDialogs = new Map();

const PAGE_TIMEOUT_MS = 20_000;

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...settings };
}

export async function requireSetting(name, message) {
  const settings = await getSettings();
  if (!settings[name]) throw new Error(message);
  return settings;
}

export async function resolveTab(tabId) {
  if (tabId != null) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      throw new Error(`No tab with id ${tabId}. Call list_tabs to see open tabs.`);
    }
  }
  let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true });
  if (!tab) throw new Error('No active tab found. Is a Chrome window open?');
  return tab;
}

export function isInspectable(url = '') {
  return /^(https?|file):/i.test(url) && !/^https:\/\/chromewebstore\.google\.com/i.test(url);
}

export function assertInspectable(tab) {
  if (!isInspectable(tab.url)) {
    throw new Error(
      `Chrome does not let extensions read this page (${tab.url || 'unknown URL'}). ` +
        'Only http(s) pages can be inspected, plus file:// if "Allow access to file URLs" is on for the extension.',
    );
  }
}

export const tabMeta = (tab) => ({ tabId: tab.id, url: tab.url, title: tab.title });

export function dialogError(tabId) {
  const d = openDialogs.get(tabId);
  return new Error(
    `A JavaScript ${d.type} dialog is open on this tab ("${d.message}"), which pauses the page. ` +
      'Call handle_dialog to accept or dismiss it first.',
  );
}

// Runs a self-contained function in the tab's top frame. world is 'MAIN' (the
// page's JavaScript world) or 'ISOLATED' (the extension's private world).
export async function runInPage(tab, func, args = [], { world = 'MAIN', timeoutMs = PAGE_TIMEOUT_MS } = {}) {
  assertInspectable(tab);
  if (openDialogs.has(tab.id)) throw dialogError(tab.id);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(
        `The page did not respond within ${timeoutMs / 1000}s. It may be busy, or a JavaScript dialog ` +
          '(alert/confirm) may be open: ask the user, or turn on real input so dialogs can be detected.',
      )),
      timeoutMs,
    );
  });
  let results;
  try {
    results = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world, func, args }),
      timeout,
    ]);
  } catch (err) {
    if (err.message.startsWith('The page did not respond')) throw err;
    throw new Error(`Could not run in tab ${tab.id} (${tab.url}): ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  const first = results?.[0];
  if (!first) throw new Error('The page did not return a result.');
  if (first.error) throw new Error(String(first.error.message || first.error));
  if (first.result && typeof first.result === 'object' && '__error' in first.result) {
    throw new Error(first.result.__error);
  }
  return first.result;
}

// Runs a page action from page-actions.js (injected into the isolated world on demand).
export async function runAction(tab, name, args = {}, { timeoutMs } = {}) {
  assertInspectable(tab);
  if (openDialogs.has(tab.id)) throw dialogError(tab.id);
  await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['page-actions.js'] });
  return runInPage(
    tab,
    (actionName, actionArgs) => globalThis.__pageMcpActions.run(actionName, actionArgs),
    [name, args],
    { world: 'ISOLATED', timeoutMs },
  );
}
