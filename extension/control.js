// Page control: click, type, keys, hover, scroll, drag, file upload, dialogs,
// JavaScript, navigation and tabs.
//
// Two input engines:
//  - real:      trusted input through the Chrome debugger (chrome.debugger +
//               DevTools protocol). Behaves exactly like a user: CSS :hover,
//               native key defaults, user-gesture features, canvas apps.
//               Chrome shows a "started debugging this browser" bar meanwhile.
//  - synthetic: DOM events from page-actions.js. Used when real input is
//               turned off or the debugger cannot attach.
// Finding elements, scrolling them into view and checking they can be used
// is done by page-actions.js in both cases.

import * as page from './page-functions.js';
import {
  getSettings, requireSetting, resolveTab, assertInspectable, tabMeta, runInPage, runAction,
  openDialogs, dialogError, sleep, setWorkingTab, getWorkingTab, clearWorkingTab,
} from './lib.js';

const PROTOCOL_VERSION = '1.3';
const IDLE_DETACH_MS = 60_000;

const ACTIONS_OFF =
  'Page control is turned off. Ask the user to turn on "Let agents control pages" in the Page MCP Bridge extension popup.';
const SCRIPTS_OFF =
  'Running JavaScript is turned off. Ask the user to turn on "Let agents run JavaScript" in the Page MCP Bridge extension popup.';

export const CONTROL_TOOLS = new Set([
  'click', 'type_text', 'press_key', 'select_option', 'hover', 'scroll', 'drag', 'upload_file',
  'navigate', 'open_tab', 'close_tab', 'switch_tab', 'handle_dialog', 'evaluate_js',
]);

// ------------------------------------------------------------- debugger

const sessions = new Map(); // tabId -> { idleTimer, dragData }
let debuggerUnavailableReason = null;

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  clearTimeout(sessions.get(tabId)?.idleTimer);
  sessions.delete(tabId);
  openDialogs.delete(tabId);
  if (reason === 'canceled_by_user') {
    // The user clicked "Cancel" on Chrome's debugging bar: respect it until
    // the extension restarts or the setting is toggled.
    debuggerUnavailableReason = 'the user stopped the debugger from the browser bar';
  }
});

// Resolvers waiting for "a dialog opened on this tab" (see input()).
const dialogWaiters = new Map(); // tabId -> Set<() => void>

chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  if (method === 'Page.javascriptDialogOpening') {
    openDialogs.set(tabId, { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url });
    for (const wake of dialogWaiters.get(tabId) ?? []) wake();
  } else if (method === 'Page.javascriptDialogClosed') {
    openDialogs.delete(tabId);
  } else if (method === 'Input.dragIntercepted') {
    const session = sessions.get(tabId);
    if (session) session.dragData = params.data;
  }
});

function keepAlive(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => chrome.debugger.detach({ tabId }).catch(() => {}), IDLE_DETACH_MS);
}

export async function detachAll() {
  for (const tabId of [...sessions.keys()]) await chrome.debugger.detach({ tabId }).catch(() => {});
}

export function resetDebuggerRefusal() {
  debuggerUnavailableReason = null;
}

// Attaches the debugger to the tab if real input is on. Returns true when real input can be used.
async function useDebugger(tab) {
  const { trustedInput } = await getSettings();
  if (!trustedInput || debuggerUnavailableReason === 'the user stopped the debugger from the browser bar') return false;
  if (sessions.has(tab.id)) {
    keepAlive(tab.id);
    return true;
  }
  try {
    await chrome.debugger.attach({ tabId: tab.id }, PROTOCOL_VERSION);
  } catch (err) {
    debuggerUnavailableReason = err.message;
    return false;
  }
  sessions.set(tab.id, { idleTimer: null, dragData: null });
  debuggerUnavailableReason = null;
  await cdp(tab.id, 'Page.enable').catch(() => {}); // for dialog events
  keepAlive(tab.id);
  return true;
}

async function cdp(tabId, method, params = {}) {
  keepAlive(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

class DialogOpened extends Error {}

// Sends an input event. Input commands only return once the page has handled
// the event, and an alert/confirm opened by that handler pauses the page until
// it is answered, so the command would hang. Stop waiting when a dialog opens:
// the command completes by itself after handle_dialog.
async function input(tabId, method, params) {
  if (openDialogs.has(tabId)) throw new DialogOpened();
  let wake;
  const opened = new Promise((resolve) => (wake = resolve));
  if (!dialogWaiters.has(tabId)) dialogWaiters.set(tabId, new Set());
  dialogWaiters.get(tabId).add(wake);
  const command = cdp(tabId, method, params);
  command.catch(() => {});
  try {
    const winner = await Promise.race([command.then(() => 'done'), opened.then(() => 'dialog')]);
    if (winner === 'dialog') throw new DialogOpened();
  } finally {
    dialogWaiters.get(tabId)?.delete(wake);
  }
}

// Runs a sequence of real input events; a dialog opening ends it early, which is not an error.
async function inputSequence(tabId, run) {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof DialogOpened)) throw err;
  }
}

// ------------------------------------------------------------ real input

const BUTTON_MASK = { left: 1, right: 2, middle: 4 };
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const IS_MAC = /Mac/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? '');

const modifierMask = (mods = []) => mods.reduce((mask, m) => mask | (MODIFIER_BITS[m] ?? 0), 0);

async function realMove(tabId, x, y, buttons = 0, modifiers = 0) {
  await input(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons, modifiers, button: buttons ? 'left' : 'none' });
}

async function realClick(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0 }) {
  await realMove(tabId, x, y, 0, modifiers);
  for (let i = 1; i <= clickCount; i++) {
    await input(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: BUTTON_MASK[button], clickCount: i, modifiers });
    await input(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: i, modifiers });
  }
}

const KEY_ALIASES = {
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', win: 'Meta', alt: 'Alt',
  option: 'Alt', shift: 'Shift', esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', tab: 'Tab',
  space: ' ', spacebar: ' ', backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown',
};

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, Insert: { code: 'Insert', keyCode: 45 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 }, ' ': { code: 'Space', keyCode: 32, text: ' ' },
  Control: { code: 'ControlLeft', keyCode: 17 }, Shift: { code: 'ShiftLeft', keyCode: 16 },
  Alt: { code: 'AltLeft', keyCode: 18 }, Meta: { code: 'MetaLeft', keyCode: 91 },
};
const PUNCTUATION = {
  ';': ['Semicolon', 186], '=': ['Equal', 187], ',': ['Comma', 188], '-': ['Minus', 189], '.': ['Period', 190],
  '/': ['Slash', 191], '`': ['Backquote', 192], '[': ['BracketLeft', 219], '\\': ['Backslash', 220],
  ']': ['BracketRight', 221], "'": ['Quote', 222],
};
// macOS performs editing shortcuts through commands rather than key events.
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };

function parseCombo(combo) {
  const raw = String(combo);
  const parts = raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+');
  const modifiers = [];
  let key = null;
  parts.forEach((part, i) => {
    const name = KEY_ALIASES[part.toLowerCase()] ?? (/^f\d{1,2}$/i.test(part) ? part.toUpperCase() : part);
    if (MODIFIER_BITS[name] && i < parts.length - 1) modifiers.push(name);
    else key = name;
  });
  if (!key) throw new Error(`Could not read key "${combo}". Examples: "Enter", "Tab", "Escape", "ArrowDown", "Control+A", "a".`);
  return { key, modifiers };
}

function keyDef(key) {
  if (KEYS[key]) return KEYS[key];
  const fn = /^F(\d{1,2})$/.exec(key);
  if (fn) return { code: key, keyCode: 111 + Number(fn[1]) };
  if (key.length === 1) {
    if (/[a-z]/i.test(key)) return { code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key };
    if (/[0-9]/.test(key)) return { code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key };
    const [code, keyCode] = PUNCTUATION[key] ?? ['', 0];
    return { code, keyCode, text: key };
  }
  throw new Error(`Unknown key "${key}".`);
}

async function realKey(tabId, combo) {
  const { key, modifiers } = parseCombo(combo);
  const def = keyDef(key);
  let mask = 0;
  for (const m of modifiers) {
    mask |= MODIFIER_BITS[m];
    await input(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: m, code: KEYS[m].code, windowsVirtualKeyCode: KEYS[m].keyCode, modifiers: mask });
  }
  const shortcut = mask & (MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta);
  const text = shortcut ? undefined : def.text;
  const base = { key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers: mask };
  const down = { ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text, unmodifiedText: text } : {}) };
  if (IS_MAC && mask & MODIFIER_BITS.Meta && MAC_COMMANDS[key.toLowerCase()]) down.commands = [MAC_COMMANDS[key.toLowerCase()]];
  await input(tabId, 'Input.dispatchKeyEvent', down);
  await input(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  for (const m of [...modifiers].reverse()) {
    mask &= ~MODIFIER_BITS[m];
    await input(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: m, code: KEYS[m].code, windowsVirtualKeyCode: KEYS[m].keyCode, modifiers: mask });
  }
  return [...modifiers, key === ' ' ? 'Space' : key].join('+');
}

async function realTypeSlowly(tabId, text, delayMs) {
  for (const ch of text) {
    if (ch === '\n') await realKey(tabId, 'Enter');
    else {
      const def = /^[\x20-\x7e]$/.test(ch) ? keyDef(ch) : { code: '', keyCode: 0 };
      const base = { key: ch, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
      await input(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: ch, unmodifiedText: ch });
      await input(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    }
    if (delayMs) await sleep(delayMs);
  }
}

// Screenshot of a tab that is not shown in its window (captureVisibleTab only
// sees visible tabs). The debugger can render a hidden tab.
export async function captureWithDebugger(tab, format = 'jpeg', quality = 80) {
  assertInspectable(tab);
  if (!(await useDebugger(tab))) {
    throw new Error(
      `Tab ${tab.id} is in the background, and capturing a background tab needs real input (the Chrome debugger)` +
        (debuggerUnavailableReason ? `, which is unavailable: ${debuggerUnavailableReason}.` : '. Turn on "Use real input" in the extension popup.') +
        ' Otherwise use get_dom to read it, or ask the user to bring it to the front.',
    );
  }
  let timer;
  try {
    const shot = await Promise.race([
      cdp(tab.id, 'Page.captureScreenshot', format === 'png' ? { format: 'png' } : { format: 'jpeg', quality }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Chrome did not render the background tab in time.')), 10_000);
      }),
    ]);
    return { data: shot.data, mimeType: format === 'png' ? 'image/png' : 'image/jpeg' };
  } catch (err) {
    throw new Error(`Screenshot of background tab ${tab.id} failed: ${err.message} Use get_dom instead, or ask the user to bring it to the front.`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------- action frame

async function waitWhileLoading(tabId, maxMs = 15_000) {
  const deadline = Date.now() + maxMs;
  let tab = await chrome.tabs.get(tabId);
  while (tab.status === 'loading' && Date.now() < deadline && !openDialogs.has(tabId)) {
    await sleep(150);
    tab = await chrome.tabs.get(tabId);
  }
  return tab;
}

// Common start of every page action: permission, tab, a console marker, input engine.
async function begin(tabId, { needsPage = true } = {}) {
  await requireSetting('allowActions', ACTIONS_OFF);
  const tab = await resolveTab(tabId);
  if (needsPage) {
    assertInspectable(tab);
    if (openDialogs.has(tab.id)) throw dialogError(tab.id);
  }
  const marker = needsPage ? await runInPage(tab, page.consoleMarker).catch(() => null) : null;
  const real = needsPage ? await useDebugger(tab) : false;
  return { tab, marker, real };
}

// Common end: let the page react, then report navigation, dialogs and new errors.
async function finish(ctx, result, { waitMs = 400 } = {}) {
  if (waitMs) await sleep(waitMs);
  const tab = await waitWhileLoading(ctx.tab.id).catch(() => ctx.tab);
  const out = { ...result };
  if (typeof ctx.real === 'boolean' && ctx.tab.url && !('did' in result)) out.input = ctx.real ? 'real' : 'synthetic';
  if (ctx.real === false && ctx.usedFallback && debuggerUnavailableReason) out.inputNote = `Real input unavailable (${debuggerUnavailableReason}); used synthetic events.`;
  out.tab = tabMeta(tab);
  if (tab.url !== ctx.tab.url) out.navigated = { from: ctx.tab.url, to: tab.url };
  const dialog = openDialogs.get(tab.id);
  if (dialog) {
    out.dialog = dialog;
    out.next = 'A JavaScript dialog is open and the page is paused until it is answered. Call handle_dialog.';
    return out;
  }
  try {
    const errors = await runInPage(tab, page.consoleSince, [ctx.marker], { timeoutMs: 5000 });
    if (errors?.length) out.newConsoleErrors = errors;
  } catch {}
  return out;
}

// Moves the real mouse onto the element, then re-measures it: moving the mouse
// can itself shift the layout (a hover menu closing, a tooltip opening, an
// animation). Repeats until the element stays put, so the press lands on it.
async function settlePointer(tab, token, x, y, force) {
  for (let i = 0; i < 4; i++) {
    try {
      await input(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    } catch (err) {
      if (err instanceof DialogOpened) return { x, y }; // the click below stops at once and finish() reports the dialog
      throw err;
    }
    await sleep(i ? 120 : 60);
    const next = await runAction(tab, 'relocate', { token, force });
    if (Math.abs(next.x - x) < 1 && Math.abs(next.y - y) < 1) return next;
    ({ x, y } = next);
  }
  throw new Error('The element keeps moving (an animation or layout shift?), so it could not be clicked reliably. Try again, or wait_for it first.');
}

// Synthetic actions can be cut short when they navigate the page. That is success.
async function runActionAllowingNavigation(tab, name, args) {
  try {
    return await runAction(tab, name, args);
  } catch (err) {
    if (/frame.*(removed|detached)|navigat|context invalidated|No frame with id|page has been closed/i.test(err.message)) {
      return { note: 'The page navigated during the action.' };
    }
    throw err;
  }
}

// The MCP tools call the visible-text field `target` (type_text uses `text` for what to type).
const targetSpec = ({ target, text, selector, exact, index, x, y }) => ({ selector, text: target ?? text, exact, index, x, y });
const multiMatchNote = (loc, spec) =>
  loc.matches > 1 ? { note: `${loc.matches} elements matched; used index ${spec.index ?? 0}. Pass index to pick another.` } : {};

function checkUrl(url, base) {
  let parsed;
  try {
    parsed = new URL(url, base);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (!/^(https?|file):$/.test(parsed.protocol)) throw new Error(`Only http, https and file URLs can be opened (got ${parsed.protocol}).`);
  return parsed.href;
}

// Resolves when the tab finishes loading after a navigation was started.
function waitForLoad(tabId, start, maxMs = 20_000) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    const finishWith = async () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(noLoadTimer);
      clearTimeout(maxTimer);
      resolve(await chrome.tabs.get(tabId).catch(() => null));
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finishWith();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    // Same-document navigations (SPA history) never report "loading".
    const noLoadTimer = setTimeout(() => !sawLoading && finishWith(), 2000);
    const maxTimer = setTimeout(finishWith, maxMs);
    Promise.resolve()
      .then(start)
      .catch((err) => {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(noLoadTimer);
        clearTimeout(maxTimer);
        reject(err);
      });
  });
}

// --------------------------------------------------------------- handlers

export const CONTROL_HANDLERS = {
  async click({ tabId, button = 'left', clickCount = 1, modifiers = [], force = false, waitMs, ...rest }) {
    const spec = targetSpec(rest);
    const ctx = await begin(tabId);
    let result;
    if (ctx.real) {
      const usePoint = spec.x != null && spec.y != null;
      const loc = await runAction(ctx.tab, 'locate', { ...spec, kind: 'click', force, mark: !usePoint });
      let { x, y } = loc;
      try {
        if (!usePoint) ({ x, y } = await settlePointer(ctx.tab, loc.token, x, y, force));
      } finally {
        if (loc.token) await runAction(ctx.tab, 'unmark', { token: loc.token }).catch(() => {});
      }
      await inputSequence(ctx.tab.id, () => realClick(ctx.tab.id, x, y, { button, clickCount, modifiers: modifierMask(modifiers) }));
      result = { clicked: loc.element, at: { x, y }, ...multiMatchNote(loc, spec) };
    } else {
      ctx.usedFallback = true;
      result = await runActionAllowingNavigation(ctx.tab, 'click', { ...spec, button, clickCount, modifiers, force });
    }
    return finish(ctx, result, { waitMs });
  },

  async type_text({ tabId, text, mode = 'replace', submit = false, slowly = false, delayMs = 30, force = false, waitMs, ...rest }) {
    const spec = targetSpec(rest);
    const ctx = await begin(tabId);
    let result;
    if (ctx.real) {
      const field = await runAction(ctx.tab, 'prepareField', { ...spec, mode, force });
      await inputSequence(ctx.tab.id, async () => {
        if (text === '' && mode === 'replace') await realKey(ctx.tab.id, 'Backspace');
        else if (slowly) await realTypeSlowly(ctx.tab.id, text, delayMs);
        else await input(ctx.tab.id, 'Input.insertText', { text });
      });
      const after = await runAction(ctx.tab, 'readField', { token: field.token }).catch(() => null);
      result = { typedInto: field.element, ...(after ? { value: after.value } : {}), ...multiMatchNote(field, spec) };
      if (submit) {
        await inputSequence(ctx.tab.id, () => realKey(ctx.tab.id, 'Enter'));
        result.submitted = 'pressed Enter';
      }
    } else {
      ctx.usedFallback = true;
      result = await runActionAllowingNavigation(ctx.tab, 'typeText', { ...spec, value: text, mode, submit, force });
    }
    return finish(ctx, result, { waitMs });
  },

  async press_key({ tabId, key, waitMs, ...rest }) {
    const spec = targetSpec(rest);
    const hasTarget = spec.selector || spec.text || (spec.x != null && spec.y != null);
    const ctx = await begin(tabId);
    let result;
    if (ctx.real) {
      const focused = hasTarget ? await runAction(ctx.tab, 'focusTarget', spec) : null;
      let pressed = key;
      await inputSequence(ctx.tab.id, async () => {
        pressed = await realKey(ctx.tab.id, key);
      });
      result = { pressed, ...(focused ? { target: focused.focused } : { target: 'the focused element' }) };
    } else {
      ctx.usedFallback = true;
      result = await runActionAllowingNavigation(ctx.tab, 'pressKey', { ...spec, key });
    }
    return finish(ctx, result, { waitMs });
  },

  async hover({ tabId, waitMs, ...rest }) {
    const spec = targetSpec(rest);
    const ctx = await begin(tabId);
    let result;
    if (ctx.real) {
      const loc = await runAction(ctx.tab, 'locate', { ...spec, kind: 'point', color: '#0ea5e9' });
      await inputSequence(ctx.tab.id, () => realMove(ctx.tab.id, loc.x, loc.y));
      result = { hovered: loc.element, at: { x: loc.x, y: loc.y } };
    } else {
      ctx.usedFallback = true;
      result = await runAction(ctx.tab, 'hover', spec);
    }
    return finish(ctx, result, { waitMs: waitMs ?? 300 });
  },

  async select_option({ tabId, values, force = false, waitMs, ...rest }) {
    const ctx = await begin(tabId);
    const result = await runAction(ctx.tab, 'selectOption', { ...targetSpec(rest), values, force });
    return finish(ctx, result, { waitMs });
  },

  async scroll({ tabId, direction, amount, to, waitMs, ...rest }) {
    const ctx = await begin(tabId);
    const result = await runAction(ctx.tab, 'scroll', { ...targetSpec(rest), direction, amount, to });
    return finish(ctx, result, { waitMs: waitMs ?? 250 });
  },

  async drag({ tabId, from, to, force = false, waitMs }) {
    if (!from || !to) throw new Error('Pass from and to, each with target, selector, or x and y.');
    const ctx = await begin(tabId);
    let result;
    if (ctx.real) {
      const a = await runAction(ctx.tab, 'locate', { ...targetSpec(from), kind: 'click', force });
      const b = await runAction(ctx.tab, 'locate', { ...targetSpec(to), kind: 'point', noScroll: true, color: '#0ea5e9' });
      if (!b.inViewport) throw new Error(`The drop target ${b.element} is outside the viewport. Scroll so both are visible, or use coordinates.`);
      const session = sessions.get(ctx.tab.id);
      session.dragData = null;
      await cdp(ctx.tab.id, 'Input.setInterceptDrags', { enabled: true });
      let html5 = false;
      try {
        await inputSequence(ctx.tab.id, async () => {
        await realMove(ctx.tab.id, a.x, a.y);
        await input(ctx.tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 });
        const steps = 12;
        for (let i = 1; i <= steps; i++) {
          await realMove(ctx.tab.id, a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps, 1);
          await sleep(16);
          if (session.dragData) break;
        }
        if (session.dragData) {
          // HTML5 drag and drop: Chrome hands us the drag data to deliver at the target.
          html5 = true;
          const data = session.dragData;
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await input(ctx.tab.id, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data });
          }
        }
        await input(ctx.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
        });
      } finally {
        session.dragData = null;
        await cdp(ctx.tab.id, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
      }
      result = { dragged: a.element, onto: b.element, html5 };
    } else {
      ctx.usedFallback = true;
      result = await runAction(ctx.tab, 'dragSynthetic', { from: targetSpec(from), to: targetSpec(to), force });
    }
    return finish(ctx, result, { waitMs });
  },

  async upload_file({ tabId, files, waitMs, ...rest }) {
    if (!files?.length) throw new Error('files is required: absolute paths of local files.');
    const ctx = await begin(tabId);
    if (!ctx.real) {
      throw new Error(
        'File upload needs real input (the Chrome debugger)' +
          (debuggerUnavailableReason ? `, which is unavailable: ${debuggerUnavailableReason}.` : '. Turn on "Use real input" in the extension popup.'),
      );
    }
    const loc = await runAction(ctx.tab, 'locate', { ...targetSpec(rest), kind: 'file', mark: true });
    try {
      const { result: handle } = await cdp(ctx.tab.id, 'Runtime.evaluate', {
        expression: `document.querySelector('[data-page-mcp-target="${loc.token}"]')`,
      });
      if (!handle?.objectId) throw new Error('Could not get a handle to the file input.');
      await cdp(ctx.tab.id, 'DOM.setFileInputFiles', { files, objectId: handle.objectId });
      await cdp(ctx.tab.id, 'Runtime.releaseObject', { objectId: handle.objectId }).catch(() => {});
    } finally {
      await runAction(ctx.tab, 'unmark', { token: loc.token }).catch(() => {});
    }
    return finish(ctx, { uploadedTo: loc.element, files: files.map((f) => f.split(/[\\/]/).pop()) }, { waitMs });
  },

  async handle_dialog({ tabId, accept = true, promptText }) {
    await requireSetting('allowActions', ACTIONS_OFF);
    const tab = await resolveTab(tabId);
    const dialog = openDialogs.get(tab.id);
    if (!dialog) {
      throw new Error('No JavaScript dialog is open on this tab. (Dialogs are detected while the agent controls the tab with real input.)');
    }
    await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept, ...(promptText != null ? { promptText } : {}) });
    openDialogs.delete(tab.id);
    const ctx = { tab, marker: null };
    return finish(ctx, { dialog, answered: accept ? 'accepted' : 'dismissed', ...(promptText != null ? { promptText } : {}) });
  },

  // The Chrome Web Store build leaves evaluate_js out (see store/build.mjs):
  // store policy does not allow running code that isn't in the package.
  // @store-strip-start
  async evaluate_js({ tabId, code, timeoutMs = 15_000 }) {
    await requireSetting('allowScripts', SCRIPTS_OFF);
    if (!code) throw new Error('code is required.');
    const tab = await resolveTab(tabId);
    assertInspectable(tab);
    if (openDialogs.has(tab.id)) throw dialogError(tab.id);
    const real = await useDebugger(tab);
    if (!real) {
      const out = await runInPage(tab, page.evalInPage, [code], { timeoutMs: timeoutMs + 2000 });
      return { tab: tabMeta(tab), input: 'synthetic', ...out };
    }
    // replMode: top-level await, let/const, and the value of the last statement.
    const evaluation = await cdp(tab.id, 'Runtime.evaluate', {
      expression: code, replMode: true, awaitPromise: true, userGesture: true, returnByValue: false, timeout: timeoutMs,
    });
    if (evaluation.exceptionDetails) {
      const d = evaluation.exceptionDetails;
      throw new Error(d.exception?.description || d.exception?.value || d.text || 'The code threw an exception.');
    }
    const remote = evaluation.result;
    let value;
    if (remote.objectId) {
      const serialized = await cdp(tab.id, 'Runtime.callFunctionOn', {
        objectId: remote.objectId, functionDeclaration: page.serializeThis.toString(), returnByValue: true,
      });
      value = serialized.result?.value;
      await cdp(tab.id, 'Runtime.releaseObject', { objectId: remote.objectId }).catch(() => {});
    } else {
      value = 'value' in remote ? remote.value : remote.unserializableValue ?? (remote.type === 'undefined' ? null : remote.description);
    }
    return { tab: tabMeta(tab), input: 'real', type: remote.subtype ?? remote.type, result: value };
  },
  // @store-strip-end

  async navigate({ tabId, url, action, bypassCache = false }) {
    if (!url && !action) throw new Error('Pass url, or action "back", "forward" or "reload".');
    const ctx = await begin(tabId, { needsPage: false });
    const { tab } = ctx;
    let start;
    if (url) {
      const href = checkUrl(url, tab.url);
      start = () => chrome.tabs.update(tab.id, { url: href });
    } else if (action === 'back') start = () => chrome.tabs.goBack(tab.id);
    else if (action === 'forward') start = () => chrome.tabs.goForward(tab.id);
    else if (action === 'reload') start = () => chrome.tabs.reload(tab.id, { bypassCache });
    else throw new Error(`Unknown action "${action}".`);
    const after = await waitForLoad(tab.id, start);
    const result = { did: url ? `opened ${url}` : action, status: after?.status };
    if (openDialogs.has(tab.id)) return finish(ctx, result, { waitMs: 0 });
    return { ...result, tab: after ? tabMeta(after) : null, note: 'Console and network capture restarted with the new page.' };
  },

  async open_tab({ url, active = true }) {
    await requireSetting('allowActions', ACTIONS_OFF);
    const href = checkUrl(url);
    const created = await chrome.tabs.create({ url: href, active });
    const deadline = Date.now() + 20_000;
    let tab = created;
    while (tab.status !== 'complete' && Date.now() < deadline) {
      await sleep(200);
      tab = await chrome.tabs.get(created.id);
    }
    await setWorkingTab(tab.id);
    return {
      opened: tabMeta(tab),
      status: tab.status,
      active,
      note: 'Tools without tabId now target this tab, even if the user switches away from it.',
    };
  },

  async close_tab({ tabId }) {
    await requireSetting('allowActions', ACTIONS_OFF);
    if (tabId == null) throw new Error('Pass the tabId to close (from list_tabs).');
    const working = await getWorkingTab();
    const tab = await resolveTab(tabId);
    await chrome.tabs.remove(tab.id);
    // Closing the working tab hands the default back to the tab the user is looking at.
    if (!working || working.id === tab.id) await clearWorkingTab();
    else await setWorkingTab(working.id);
    return { closed: tabMeta(tab) };
  },

  async switch_tab({ tabId, focusWindow = false }) {
    await requireSetting('allowActions', ACTIONS_OFF);
    if (tabId == null) throw new Error('Pass the tabId to switch to (from list_tabs).');
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (focusWindow) await chrome.windows.update(tab.windowId, { focused: true });
    await setWorkingTab(tab.id);
    return { active: tabMeta(tab), note: 'Tools without tabId now target this tab, even if the user switches away from it.' };
  },
};

// wait_for only observes the page, so it does not need the control permission.
export async function waitFor({ tabId, selector, text, state = 'visible', urlIncludes, timeoutMs = 5000 }) {
  const tab = await resolveTab(tabId);
  const started = Date.now();
  if (urlIncludes) {
    let current = tab;
    while (!current.url?.includes(urlIncludes)) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for the URL to contain "${urlIncludes}" (now ${current.url}).`);
      await sleep(200);
      current = await chrome.tabs.get(tab.id);
    }
    current = await waitWhileLoading(tab.id);
    if (!selector && !text) return { tab: tabMeta(current), condition: `URL contains "${urlIncludes}"`, met: true, waitedMs: Date.now() - started };
  }
  const remaining = Math.max(500, timeoutMs - (Date.now() - started));
  const result = await runAction(tab, 'waitFor', { selector, text, state, timeoutMs: remaining }, { timeoutMs: remaining + 3000 });
  return { tab: tabMeta(await chrome.tabs.get(tab.id)), ...result };
}
