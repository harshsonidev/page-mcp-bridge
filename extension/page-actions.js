// Page actions (click, type, keys, select, hover, scroll, wait) for agents.
//
// Injected on demand into the extension's ISOLATED world (not the page's), so
// the page can neither call nor tamper with it. The DOM is shared, so events
// dispatched here reach the page's listeners as usual. The service worker calls
// globalThis.__pageMcpActions.run(name, args).
//
// Events are synthetic (isTrusted is false). That covers what most apps need,
// but browser features that demand a real user gesture (file pickers, opening
// popups, clipboard, fullscreen) will not trigger.

(() => {
  if (globalThis.__pageMcpActions) return;

  // ------------------------------------------------------------- utilities

  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const lower = (s) => norm(s).toLowerCase();
  const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

  const CLICKABLE = [
    'a[href]', 'button', 'input[type=button]', 'input[type=submit]', 'input[type=reset]', 'input[type=checkbox]',
    'input[type=radio]', 'input[type=image]', 'summary', 'select', 'label', '[role=button]', '[role=link]',
    '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]', '[role=tab]', '[role=option]',
    '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=treeitem]', '[onclick]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const EDITABLE = [
    'input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio])' +
      ':not([type=hidden]):not([type=image]):not([type=file]):not([type=range]):not([type=color])',
    'textarea', 'select', '[contenteditable=""]', '[contenteditable=true]', '[contenteditable=plaintext-only]',
    '[role=textbox]', '[role=searchbox]', '[role=combobox]',
  ].join(',');

  const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable=true]';

  function visible(el) {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }
    return Boolean(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  const isDisabled = (el) => el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';

  function describe(el) {
    if (!el || el.nodeType !== 1) return String(el);
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean) : [];
    if (cls.length) s += `.${cls.slice(0, 3).join('.')}`;
    if (el.type && el.tagName === 'INPUT') s += `[type=${el.type}]`;
    const name = truncate(accessibleName(el), 60);
    return name ? `${s} "${name}"` : s;
  }

  function textOfIds(ids) {
    return ids
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
  }

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) return norm(textOfIds(labelledBy));
    if (el.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(el.type)) return norm(el.value);
    if (el.tagName === 'INPUT' && el.type === 'image') return norm(el.alt);
    const text = norm(el.innerText ?? el.textContent);
    if (text) return text;
    const img = el.querySelector?.('img[alt]');
    if (img) return norm(img.alt);
    return norm(el.getAttribute('title') || '');
  }

  // Names an input field can be found by: its labels, placeholder, aria-label, name, id.
  function fieldNames(el) {
    const names = [];
    if (el.labels) for (const label of el.labels) names.push(label.innerText ?? label.textContent);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) names.push(textOfIds(labelledBy));
    names.push(el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('name'));
    if (el.id) names.push(el.id);
    return names.filter(Boolean).map(lower);
  }

  function findByText(text, kind, exact) {
    const q = lower(text);
    const pool = [...document.querySelectorAll(kind === 'editable' ? EDITABLE : CLICKABLE)];
    const namesOf = kind === 'editable' ? fieldNames : (el) => [lower(accessibleName(el))];

    const whole = pool.filter((el) => namesOf(el).some((n) => n === q));
    if (whole.length) return whole;
    if (!exact) {
      const partial = pool.filter((el) => namesOf(el).some((n) => n.includes(q)));
      if (partial.length) return partial;
    }
    if (kind === 'editable') return [];

    // Last resort for clicks and hovers on elements without a role (e.g. a
    // <div> with a click handler): elements whose own text matches...
    const own = [];
    const texts = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE') continue;
      const t = lower(node.textContent);
      if ((exact ? t === q : t.includes(q)) && !own.includes(parent)) own.push(parent);
      if (own.length >= 50) break;
    }
    if (own.length || exact) return own;

    // ...or, for text split across elements, the innermost elements containing it.
    const out = [];
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el; el = walker.nextNode()) {
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
      if (!lower(el.textContent).includes(q)) continue;
      if ([...el.children].some((c) => lower(c.textContent).includes(q))) continue;
      out.push(el);
      if (out.length >= 50) break;
    }
    return out;
  }

  // Resolves a target spec { selector | text | x+y, exact, index } to one element.
  function resolve(spec, kind, { allowFocused = false } = {}) {
    if (spec.x != null && spec.y != null) {
      const el = document.elementFromPoint(spec.x, spec.y);
      if (!el) throw new Error(`Nothing at viewport point (${spec.x}, ${spec.y}). Coordinates are CSS pixels; divide screenshot pixels by devicePixelRatio.`);
      return { el, matches: 1 };
    }
    let candidates;
    if (spec.selector) {
      try {
        candidates = [...document.querySelectorAll(spec.selector)];
      } catch {
        throw new Error(`Invalid CSS selector: ${spec.selector}`);
      }
      if (!candidates.length) throw new Error(`No element matches selector: ${spec.selector}`);
    } else if (spec.text != null && spec.text !== '') {
      candidates = findByText(spec.text, kind, spec.exact);
      if (!candidates.length) {
        const what = kind === 'editable' ? 'input field labelled' : 'element with text';
        throw new Error(`No ${what} "${spec.text}". Use get_dom to see the page, or pass a CSS selector.`);
      }
    } else if (allowFocused) {
      const active = deepActiveElement();
      if (active && active !== document.body && active !== document.documentElement) return { el: active, matches: 1, focused: true };
      throw new Error('No element is focused. Pass selector or text to choose one.');
    } else {
      throw new Error('Choose the element with selector, text, or x and y.');
    }

    const shown = candidates.filter(visible);
    const list = shown.length ? shown : candidates;
    const index = spec.index ?? 0;
    if (index >= list.length) throw new Error(`index ${index} is out of range: ${list.length} element(s) matched.`);
    return { el: list[index], matches: list.length };
  }

  // For key presses: text may name a field ("Search") or a button.
  function resolveAny(spec) {
    if (spec.selector || spec.x != null) return resolve(spec, 'click');
    try {
      return resolve(spec, 'editable');
    } catch {
      return resolve(spec, 'click');
    }
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function highlight(el, color = '#4f46e5') {
    try {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const box = document.createElement('div');
      box.setAttribute('data-page-mcp-bridge', 'highlight');
      Object.assign(box.style, {
        position: 'fixed', left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`,
        height: `${r.height + 6}px`, border: `2px solid ${color}`, borderRadius: '4px',
        boxShadow: '0 0 0 4px rgba(79, 70, 229, 0.25)', pointerEvents: 'none', zIndex: '2147483647',
        transition: 'opacity 0.3s', boxSizing: 'border-box', margin: '0', padding: '0',
      });
      (document.body || document.documentElement).appendChild(box);
      setTimeout(() => (box.style.opacity = '0'), 450);
      setTimeout(() => box.remove(), 800);
    } catch {}
  }

  function scrollIntoView(el) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }

  // Throws unless a real user could click the element at (x, y).
  function assertActionable(el, x, y, verb) {
    const r = el.getBoundingClientRect();
    if (!visible(el) || r.width === 0 || r.height === 0) {
      throw new Error(
        `${describe(el)} is not visible, so a user could not ${verb} it. If it is a styled checkbox or radio, ` +
          'target its label instead. Pass force: true to do it anyway.',
      );
    }
    if (isDisabled(el)) throw new Error(`${describe(el)} is disabled. Pass force: true to do it anyway.`);
    const root = el.getRootNode();
    const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
    if (!hit || hit === el || el.contains(hit)) return;
    if (hit.tagName === 'LABEL' && hit.control === el) return;
    throw new Error(
      `${describe(el)} is covered by ${describe(hit)} at that point (a modal, overlay or sticky header?). ` +
        'Close the overlay first, or pass force: true to do it anyway.',
    );
  }

  // ----------------------------------------------------------- mouse events

  const MODIFIER_FLAGS = { Alt: 'altKey', Control: 'ctrlKey', Meta: 'metaKey', Shift: 'shiftKey' };

  function mouseInit(x, y, extra, modifiers = []) {
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + window.screenX, screenY: y + window.screenY,
      ...extra,
    };
    for (const m of modifiers) if (MODIFIER_FLAGS[m]) init[MODIFIER_FLAGS[m]] = true;
    return init;
  }

  function pointer(el, type, init) {
    return el.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...init }));
  }

  function hoverEvents(el, x, y, modifiers) {
    const init = mouseInit(x, y, { button: 0, buttons: 0 }, modifiers);
    pointer(el, 'pointerover', init);
    pointer(el, 'pointerenter', { ...init, bubbles: false, cancelable: false });
    el.dispatchEvent(new MouseEvent('mouseover', init));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false, cancelable: false }));
    pointer(el, 'pointermove', init);
    el.dispatchEvent(new MouseEvent('mousemove', init));
  }

  function focusFromClick(el) {
    const focusable = el.closest(FOCUSABLE);
    if (focusable && !isDisabled(focusable)) focusable.focus({ preventScroll: true });
    else if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  }

  // --------------------------------------------------------------- actions

  function click({ button = 'left', clickCount = 1, modifiers = [], force = false, ...spec }) {
    const { el, matches } = resolve(spec, 'click');
    const usePoint = spec.x != null && spec.y != null;
    if (!usePoint) scrollIntoView(el);
    const r = el.getBoundingClientRect();
    const x = usePoint ? spec.x : r.left + r.width / 2;
    const y = usePoint ? spec.y : r.top + r.height / 2;
    if (!force && !usePoint) assertActionable(el, x, y, 'click');
    highlight(el);

    const btn = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const buttons = btn === 2 ? 2 : btn === 1 ? 4 : 1;
    hoverEvents(el, x, y, modifiers);

    for (let i = 1; i <= clickCount; i++) {
      const down = mouseInit(x, y, { button: btn, buttons, detail: i }, modifiers);
      const up = mouseInit(x, y, { button: btn, buttons: 0, detail: i }, modifiers);
      pointer(el, 'pointerdown', down);
      const mousedownOk = el.dispatchEvent(new MouseEvent('mousedown', down));
      if (i === 1 && mousedownOk) focusFromClick(el);
      pointer(el, 'pointerup', up);
      el.dispatchEvent(new MouseEvent('mouseup', up));
      if (btn === 0) el.dispatchEvent(new MouseEvent('click', up)); // runs default actions: links, checkboxes, submit
      else if (btn === 1) el.dispatchEvent(new MouseEvent('auxclick', up));
    }
    if (btn === 0 && clickCount === 2) el.dispatchEvent(new MouseEvent('dblclick', mouseInit(x, y, { button: 0, detail: 2 }, modifiers)));
    if (btn === 2) el.dispatchEvent(new MouseEvent('contextmenu', mouseInit(x, y, { button: 2, buttons: 0 }, modifiers)));

    const result = { clicked: describe(el) };
    if (el.type === 'checkbox' || el.type === 'radio') result.checked = el.checked;
    if (matches > 1) result.note = `${matches} elements matched; used index ${spec.index ?? 0}. Pass index to pick another.`;
    return result;
  }

  function hover({ ...spec }) {
    const { el } = resolve(spec, 'click');
    const usePoint = spec.x != null && spec.y != null;
    if (!usePoint) scrollIntoView(el);
    const r = el.getBoundingClientRect();
    const x = usePoint ? spec.x : r.left + r.width / 2;
    const y = usePoint ? spec.y : r.top + r.height / 2;
    highlight(el, '#0ea5e9');
    hoverEvents(el, x, y, []);
    return {
      hovered: describe(el),
      note: 'Fires mouseover/mouseenter/mousemove for JavaScript hover handlers. CSS :hover styles are not applied by synthetic events.',
    };
  }

  function editableTarget(el) {
    if (el.matches(EDITABLE) || el.isContentEditable) {
      // Rich editors often put contenteditable on a child of the matched wrapper.
      return el;
    }
    if (el.tagName === 'LABEL' && el.control) return el.control;
    const inner = el.querySelector(EDITABLE);
    if (inner) return inner;
    throw new Error(`${describe(el)} is not a text field. Target an <input>, <textarea> or contenteditable element.`);
  }

  const isTextControl = (el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';

  function readValue(el) {
    if (isTextControl(el)) return el.value;
    return el.innerText ?? el.textContent ?? '';
  }

  function selectContents(el) {
    if (isTextControl(el)) {
      el.select();
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function caretToEnd(el) {
    if (isTextControl(el)) {
      try {
        el.setSelectionRange(el.value.length, el.value.length);
      } catch {} // email/number inputs have no selection API; the caret is already at the end after focus
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Sets an input's value through the native setter, which also works with
  // React's value tracking, then announces it with an input event.
  function setNativeValue(el, value, data) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data }));
  }

  function insertText(el, text) {
    // execCommand fires real beforeinput/input events and keeps undo history,
    // which React, Vue and rich-text editors all understand.
    if (text === '') return document.execCommand('delete');
    return document.execCommand('insertText', false, text);
  }

  // `value` is what to type; spec.text (if any) names the target field.
  async function typeText({ value: text, mode = 'replace', submit = false, force = false, ...spec }) {
    if (typeof text !== 'string') throw new Error('text is required.');
    const found = resolve(spec, 'editable', { allowFocused: true });
    const el = editableTarget(found.el);
    if (el.tagName === 'SELECT') throw new Error(`${describe(el)} is a dropdown. Use select_option instead.`);
    if (!force && (isDisabled(el) || el.readOnly)) throw new Error(`${describe(el)} is ${el.readOnly ? 'read-only' : 'disabled'}.`);
    scrollIntoView(el);
    if (!force && !visible(el)) throw new Error(`${describe(el)} is not visible. Pass force: true to type anyway.`);
    highlight(el);

    el.focus({ preventScroll: true });
    const before = readValue(el);
    if (mode === 'replace') selectContents(el);
    else caretToEnd(el);
    insertText(el, text);

    if (isTextControl(el)) {
      const expected = mode === 'replace' ? text : before + text;
      // Some input types (number, date, email in some states) ignore execCommand.
      if (el.value !== expected) setNativeValue(el, expected, text);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const result = { typedInto: describe(el) };
    const value = readValue(el);
    result.value = el.type === 'password' ? `[${value.length} chars hidden]` : truncate(value, 300);
    if (found.matches > 1) result.note = `${found.matches} fields matched; used index ${spec.index ?? 0}.`;
    if (submit) result.submit = pressKey({ key: 'Enter', _target: el });
    return result;
  }

  // ------------------------------------------------------------------ keys

  const KEY_ALIASES = {
    ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', win: 'Meta', alt: 'Alt',
    option: 'Alt', shift: 'Shift', esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', tab: 'Tab',
    space: ' ', spacebar: ' ', backspace: 'Backspace', delete: 'Delete', del: 'Delete', up: 'ArrowUp',
    down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  };
  const KEY_CODES = {
    Enter: ['Enter', 13], Tab: ['Tab', 9], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
    ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
    Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], ' ': ['Space', 32],
    Control: ['ControlLeft', 17], Shift: ['ShiftLeft', 16], Alt: ['AltLeft', 18], Meta: ['MetaLeft', 91],
  };

  function parseCombo(combo) {
    const parts = String(combo).split('+');
    // "Control++" means Control and the "+" key
    if (combo.endsWith('++')) parts.splice(-2, 2, '+');
    const modifiers = [];
    let key = null;
    for (const raw of parts) {
      const alias = KEY_ALIASES[raw.toLowerCase()] ?? (/^f\d{1,2}$/i.test(raw) ? raw.toUpperCase() : raw);
      if (MODIFIER_FLAGS[alias] && parts.length > 1 && raw !== parts[parts.length - 1]) modifiers.push(alias);
      else key = alias;
    }
    if (!key) throw new Error(`Could not read key "${combo}".`);
    return { key, modifiers };
  }

  function keyInit(key, modifiers) {
    let [code, keyCode] = KEY_CODES[key] ?? [];
    if (!code && key.length === 1) {
      const upper = key.toUpperCase();
      if (/[A-Z]/.test(upper)) [code, keyCode] = [`Key${upper}`, upper.charCodeAt(0)];
      else if (/[0-9]/.test(key)) [code, keyCode] = [`Digit${key}`, key.charCodeAt(0)];
      else [code, keyCode] = ['', key.charCodeAt(0)];
    }
    const m = /^F(\d{1,2})$/.exec(key);
    if (m) [code, keyCode] = [key, 111 + Number(m[1])];
    const init = { key, code: code ?? '', keyCode: keyCode ?? 0, which: keyCode ?? 0, bubbles: true, cancelable: true, composed: true, view: window };
    for (const mod of modifiers) init[MODIFIER_FLAGS[mod]] = true;
    return init;
  }

  function focusables() {
    return [...document.querySelectorAll(FOCUSABLE)].filter(
      (el) => el.tabIndex >= 0 && !isDisabled(el) && visible(el) && !(el.tagName === 'INPUT' && el.type === 'hidden'),
    );
  }

  function moveFocus(from, backwards) {
    const list = focusables();
    if (!list.length) return null;
    const i = list.indexOf(from);
    const next = backwards ? list[(i <= 0 ? list.length : i) - 1] : list[(i + 1) % list.length];
    next.focus();
    return next;
  }

  const isEditable = (el) => el && (isTextControl(el) || el.isContentEditable);
  const isButtonLike = (el) =>
    el && (el.matches('button, summary, a[href], input[type=button], input[type=submit], input[type=reset], input[type=checkbox], input[type=radio], [role=button], [role=link], [role=menuitem], [role=tab], [role=option], [role=checkbox], [role=switch]'));

  function pressKey({ key: combo, _target, force = false, ...spec }) {
    if (!combo) throw new Error('key is required, e.g. "Enter", "Tab", "Escape", "ArrowDown" or "Control+A".');
    const { key, modifiers } = parseCombo(combo);
    let el = _target;
    if (!el) {
      if (spec.selector || spec.text) {
        el = resolveAny(spec).el;
        el.focus({ preventScroll: true });
      } else {
        el = deepActiveElement() || document.body;
      }
    }
    const init = keyInit(key, modifiers);
    const typing = key.length === 1 && !init.ctrlKey && !init.metaKey && !init.altKey;
    const keydownOk = el.dispatchEvent(new KeyboardEvent('keydown', init));
    let did = null;

    if (keydownOk) {
      if (typing || key === 'Enter') {
        el.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: key === 'Enter' ? 13 : key.charCodeAt(0) }));
      }
      if (key === 'Enter' && !init.ctrlKey && !init.metaKey) {
        if (el.tagName === 'TEXTAREA' || el.isContentEditable) {
          document.execCommand(init.shiftKey ? 'insertLineBreak' : 'insertParagraph') || document.execCommand('insertText', false, '\n');
          did = 'inserted a line break';
        } else if (el.tagName === 'INPUT' && el.form) {
          // Implicit submission: "clicks" the form's default button, like a browser does.
          const submitter = el.form.querySelector('button:not([type]), button[type=submit], input[type=submit], input[type=image]');
          if (submitter && !submitter.matches(':disabled')) submitter.click();
          else if (!submitter) el.form.requestSubmit();
          did = submitter?.matches(':disabled') ? 'did not submit: the submit button is disabled' : 'submitted the form';
        } else if (isButtonLike(el)) {
          el.click();
          did = `activated ${describe(el)}`;
        }
      } else if (key === ' ' && !isEditable(el) && isButtonLike(el)) {
        el.click();
        did = `activated ${describe(el)}`;
      } else if (key === 'Tab') {
        const next = moveFocus(el, init.shiftKey);
        did = next ? `focus moved to ${describe(next)}` : 'no focusable element';
      } else if (typing && isEditable(el)) {
        document.execCommand('insertText', false, key);
        did = `typed "${key}"`;
      } else if ((key === 'Backspace' || key === 'Delete') && isEditable(el)) {
        document.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete');
        did = key === 'Backspace' ? 'deleted backwards' : 'deleted forwards';
      } else if ((init.ctrlKey || init.metaKey) && key.toLowerCase() === 'a') {
        if (isEditable(el)) selectContents(el);
        else document.execCommand('selectAll');
        did = 'selected all';
      }
    }

    el.dispatchEvent(new KeyboardEvent('keyup', init));
    const result = { pressed: [...modifiers, key === ' ' ? 'Space' : key].join('+'), target: describe(el) };
    if (!keydownOk) result.note = 'The page called preventDefault() on keydown, so the browser default was skipped (the page handled the key itself).';
    else if (did) result.effect = did;
    return result;
  }

  // ---------------------------------------------------------------- select

  function selectOption({ values, force = false, ...spec }) {
    if (!values?.length) throw new Error('values is required: option values or visible labels.');
    let { el } = resolve(spec, 'editable');
    if (el.tagName === 'LABEL' && el.control) el = el.control;
    if (el.tagName !== 'SELECT') {
      throw new Error(
        `${describe(el)} is not a native <select>. For custom dropdowns, click it to open, then click the option by text.`,
      );
    }
    if (!force && isDisabled(el)) throw new Error(`${describe(el)} is disabled.`);
    scrollIntoView(el);
    highlight(el);

    const options = [...el.options];
    const wanted = values.map((v) => {
      const q = lower(v);
      const option = options.find((o) => o.value === v) ?? options.find((o) => lower(o.label) === q) ?? options.find((o) => lower(o.label).includes(q));
      if (!option) {
        throw new Error(`No option "${v}" in ${describe(el)}. Options: ${options.slice(0, 30).map((o) => `"${o.label}"${o.value !== o.label ? ` (${o.value})` : ''}`).join(', ')}`);
      }
      return option;
    });
    if (wanted.length > 1 && !el.multiple) throw new Error(`${describe(el)} allows only one choice.`);

    el.focus({ preventScroll: true });
    for (const o of options) o.selected = wanted.includes(o);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selectIn: describe(el), selected: wanted.map((o) => ({ label: o.label, value: o.value })) };
  }

  // ---------------------------------------------------------------- scroll

  function scroll({ direction, amount, to, ...spec }) {
    const hasTarget = spec.selector || spec.text || (spec.x != null && spec.y != null);
    if (hasTarget && !direction && !to) {
      const { el } = resolve(spec, 'click');
      scrollIntoView(el);
      highlight(el, '#0ea5e9');
      return { scrolledTo: describe(el), viewport: { scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) } };
    }
    const container = hasTarget ? resolve(spec, 'click').el : document.scrollingElement || document.documentElement;
    const isPage = container === document.scrollingElement || container === document.documentElement;
    const viewH = isPage ? innerHeight : container.clientHeight;
    const viewW = isPage ? innerWidth : container.clientWidth;
    if (to === 'top') container.scrollTo({ top: 0, behavior: 'instant' });
    else if (to === 'bottom') container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
    else {
      const dist = amount ?? Math.round((direction === 'left' || direction === 'right' ? viewW : viewH) * 0.8);
      const dx = direction === 'left' ? -dist : direction === 'right' ? dist : 0;
      const dy = direction === 'up' ? -dist : direction === 'down' || !direction ? dist : 0;
      container.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }
    const top = Math.round(container.scrollTop);
    const max = container.scrollHeight - viewH;
    return {
      scrolled: isPage ? 'page' : describe(container),
      scrollTop: top,
      scrollLeft: Math.round(container.scrollLeft),
      scrollHeight: container.scrollHeight,
      atTop: top <= 0,
      atBottom: top >= max - 2,
    };
  }

  // ------------------------------------------------------------------ wait

  function waitFor({ selector, text, state = 'visible', timeoutMs = 5000 }) {
    if (!selector && !text) throw new Error('Pass selector or text to wait for.');
    const started = performance.now();
    const check = () => {
      if (selector) {
        let els;
        try {
          els = [...document.querySelectorAll(selector)];
        } catch {
          throw new Error(`Invalid CSS selector: ${selector}`);
        }
        const shown = els.find(visible);
        if (state === 'attached') return els[0];
        if (state === 'detached') return els.length === 0 ? true : null;
        if (state === 'visible') return shown;
        return shown ? null : true; // hidden
      }
      const present = lower(document.body?.innerText ?? '').includes(lower(text));
      if (state === 'visible' || state === 'attached') return present || null;
      return present ? null : true;
    };
    return new Promise((resolvePromise, reject) => {
      let observer = null;
      let timer = null;
      let poll = null;
      const done = (fn, value) => {
        observer?.disconnect();
        clearTimeout(timer);
        clearInterval(poll);
        fn(value);
      };
      const tick = () => {
        try {
          const hit = check();
          if (hit) {
            done(resolvePromise, {
              condition: `${selector ? `selector ${selector}` : `text "${text}"`} is ${state}`,
              met: true,
              waitedMs: Math.round(performance.now() - started),
              ...(hit instanceof Element ? { element: describe(hit) } : {}),
            });
          }
        } catch (err) {
          done(reject, err);
        }
      };
      tick();
      observer = new MutationObserver(tick);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      poll = setInterval(tick, 200); // catches CSS-only visibility changes
      timer = setTimeout(
        () => done(reject, new Error(`Timed out after ${timeoutMs}ms waiting for ${selector ? `selector ${selector}` : `text "${text}"`} to be ${state}.`)),
        timeoutMs,
      );
    });
  }

  // ------------------------------------------- helpers for real (debugger) input
  //
  // In real-input mode the service worker dispatches trusted mouse and key
  // events through the Chrome debugger. These helpers find the element, make
  // it ready, and report where to aim.

  const MARK = 'data-page-mcp-target';

  function markElement(el) {
    const token = Math.random().toString(36).slice(2, 10);
    el.setAttribute(MARK, token);
    return token;
  }

  function byToken(token) {
    const el = token ? document.querySelector(`[${MARK}="${token}"]`) : null;
    if (!el) throw new Error('The element is gone (the page changed). Locate it again.');
    return el;
  }

  function fileTarget(el) {
    if (el.tagName === 'INPUT' && el.type === 'file') return el;
    if (el.tagName === 'LABEL' && el.control?.type === 'file') return el.control;
    const inner = el.querySelector('input[type=file]') ?? el.closest('form')?.querySelector('input[type=file]');
    if (inner) return inner;
    throw new Error(`${describe(el)} is not a file input and has none inside it.`);
  }

  // kind: 'click' (clickable, actionability checked), 'point' (any element, no
  // checks), 'editable' (text field), 'file' (file input, usually hidden).
  function locate({ kind = 'click', force = false, mark = false, noScroll = false, color, ...spec }) {
    const resolveKind = kind === 'editable' ? 'editable' : 'click';
    let { el, matches } = resolve(spec, resolveKind, { allowFocused: kind === 'editable' });
    if (kind === 'editable') el = editableTarget(el);
    if (kind === 'file') el = fileTarget(el);

    const usePoint = spec.x != null && spec.y != null;
    if (!usePoint && !noScroll) scrollIntoView(el);
    const r = el.getBoundingClientRect();
    const x = usePoint ? spec.x : r.left + r.width / 2;
    const y = usePoint ? spec.y : r.top + r.height / 2;

    if (!force && !usePoint && kind === 'click') assertActionable(el, x, y, 'click');
    if (!force && kind === 'editable') {
      if (el.tagName === 'SELECT') throw new Error(`${describe(el)} is a dropdown. Use select_option instead.`);
      if (isDisabled(el) || el.readOnly) throw new Error(`${describe(el)} is ${el.readOnly ? 'read-only' : 'disabled'}.`);
      if (!visible(el)) throw new Error(`${describe(el)} is not visible. Pass force: true to type anyway.`);
    }
    if (kind !== 'file') highlight(el, color);

    return {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      element: describe(el),
      matches,
      inViewport: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
      ...(mark ? { token: markElement(el) } : {}),
      ...(el.tagName === 'SELECT' ? { isSelect: true } : {}),
    };
  }

  // Focuses a text field and selects its content (replace) or puts the caret at the end (append).
  function prepareField({ mode = 'replace', ...spec }) {
    const info = locate({ ...spec, kind: 'editable', mark: true });
    const el = byToken(info.token);
    el.focus({ preventScroll: true });
    if (mode === 'replace') selectContents(el);
    else caretToEnd(el);
    return { ...info, isPassword: el.type === 'password' };
  }

  function readField({ token }) {
    const el = byToken(token);
    el.removeAttribute(MARK);
    const value = readValue(el);
    return { value: el.type === 'password' ? `[${value.length} chars hidden]` : truncate(value, 300) };
  }

  function focusTarget(spec) {
    const { el } = resolveAny(spec);
    scrollIntoView(el);
    el.focus({ preventScroll: true });
    highlight(el);
    return { focused: describe(el), isActive: deepActiveElement() === el };
  }

  // Re-measures a marked element (hover effects or animations can move it) and
  // re-checks that nothing covers it.
  function relocate({ token, force = false }) {
    const el = byToken(token);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (!force) assertActionable(el, x, y, 'click');
    return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
  }

  function unmark({ token }) {
    if (token) document.querySelector(`[${MARK}="${token}"]`)?.removeAttribute(MARK);
    return {};
  }

  // Synthetic drag for when the debugger is unavailable: pointer/mouse events
  // for pointer-based libraries, plus HTML5 drag events for draggable elements.
  function dragSynthetic({ from, to, force = false }) {
    const source = resolve(from, 'click').el;
    const target = resolve(to, 'click').el;
    scrollIntoView(source);
    const a = source.getBoundingClientRect();
    const ax = a.left + a.width / 2;
    const ay = a.top + a.height / 2;
    if (!force) assertActionable(source, ax, ay, 'drag');
    const b = target.getBoundingClientRect();
    const bx = b.left + b.width / 2;
    const by = b.top + b.height / 2;
    highlight(source);
    highlight(target, '#0ea5e9');

    hoverEvents(source, ax, ay, []);
    pointer(source, 'pointerdown', mouseInit(ax, ay, { button: 0, buttons: 1 }));
    source.dispatchEvent(new MouseEvent('mousedown', mouseInit(ax, ay, { button: 0, buttons: 1 })));
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const x = ax + ((bx - ax) * i) / steps;
      const y = ay + ((by - ay) * i) / steps;
      const over = document.elementFromPoint(x, y) || target;
      pointer(over, 'pointermove', mouseInit(x, y, { button: 0, buttons: 1 }));
      over.dispatchEvent(new MouseEvent('mousemove', mouseInit(x, y, { button: 0, buttons: 1 })));
    }
    const draggable = source.closest('[draggable=true]');
    let html5 = false;
    if (draggable) {
      html5 = true;
      const dt = new DataTransfer();
      const dragInit = (x, y) => ({ ...mouseInit(x, y, { button: 0, buttons: 1 }), dataTransfer: dt });
      draggable.dispatchEvent(new DragEvent('dragstart', dragInit(ax, ay)));
      target.dispatchEvent(new DragEvent('dragenter', dragInit(bx, by)));
      target.dispatchEvent(new DragEvent('dragover', dragInit(bx, by)));
      target.dispatchEvent(new DragEvent('drop', dragInit(bx, by)));
      draggable.dispatchEvent(new DragEvent('dragend', dragInit(bx, by)));
    }
    pointer(target, 'pointerup', mouseInit(bx, by, { button: 0, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('mouseup', mouseInit(bx, by, { button: 0, buttons: 0 })));
    return { dragged: describe(source), onto: describe(target), html5 };
  }

  // ------------------------------------------------------------------ entry

  const ACTIONS = {
    click, hover, typeText, pressKey, selectOption, scroll, waitFor,
    locate, relocate, prepareField, readField, focusTarget, unmark, dragSynthetic,
  };

  globalThis.__pageMcpActions = {
    async run(name, args) {
      try {
        const action = ACTIONS[name];
        if (!action) return { __error: `Unknown action ${name}` };
        return await action(args || {});
      } catch (err) {
        return { __error: String(err?.message || err) };
      }
    },
  };
})();
