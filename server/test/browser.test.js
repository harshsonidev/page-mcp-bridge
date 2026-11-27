// Real-browser test: loads the extension into a throwaway headless profile and
// checks the tools against a local test page (React app, forms, dialogs, file
// input, drag and drop, CSP-locked page). Page state is read back through a
// separate DevTools connection, not through the bridge.
//
// Run: npm run test:browser
// Needs a Chromium browser that still accepts --load-extension: Microsoft Edge
// (found automatically on Windows), Chromium, or Chrome for Testing. Branded
// Google Chrome no longer accepts it. Set BROWSER to its path if needed.
//
// The extension under test is a copy whose default port is 17444, so the test
// never connects to a real agent session on 17333.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { existsSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const browserPath = process.env.BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
].find((p) => existsSync(p));
if (!browserPath) {
  console.error('No suitable browser found. Set BROWSER to Edge, Chromium or Chrome for Testing.');
  process.exit(2);
}
const scratch = mkdtempSync(join(tmpdir(), 'page-mcp-browser-test-'));
const VERBOSE = Boolean(process.env.VERBOSE);
const PORT = '17444';
const require = createRequire(join(root, 'server', 'package.json'));
const load = (m) => import(pathToFileURL(require.resolve(m)).href);
const { Client } = await load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await load('@modelcontextprotocol/sdk/client/stdio.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ test site
const files = {
  '/': ['text/html', readFileSync(new URL('./fixtures/control-page.html', import.meta.url))],
  '/react.js': ['text/javascript', readFileSync(join(dirname(require.resolve('react/package.json')), 'umd/react.production.min.js'))],
  '/react-dom.js': ['text/javascript', readFileSync(join(dirname(require.resolve('react-dom/package.json')), 'umd/react-dom.production.min.js'))],
  '/page2': ['text/html', '<title>Page Two</title><h1>Page two</h1><a href="/">Back home</a>'],
};
const site = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/submitted') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>Submitted</title><p id="q">${req.url.split('?')[1] ?? ''}</p>`);
  if (path === '/csp') {
    return res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" })
      .end('<title>Locked down</title><p id="x">CSP page</p>');
  }
  const f = files[path];
  if (!f) return res.writeHead(404).end('nope');
  res.writeHead(200, { 'content-type': f[0] }).end(f[1]);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${site.address().port}`;
const uploadFile = join(scratch, 'upload-me.txt');
writeFileSync(uploadFile, 'hello upload');

// ------------------------------------------------------------ browser + CDP
// Test copy of the extension whose default port is the test port, so the test
// browser never connects to a real agent session on 17333.
const ext = join(scratch, 'extension-under-test');
rmSync(ext, { recursive: true, force: true });
cpSync(join(root, 'extension'), ext, { recursive: true });
for (const f of ['lib.js', 'popup.js']) {
  const file = join(ext, f);
  writeFileSync(file, readFileSync(file, 'utf8').replace('port: 17333,', `port: ${PORT},`));
}
if (!readFileSync(join(ext, 'lib.js'), 'utf8').includes(`port: ${PORT},`)) throw new Error('could not set the test port');
const DEBUG_PORT = 9351;
const browser = spawn(browserPath, [
  '--headless=new', `--user-data-dir=${mkdtempSync(join(scratch, 'profile-'))}`, `--load-extension=${ext}`,
  `--disable-extensions-except=${ext}`, '--no-first-run', `--remote-debugging-port=${DEBUG_PORT}`, '--window-size=1200,900',
  `${base}/`,
], { stdio: 'ignore' });

let version;
for (let i = 0; i < 60 && !version; i++) {
  await sleep(500);
  version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((r) => r.json(), () => null);
}
if (VERBOSE) console.error('stage: browser up', !!version);
const cdpSocket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => cdpSocket.addEventListener('open', r, { once: true }));
let seq = 0;
const pending = new Map();
cdpSocket.addEventListener('message', ({ data }) => {
  const m = JSON.parse(data);
  if (m.id && pending.has(m.id)) pending.get(m.id)(m);
});
const send = (method, params = {}, sessionId) => new Promise((resolve) => {
  const id = ++seq;
  pending.set(id, resolve);
  cdpSocket.send(JSON.stringify({ id, method, params, sessionId }));
});

await sleep(1500);
// our service worker = the extension whose popup is titled "Page MCP Bridge"
let swSession;
for (let attempt = 0; attempt < 20 && !swSession; attempt++) {
  if (attempt) await sleep(500);
for (const t of (await send('Target.getTargets')).result.targetInfos.filter((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'))) {
  const host = new URL(t.url).host;
  const { result: { targetId } } = await send('Target.createTarget', { url: `chrome-extension://${host}/popup.html`, background: true });
  const { result: att } = await send('Target.attachToTarget', { targetId, flatten: true });
  await sleep(700);
  const { result: ev } = await send('Runtime.evaluate', { expression: 'document.title' }, att.sessionId);
  await send('Target.closeTarget', { targetId });
  if (ev.result.value === 'Page MCP Bridge') {
    swSession = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
    break;
  }
}
}
if (!swSession) {
  console.error('TARGETS', JSON.stringify((await send('Target.getTargets')).result.targetInfos.map((t) => `${t.type} ${t.url}`), null, 1));
  browser.kill();
  process.exit(2);
}
if (VERBOSE) console.error('stage: sw session', !!swSession);
const swEval = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, swSession)).result.result.value;
const setSettings = (s) => swEval(`chrome.storage.local.get('settings').then(({settings}) => chrome.storage.local.set({ settings: { ...settings, ...${JSON.stringify(s)} } }))`);
await setSettings({ port: Number(PORT), enabled: true });

// independent oracle: evaluate in the test page through our own CDP session
async function pageEval(expression) {
  const targets = (await send('Target.getTargets')).result.targetInfos.filter((t) => t.type === 'page' && t.url.startsWith(base));
  const target = targets.find((t) => t.attached === false) ?? targets[0];
  const { result: att } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, att.sessionId);
  await send('Target.detachFromTarget', { sessionId: att.sessionId });
  return r.result?.result?.value;
}

// ------------------------------------------------------------ MCP client
const client = new Client({ name: 'control-e2e', version: '1' });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [join(root, 'server', 'index.js')],
  env: { ...process.env, PAGE_MCP_PORT: PORT }, stderr: 'ignore',
}));
let linked = false;
for (let i = 0; i < 60 && !linked; i++) {
  const r = await client.callTool({ name: 'bridge_status', arguments: {} });
  linked = r.content[0].text.includes('"extensionConnected": true');
  if (!linked) await sleep(1000);
}
if (!linked) {
  console.error('NOT LINKED. extension status:', await swEval("chrome.storage.session.get('status').then(s => JSON.stringify(s.status))"));
  console.error('settings:', await swEval("chrome.storage.local.get('settings').then(s => JSON.stringify(s.settings))"));
  browser.kill();
  process.exit(3);
}

if (VERBOSE) console.error('stage: mcp connected');
const log = [];
async function call(name, args = {}) {
  if (VERBOSE) console.error('call', name, JSON.stringify(args).slice(0, 80));
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 70000 });
  const text = res.content.map((c) => c.text ?? `[${c.type}]`).join('\n');
  log.push(`=== ${name} ${JSON.stringify(args)}${res.isError ? ' (ERROR)' : ''}\n${text}`);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { error: res.isError ? text : null, text, json };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err.message]);
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const reset = async () => {
  await call('navigate', { url: `${base}/` });
  await sleep(300);
};

// ------------------------------------------------------------ tests
async function suite(mode) {
  const real = mode === 'real';
  const tag = (s) => `[${mode}] ${s}`;
  await reset();

  await check(tag('click by visible text works with React'), async () => {
    const r = await call('click', { target: 'Increment' });
    expect(!r.error, r.error);
    expect(r.json.input === mode, `input was ${r.json.input}`);
    await call('click', { target: 'Increment', waitMs: 100 });
    expect((await pageEval('count.textContent')) === '2', `count is ${await pageEval('count.textContent')}`);
  });

  await check(tag(`click isTrusted is ${real}`), async () => {
    await call('click', { selector: '#trust' });
    expect((await pageEval('trustOut.textContent')) === String(real), `isTrusted was ${await pageEval('trustOut.textContent')}`);
  });

  await check(tag('type into a React controlled input by its label'), async () => {
    const r = await call('type_text', { target: 'Your name', text: 'Ada' });
    expect(!r.error, r.error);
    expect(r.json.value === 'Ada', `reported value ${r.json.value}`);
    expect((await pageEval('greeting.textContent')) === 'Hello, Ada', `greeting ${await pageEval('greeting.textContent')}`);
    await call('type_text', { target: 'Your name', text: ' Lovelace', mode: 'append' });
    expect((await pageEval('greeting.textContent')) === 'Hello, Ada Lovelace', `after append: ${await pageEval('greeting.textContent')}`);
  });

  await check(tag('Enter key reaches React onKeyDown'), async () => {
    await call('press_key', { key: 'Enter', target: 'Your name' });
    expect((await pageEval('submittedOut.textContent')) === 'submitted:Ada Lovelace', `got ${await pageEval('submittedOut.textContent')}`);
  });

  await check(tag('clear a field with an empty string'), async () => {
    await call('type_text', { target: 'Your name', text: '' });
    expect((await pageEval('document.getElementById("name").value')) === '', 'not cleared');
    expect((await pageEval('greeting.textContent')) === 'Hello, ', 'React state not cleared');
  });

  await check(tag('type into a contenteditable editor'), async () => {
    const r = await call('type_text', { target: 'Editor', text: 'Rich text' });
    expect(!r.error, r.error);
    expect((await pageEval('editor.innerText.trim()')) === 'Rich text', `editor: ${await pageEval('editor.innerText')}`);
  });

  await check(tag('passwords are not echoed'), async () => {
    const r = await call('type_text', { target: 'Password', text: 'hunter2' });
    expect(r.json.value === '[7 chars hidden]', `value ${r.json.value}`);
  });

  await check(tag('Tab moves focus to the next field'), async () => {
    await call('click', { selector: '#email' });
    await call('press_key', { key: 'Tab' });
    expect((await pageEval('document.activeElement.name')) === 'pw', `focused ${await pageEval('document.activeElement.outerHTML')}`);
  });

  await check(tag('select_option by label fires change'), async () => {
    const r = await call('select_option', { target: 'Color', values: ['Green'] });
    expect(!r.error, r.error);
    expect((await pageEval('colorOut.textContent')) === 'g', `colorOut ${await pageEval('colorOut.textContent')}`);
  });

  await check(tag('checkbox toggles via its label text'), async () => {
    await call('click', { target: 'I agree to the terms' });
    expect((await pageEval('agree.checked')) === true, 'not checked');
  });

  await check(tag('hover opens a CSS :hover menu (real input only)'), async () => {
    const h = await call('hover', { target: 'Menu', exact: true });
    expect(!h.error, h.error);
    const shown = await pageEval('document.getElementById("secret").checkVisibility()');
    if (real) expect(shown === true, 'menu did not open');
    else expect(shown === false, 'synthetic hover unexpectedly applied :hover');
  });

  await check(tag('refuses to click a covered element, Escape closes the overlay'), async () => {
    await call('click', { target: 'Show overlay' });
    const r = await call('click', { target: 'Covered button' });
    expect(r.error && /covered by div#overlay/.test(r.error), `expected covered error, got ${r.error ?? r.text}`);
    await call('press_key', { key: 'Escape' });
    const again = await call('click', { target: 'Covered button' });
    expect(!again.error, again.error);
    expect((await pageEval('window.coveredClicked')) === true, 'covered button not clicked after closing overlay');
  });

  await check(tag('refuses to click a disabled button'), async () => {
    const r = await call('click', { target: 'Disabled button' });
    expect(r.error && /disabled/.test(r.error), `got ${r.error ?? r.text}`);
  });

  await check(tag('reports new console errors after an action'), async () => {
    const r = await call('click', { target: 'Broken button', waitMs: 300 });
    const errs = (r.json.newConsoleErrors ?? []).join('\n');
    expect(/boom from the broken button/.test(errs) && /async boom/.test(errs), `newConsoleErrors: ${errs}`);
  });

  await check(tag('wait_for content that loads later'), async () => {
    await call('click', { target: 'Load more', waitMs: 0 });
    const r = await call('wait_for', { text: 'Loaded 10 items', timeoutMs: 3000 });
    expect(!r.error && r.json.met === true, r.error ?? r.text);
    const t = await call('wait_for', { selector: '#neverThere', timeoutMs: 300 });
    expect(t.error && /Timed out/.test(t.error), 'expected timeout');
  });

  await check(tag('drag and drop reorders an HTML5 list'), async () => {
    await call('scroll', { target: 'Alpha' });
    const r = await call('drag', { from: { target: 'Alpha' }, to: { target: 'Gamma' } });
    expect(!r.error, r.error);
    expect((await pageEval('listOut.textContent')) === 'b,c,a', `order ${await pageEval('listOut.textContent')}`);
  });

  await check(tag('scroll to bottom and back to top'), async () => {
    const r = await call('scroll', { to: 'bottom' });
    expect(r.json.atBottom === true, r.text);
    await call('scroll', { to: 'top' });
    expect((await pageEval('scrollY')) === 0, 'not at top');
    const into = await call('scroll', { target: 'Bottom marker' });
    expect(!into.error && (await pageEval('scrollY')) > 1000, 'did not scroll to marker');
  });

  if (real) {
    await check(tag('confirm() dialog is reported and answered'), async () => {
      const r = await call('click', { target: 'Delete it' });
      expect(r.json.dialog?.type === 'confirm' && /Delete it for real/.test(r.json.dialog.message), `dialog: ${r.text}`);
      const blocked = await call('get_dom', { selector: '#confirmOut' });
      expect(blocked.error && /dialog is open/.test(blocked.error), 'expected tools to refuse while dialog is open');
      const h = await call('handle_dialog', { accept: false });
      expect(!h.error, h.error);
      expect((await pageEval('confirmOut.textContent')) === 'no', `confirmOut ${await pageEval('confirmOut.textContent')}`);
    });

    await check(tag('upload a file through a hidden input via its label'), async () => {
      const r = await call('upload_file', { target: 'Upload a file', files: [uploadFile] });
      expect(!r.error, r.error);
      expect((await pageEval('fileOut.textContent')) === 'upload-me.txt:12', `fileOut ${await pageEval('fileOut.textContent')}`);
    });

    await check(tag('real key events: isTrusted and Control+A'), async () => {
      await call('type_text', { selector: '#email', text: 'select me' });
      await call('press_key', { key: 'Control+A' });
      const sel = await pageEval('(() => { const el = document.getElementById("email"); return el.value.slice(el.selectionStart, el.selectionEnd); })()');
      expect(sel === 'select me', `selection "${sel}"`);
      const keys = await pageEval('keysLog.join(" ")');
      expect(/Control\+a:true/i.test(keys), `keysLog ${keys}`);
    });
  }

  await check(tag('evaluate_js returns values and summarizes elements'), async () => {
    // real mode (replMode) returns the last statement's value; the synthetic fallback needs an explicit return
    const tail = real ? '({ doubled: n * 2, h1: document.querySelector("label") })' : 'return { doubled: n * 2, h1: document.querySelector("label") }';
    const r = await call('evaluate_js', { code: `const n = await Promise.resolve(21); ${tail}` });
    expect(!r.error, r.error);
    expect(r.json.result.doubled === 42, r.text);
    expect(/<label/.test(r.json.result.h1.element), r.text);
    const e = await call('evaluate_js', { code: '(await Promise.resolve(5)) * 2' });
    expect(e.json?.result === 10, e.error ?? e.text);
  });

  await check(tag('evaluate_js on a CSP-locked page'), async () => {
    await call('navigate', { url: `${base}/csp` });
    const r = await call('evaluate_js', { code: 'document.getElementById("x").textContent' });
    if (real) expect(!r.error && r.json.result === 'CSP page', r.error ?? r.text);
    else expect(r.error && /Content Security Policy/.test(r.error), `expected CSP refusal, got ${r.error ?? r.text}`);
  });

  await check(tag('Enter in a form field submits the form'), async () => {
    await reset();
    await call('type_text', { target: 'Email', text: 'ada@example.com' });
    const r = await call('press_key', { key: 'Enter', waitMs: 600 });
    expect(r.json.navigated?.to?.includes('/submitted?email=ada%40example.com'), `navigated: ${JSON.stringify(r.json.navigated)} ${r.text}`);
  });

  await check(tag('navigate back, link click navigation'), async () => {
    const back = await call('navigate', { action: 'back' });
    expect(back.json.tab.url === `${base}/`, `after back: ${back.text}`);
    const r = await call('click', { target: 'Go to page 2', waitMs: 600 });
    expect(r.json.navigated?.to === `${base}/page2`, `click nav: ${r.text}`);
  });
}

await check('read-only tools still work after the refactor', async () => {
  for (const [name, args] of [
    ['get_page_info', {}], ['get_dom', { maxChars: 2000 }], ['query_selector', { selector: 'button' }],
    ['get_console_logs', {}], ['get_network_requests', { includeResources: true }], ['get_storage', {}],
    ['get_cookies', {}], ['get_indexeddb', {}], ['take_screenshot', {}], ['list_tabs', {}],
  ]) {
    const r = await call(name, args);
    expect(!r.error, `${name}: ${r.error}`);
  }
});

await check('control tools are refused while page control is off', async () => {
  const r = await call('click', { target: 'Increment' });
  expect(r.error && /Page control is turned off/.test(r.error), r.error ?? r.text);
  const js = await call('evaluate_js', { code: '1+1' });
  expect(js.error && /Running JavaScript is turned off/.test(js.error), js.error ?? js.text);
});

await setSettings({ allowActions: true, allowScripts: true, trustedInput: true });
await suite('real');

await check('tabs: open, switch, close', async () => {
  const before = (await call('list_tabs')).json;
  const original = before.defaultTabId;
  const o = await call('open_tab', { url: `${base}/page2` });
  expect(!o.error && o.json.opened.title === 'Page Two', o.error ?? o.text);
  const s = await call('switch_tab', { tabId: original });
  expect(!s.error, s.error);
  const c = await call('close_tab', { tabId: o.json.opened.tabId });
  expect(!c.error, c.error);
  const after = (await call('list_tabs')).json;
  expect(after.tabs.length === before.tabs.length, `tabs ${before.tabs.length} -> ${after.tabs.length}`);
});

await setSettings({ trustedInput: false });
await sleep(300);
await suite('synthetic');

await check('turning page control off detaches and refuses', async () => {
  await setSettings({ allowActions: false });
  await sleep(300);
  const r = await call('click', { target: 'Increment' });
  expect(r.error && /turned off/.test(r.error), r.error ?? r.text);
});

const logFile = join(tmpdir(), 'page-mcp-browser-test.log');
writeFileSync(logFile, log.join('\n\n'));
for (const [state, name, msg] of results) console.log(`${state}  ${name}${msg ? `\n      ${msg.split('\n')[0].slice(0, 400)}` : ''}`);
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed  (tool call log: ${logFile})`);
await client.close();
cdpSocket.close();
browser.kill();
site.close();
await sleep(1000); // let the browser release the profile before deleting it
try {
  rmSync(scratch, { recursive: true, force: true });
} catch {}
process.exit(failed ? 1 : 0);
