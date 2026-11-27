// End-to-end test of the MCP server and bridge using a fake extension.
// Run: npm test   (no browser needed)

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../index.js', import.meta.url));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startClient(name) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, PAGE_MCP_PORT: String(PORT) },
    stderr: 'pipe',
  });
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

const text = (res) => res.content.map((c) => c.text ?? `[${c.type}]`).join('\n');

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(200);
  }
}

// Fake extension: connects with a chrome-extension:// Origin and answers requests.
function fakeExtension({ reconnect = true } = {}) {
  const ext = { ws: null, requests: [], stopped: false };
  const open = () => {
    if (ext.stopped) return;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'chrome-extension://abcdefghijklmnop' });
    ext.ws = ws;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'extension', app: 'page-mcp-bridge', version: 'test' })));
    ws.on('error', () => {});
    ws.on('close', () => {
      ext.acked = false;
      if (reconnect) setTimeout(open, 300);
    });
    ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'hello-ack') ext.acked = true;
      if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      if (msg.type !== 'request') return;
      ext.requests.push(msg);
      const reply = (body) => ws.send(JSON.stringify({ type: 'response', id: msg.id, ...body }));
      switch (msg.method) {
        case 'list_tabs':
          return reply({ result: { tabs: [{ tabId: 1, url: 'https://example.com/', title: 'Example' }] } });
        case 'get_console_logs':
          return reply({ result: { matched: 1, _text: '[12:00:00.000] ERROR     boom' } });
        case 'take_screenshot':
          return reply({ result: { data: 'iVBORw0KGgo=', mimeType: 'image/png', tab: { tabId: 1 } } });
        default:
          return reply({ error: { message: `fake extension: ${msg.method} failed` } });
      }
    });
  };
  open();
  ext.stop = () => {
    ext.stopped = true;
    ext.ws?.terminate();
  };
  return ext;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err]);
  }
}

const a = await startClient('client-a');
let ext;
let b;

await test('lists all tools', async () => {
  const { tools } = await a.client.listTools();
  const names = tools.map((t) => t.name).sort();
  const readTools = [
    'bridge_status', 'get_console_logs', 'get_cookies', 'get_dom', 'get_indexeddb', 'get_network_request',
    'get_network_requests', 'get_page_info', 'get_storage', 'list_tabs', 'query_selector', 'take_screenshot', 'wait_for',
  ];
  const controlTools = [
    'click', 'close_tab', 'drag', 'evaluate_js', 'handle_dialog', 'hover', 'navigate', 'open_tab', 'press_key',
    'scroll', 'select_option', 'switch_tab', 'type_text', 'upload_file',
  ];
  assert.deepEqual(names, [...readTools, ...controlTools].sort());
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, readTools.includes(t.name), `${t.name} readOnlyHint`);
  }
});

await test('upload_file rejects missing local files before reaching the browser', async () => {
  const res = await a.client.callTool({ name: 'upload_file', arguments: { selector: 'input', files: ['no/such/file.txt'] } });
  assert.equal(res.isError, true);
  assert.match(text(res), /File not found: .*file\.txt/);
});

await test('reports a helpful error before the extension connects', async () => {
  await waitFor(async () => text(await a.client.callTool({ name: 'bridge_status', arguments: {} })).includes('hub'), 'hub mode');
  const res = await a.client.callTool({ name: 'list_tabs', arguments: {} });
  assert.equal(res.isError, true);
  assert.match(text(res), /extension is not connected/);
});

await test('rejects WebSocket connections from web page origins', async () => {
  const outcome = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'https://evil.example' });
    ws.on('open', () => resolve('opened'));
    ws.on('error', () => resolve('rejected'));
  });
  assert.equal(outcome, 'rejected');
});

const httpGet = (path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path, headers }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });

await test('answers the health check for the extension and local tools', async () => {
  for (const headers of [{}, { origin: 'chrome-extension://abcdefghijklmnop' }]) {
    const res = await httpGet('/health', headers);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).app, 'page-mcp-bridge');
  }
});

await test('hides the health check from web pages', async () => {
  const res = await httpGet('/health', { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
});

await test('routes tool calls to the extension', async () => {
  ext = fakeExtension();
  await waitFor(() => ext.acked, 'extension handshake');
  const res = await a.client.callTool({ name: 'list_tabs', arguments: {} });
  assert.ok(!res.isError, text(res));
  assert.match(text(res), /example\.com/);
});

await test('renders _text raw rather than as escaped JSON', async () => {
  const res = await a.client.callTool({ name: 'get_console_logs', arguments: { levels: ['error'] } });
  const out = text(res);
  assert.match(out, /"matched": 1/);
  assert.match(out, /\n\n\[12:00:00\.000\] ERROR {5}boom$/);
  assert.deepEqual(ext.requests.at(-1).params, { levels: ['error'] });
});

await test('returns screenshots as MCP image content', async () => {
  const res = await a.client.callTool({ name: 'take_screenshot', arguments: {} });
  assert.equal(res.content[0].type, 'image');
  assert.equal(res.content[0].mimeType, 'image/png');
});

await test('saves screenshots to savePath without sending it to the extension', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-mcp-'));
  const file = join(dir, 'evidence', 'shot.png');
  const res = await a.client.callTool({ name: 'take_screenshot', arguments: { savePath: file } });
  assert.ok(!res.isError, text(res));
  assert.deepEqual(readFileSync(file), Buffer.from('iVBORw0KGgo=', 'base64'));
  assert.match(text(res), /savedTo/);
  assert.equal(ext.requests.at(-1).params.savePath, undefined);
  rmSync(dir, { recursive: true, force: true });
});

await test('surfaces extension errors as tool errors', async () => {
  const res = await a.client.callTool({ name: 'get_cookies', arguments: {} });
  assert.equal(res.isError, true);
  assert.match(text(res), /fake extension: get_cookies failed/);
});

await test('a second server instance relays through the first', async () => {
  b = await startClient('client-b');
  await waitFor(async () => text(await b.client.callTool({ name: 'bridge_status', arguments: {} })).includes('"extensionConnected": true'), 'peer sees extension');
  const res = await b.client.callTool({ name: 'list_tabs', arguments: {} });
  assert.ok(!res.isError, text(res));
  assert.match(text(res), /example\.com/);
});

await test('the second instance takes over when the first exits', async () => {
  await a.client.close();
  await waitFor(async () => {
    const res = await b.client.callTool({ name: 'list_tabs', arguments: {} });
    return !res.isError && text(res).includes('example.com');
  }, 'peer promoted to hub and extension reconnected');
  const status = text(await b.client.callTool({ name: 'bridge_status', arguments: {} }));
  assert.match(status, /hub/);
});

ext?.stop();
await b?.client.close().catch(() => {});

for (const [state, name, err] of results) {
  console.log(`${state}  ${name}${err ? `\n      ${err.message}` : ''}`);
}
const failed = results.filter(([s]) => s === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
