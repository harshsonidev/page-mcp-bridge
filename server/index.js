#!/usr/bin/env node
// Page MCP Bridge - MCP server (stdio) that exposes the user's live Chrome tab
// to coding agents. The data comes from the companion Chrome extension, which
// connects to this process over a localhost WebSocket (see bridge.js).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import { Bridge } from './bridge.js';

const PORT = Number.parseInt(process.env.PAGE_MCP_PORT ?? '', 10) || 17333;
const EXTENSION_ID = process.env.PAGE_MCP_EXTENSION_ID || null;

// stdout carries the MCP protocol, so diagnostics must go to stderr.
const log = (message) => process.stderr.write(`[page-mcp-bridge] ${message}\n`);

const bridge = new Bridge({ port: PORT, allowedExtensionId: EXTENSION_ID, log });
bridge.start();

const server = new McpServer(
  { name: 'page-mcp-bridge', version: '0.2.0' },
  {
    instructions:
      "These tools read and control the page the user has open in Chrome, in their real, signed-in " +
      "browser. Unless tabId is given, tools target the working tab: the tab the agent last used, even " +
      "after the user switches to another tab or window, so tasks keep running in the background. With " +
      "no recent use (5 minutes) it is the active tab of the last-focused window. A result from a tab " +
      "the user is not looking at carries a workingTab note; to read what the user is looking at now, " +
      "call list_tabs and pass userTabId. Reading: start with get_page_info, get_dom (outline) or " +
      "get_console_logs. For network traffic, call get_network_requests, then get_network_request " +
      "with an id for headers and bodies. Console and network capture starts when a page loads. " +
      "Controlling (click, type_text, press_key, select_option, hover, scroll, drag, upload_file, " +
      "handle_dialog, navigate, tabs) requires the user to turn on page control in the extension " +
      "popup, and evaluate_js requires them to allow JavaScript. Target elements by visible text or " +
      "label (target) when possible, else by CSS selector, else by x/y. Each action reports navigation, " +
      "an opened dialog and new console errors; after it, check the result with wait_for, get_dom or " +
      "take_screenshot before the next step. Act carefully: this is the user's real account. Ask " +
      "before purchases, sending messages, deleting data or other hard-to-undo actions.",
  },
);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const tabId = z
  .number()
  .int()
  .optional()
  .describe('Tab to inspect. Defaults to the working tab (the tab last used, even if in the background), or the active tab when idle. Get ids from list_tabs.');

// Extension results may carry a `_text` field: pre-formatted text that reads better
// raw than as an escaped JSON string. The remaining fields are rendered as JSON.
function render(result) {
  if (result == null) return [{ type: 'text', text: 'No result.' }];
  if (typeof result === 'string') return [{ type: 'text', text: result }];
  const { _text, ...rest } = result;
  const parts = [];
  if (Object.keys(rest).length) parts.push(JSON.stringify(rest, null, 2));
  if (_text) parts.push(_text);
  return [{ type: 'text', text: parts.join('\n\n') }];
}

function registerTool(name, { title, description, inputSchema = {}, timeoutMs, image = false, annotations = READ_ONLY, prepare }) {
  server.registerTool(
    name,
    { title, description, inputSchema, annotations: { title, ...annotations } },
    async (args) => {
      try {
        const all = prepare ? prepare(args ?? {}) : args ?? {};
        const { savePath, ...withoutSavePath } = all; // savePath is handled here, not by the extension
        const params = image ? withoutSavePath : all;
        const result = await bridge.request(name, params, { timeoutMs });
        if (image) {
          const { data, mimeType, ...meta } = result;
          if (savePath) {
            // Evidence for test reports: write the image where the agent asked.
            const file = resolvePath(savePath);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, Buffer.from(data, 'base64'));
            meta.savedTo = file;
          }
          return {
            content: [
              { type: 'image', data, mimeType },
              { type: 'text', text: JSON.stringify(meta, null, 2) },
            ],
          };
        }
        return { content: render(result) };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    },
  );
}

registerTool('bridge_status', {
  title: 'Bridge status',
  description:
    'Check whether the Chrome extension is connected to this MCP server. Use it when other tools report the extension is not connected.',
});

registerTool('list_tabs', {
  title: 'List tabs',
  description:
    'List open Chrome tabs with their tabId, title and URL. Marks the default target (the working tab, which may be in the background) and the tab the user is looking at (userTabId).',
});

registerTool('get_page_info', {
  title: 'Page info',
  description:
    'Overview of a tab: URL, title, load state, viewport, document size, meta tags, navigation timing and HTTP status, element counts, detected frameworks, and how many console and network events have been captured.',
  inputSchema: { tabId },
});

registerTool('get_dom', {
  title: 'Get DOM',
  description:
    'Read the page structure. mode "outline" (default) gives a compact indented tree of tags, ids, classes, key attributes and short text: the cheapest way to understand a page. mode "html" gives outerHTML with script and style bodies stripped. mode "text" gives the visible text (innerText). Use selector to scope it to part of the page.',
  inputSchema: {
    tabId,
    selector: z.string().optional().describe('CSS selector of the root element. Defaults to the whole document (body for text mode).'),
    mode: z.enum(['outline', 'html', 'text']).optional().describe('Output format. Default "outline".'),
    maxDepth: z.number().int().min(1).max(100).optional().describe('outline mode: max depth below the root. Default 15.'),
    maxChars: z.number().int().min(500).max(500_000).optional().describe('Truncate output after this many characters. Default 40000.'),
  },
});

registerTool('query_selector', {
  title: 'Query selector',
  description:
    'Find elements matching a CSS selector. For each match returns a unique CSS path, attributes, text, bounding box, whether it is visible and in the viewport, and computed styles.',
  inputSchema: {
    tabId,
    selector: z.string().describe('CSS selector, e.g. "button.primary" or "#checkout form input".'),
    limit: z.number().int().min(1).max(200).optional().describe('Max elements to return. Default 20.'),
    styles: z
      .array(z.string())
      .optional()
      .describe('Computed style properties to read, e.g. ["display", "color", "z-index"]. Defaults to a small layout and visibility set.'),
  },
});

registerTool('get_console_logs', {
  title: 'Console logs',
  description:
    'Console output captured from the page: console.log/info/warn/error/debug calls, uncaught exceptions, unhandled promise rejections, failed resource loads and CSP violations. Returns the most recent entries first, up to limit.',
  inputSchema: {
    tabId,
    levels: z
      .array(z.enum(['log', 'info', 'warn', 'error', 'debug', 'exception']))
      .optional()
      .describe('Only these levels. "exception" covers uncaught errors and unhandled rejections.'),
    search: z.string().optional().describe('Case-insensitive substring filter on the message text.'),
    limit: z.number().int().min(1).max(1000).optional().describe('Max entries. Default 100.'),
    clear: z.boolean().optional().describe('Clear the captured console buffer after reading.'),
  },
});

registerTool('get_network_requests', {
  title: 'Network requests',
  description:
    'List fetch/XHR requests made by the page, with id, method, status, duration, type and URL (most recent last). Pass the id to get_network_request for headers and bodies. includeResources adds scripts, stylesheets, images and other static resources from the Resource Timing API.',
  inputSchema: {
    tabId,
    search: z.string().optional().describe('Case-insensitive substring filter on the URL.'),
    method: z.string().optional().describe('Only this HTTP method, e.g. "POST".'),
    onlyFailed: z.boolean().optional().describe('Only network errors, aborted requests and HTTP status >= 400.'),
    includeResources: z.boolean().optional().describe('Also list static resources (scripts, CSS, images, fonts). Default false.'),
    limit: z.number().int().min(1).max(500).optional().describe('Max entries per list. Default 50.'),
    clear: z.boolean().optional().describe('Clear the captured request buffer after reading.'),
  },
});

registerTool('get_network_request', {
  title: 'Network request details',
  description:
    'Full details of one captured fetch/XHR request: request and response headers, request body and response body (text bodies up to about 20 KB). Authorization and cookie headers are redacted unless the user allowed secrets in the extension.',
  inputSchema: {
    tabId,
    id: z.string().describe('Request id from get_network_requests, e.g. "n12".'),
  },
});

registerTool('get_storage', {
  title: 'Web storage',
  description: "Read the page's localStorage or sessionStorage entries.",
  inputSchema: {
    tabId,
    area: z.enum(['local', 'session']).optional().describe('Default "local".'),
    search: z.string().optional().describe('Case-insensitive substring filter on keys and values.'),
    maxValueChars: z.number().int().min(20).max(100_000).optional().describe('Truncate each value. Default 2000.'),
  },
});

registerTool('get_cookies', {
  title: 'Cookies',
  description:
    'Cookies that apply to the tab URL, including HttpOnly ones, with domain, path, flags and expiry. Values are hidden unless the user allowed secrets in the extension popup.',
  inputSchema: { tabId },
});

registerTool('get_indexeddb', {
  title: 'IndexedDB',
  description:
    "Inspect the page's IndexedDB. With no database, lists databases and their object stores with record counts. With database and store, returns records from that store.",
  inputSchema: {
    tabId,
    database: z.string().optional().describe('Database name (from the listing).'),
    store: z.string().optional().describe('Object store name. Requires database.'),
    limit: z.number().int().min(1).max(500).optional().describe('Max records. Default 25.'),
    maxValueChars: z.number().int().min(20).max(100_000).optional().describe('Truncate each record. Default 2000.'),
  },
});

registerTool('take_screenshot', {
  title: 'Screenshot',
  description:
    "Capture the visible part of the tab as an image. A background tab is captured through the Chrome debugger (needs real input on in the extension popup).",
  inputSchema: {
    tabId,
    format: z.enum(['jpeg', 'png']).optional().describe('Default "jpeg" (smaller).'),
    quality: z.number().int().min(10).max(100).optional().describe('JPEG quality. Default 80.'),
    savePath: z
      .string()
      .optional()
      .describe('Also save the image to this file on this machine (e.g. test evidence: "test-results/login-step3.jpg"). Relative paths resolve against the server working directory; prefer absolute paths.'),
  },
  image: true,
});

// ------------------------------------------------------------------ control

const ACTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const GENTLE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const targetFields = {
  target: z.string().optional().describe('Find the element by its visible text or accessible name, e.g. "Sign in". For text fields: their label, placeholder or aria-label. Whole matches beat partial ones; case-insensitive.'),
  selector: z.string().optional().describe('CSS selector of the element.'),
  exact: z.boolean().optional().describe('With target: require a whole match, no substring matches.'),
  index: z.number().int().min(0).optional().describe('Which match to use when several match (0-based, visible ones first). Default 0.'),
  x: z.number().optional().describe('Viewport x in CSS pixels (screenshot pixels divided by devicePixelRatio). Use with y instead of target/selector.'),
  y: z.number().optional().describe('Viewport y in CSS pixels.'),
};
const target = z.object(targetFields);
const waitMs = z.number().int().min(0).max(10_000).optional().describe('Milliseconds to let the page react before reporting. Default 400.');
const force = z.boolean().optional().describe('Skip the checks that the element is visible, enabled and not covered.');
const modifiers = z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional().describe('Modifier keys held during the action.');

registerTool('click', {
  title: 'Click',
  description:
    'Click an element like a user: scrolls it into view, checks it is visible, enabled and not covered by an overlay, then clicks its center. Supports right-click and double-click. Reports what was clicked, any navigation, an opened dialog, and new console errors.',
  inputSchema: {
    tabId, ...targetFields,
    button: z.enum(['left', 'right', 'middle']).optional().describe('Default "left".'),
    clickCount: z.number().int().min(1).max(3).optional().describe('2 for a double-click. Default 1.'),
    modifiers, force, waitMs,
  },
  annotations: ACTS,
});

registerTool('type_text', {
  title: 'Type text',
  description:
    'Type into a text field, textarea or rich-text editor. Finds the field by label/placeholder (target) or selector, or uses the focused element. Replaces the content by default. Works with React, Vue and rich editors. Passwords are not echoed back.',
  inputSchema: {
    tabId, ...targetFields,
    text: z.string().describe('Text to type. An empty string with mode "replace" clears the field.'),
    mode: z.enum(['replace', 'append']).optional().describe('Default "replace".'),
    submit: z.boolean().optional().describe('Press Enter afterwards (submits most forms and search boxes).'),
    slowly: z.boolean().optional().describe('Type one key at a time, for fields that react to each keystroke (autocomplete). Default false.'),
    delayMs: z.number().int().min(0).max(1000).optional().describe('With slowly: delay between keys. Default 30.'),
    force, waitMs,
  },
  annotations: ACTS,
});

registerTool('press_key', {
  title: 'Press key',
  description:
    'Press a key or shortcut, e.g. "Enter", "Tab", "Shift+Tab", "Escape", "ArrowDown", "Backspace", "Control+A", "Meta+K", "a". Goes to the focused element, or focuses the element given by target/selector first.',
  inputSchema: { tabId, key: z.string().describe('Key or combination joined with "+".'), ...targetFields, waitMs },
  annotations: ACTS,
});

registerTool('select_option', {
  title: 'Select option',
  description:
    'Choose option(s) in a native <select> dropdown by option value or visible label. For custom dropdowns, click to open them and click the option by text instead.',
  inputSchema: {
    tabId, ...targetFields,
    values: z.array(z.string()).min(1).describe('Option values or labels. Several only for <select multiple>.'),
    force, waitMs,
  },
  annotations: ACTS,
});

registerTool('hover', {
  title: 'Hover',
  description: 'Move the mouse over an element (opens hover menus and tooltips).',
  inputSchema: { tabId, ...targetFields, waitMs },
  annotations: GENTLE,
});

registerTool('scroll', {
  title: 'Scroll',
  description:
    'Scroll the page or a scrollable element. With only a target, scrolls that element into view. With direction or to, scrolls the page, or the target if it is a scroll container.',
  inputSchema: {
    tabId, ...targetFields,
    direction: z.enum(['down', 'up', 'left', 'right']).optional(),
    amount: z.number().int().min(1).optional().describe('Pixels. Default: 80% of the visible height or width.'),
    to: z.enum(['top', 'bottom']).optional(),
    waitMs,
  },
  annotations: GENTLE,
});

registerTool('drag', {
  title: 'Drag and drop',
  description:
    'Drag one element onto another (sortable lists, kanban boards, sliders, HTML5 drag and drop). Both must be visible in the viewport.',
  inputSchema: {
    tabId,
    from: target.describe('Element to drag: target, selector, or x/y.'),
    to: target.describe('Where to drop it: target, selector, or x/y.'),
    force, waitMs,
  },
  annotations: ACTS,
});

registerTool('upload_file', {
  title: 'Upload file',
  description:
    'Put local files into a file input (<input type="file">), like choosing them in the file picker. Target the input, its label or the upload area. Needs real input mode.',
  inputSchema: {
    tabId, ...targetFields,
    files: z.array(z.string()).min(1).describe('Paths of local files on this machine (relative paths resolve against the server working directory).'),
    waitMs,
  },
  annotations: ACTS,
  prepare: (args) => {
    const files = args.files.map((f) => resolvePath(f));
    for (const f of files) {
      if (!existsSync(f) || !statSync(f).isFile()) throw new Error(`File not found: ${f}`);
    }
    return { ...args, files };
  },
});

registerTool('handle_dialog', {
  title: 'Answer dialog',
  description:
    'Accept or dismiss a JavaScript alert, confirm, prompt or "leave site?" dialog. Actions report when one opens; the page is paused until it is answered.',
  inputSchema: {
    tabId,
    accept: z.boolean().optional().describe('true = OK / Leave, false = Cancel. Default true.'),
    promptText: z.string().optional().describe('Text to enter into a prompt() dialog.'),
  },
  annotations: ACTS,
});

registerTool('evaluate_js', {
  title: 'Run JavaScript',
  description:
    "Run JavaScript in the page and return the result (JSON; DOM elements are summarized). Supports top-level await, and the value of the last expression is returned. Runs with the page's privileges and bypasses its Content Security Policy in real input mode. Needs the user's permission in the extension popup.",
  inputSchema: {
    tabId,
    code: z.string().describe('JavaScript, e.g. "document.title" or "await fetch(\'/api/me\').then(r => r.json())".'),
    timeoutMs: z.number().int().min(100).max(60_000).optional().describe('Default 15000.'),
  },
  annotations: ACTS,
  timeoutMs: 65_000,
});

registerTool('navigate', {
  title: 'Navigate',
  description: 'Open a URL in the tab, or go back, forward, or reload. Waits for the page to load.',
  inputSchema: {
    tabId,
    url: z.string().optional().describe('http(s) URL, absolute or relative to the current page.'),
    action: z.enum(['back', 'forward', 'reload']).optional(),
    bypassCache: z.boolean().optional().describe('With reload: skip the cache.'),
  },
  annotations: ACTS,
  timeoutMs: 45_000,
});

registerTool('open_tab', {
  title: 'Open tab',
  description: 'Open a URL in a new tab and wait for it to load. Returns the new tabId.',
  inputSchema: {
    url: z.string().describe('http(s) URL.'),
    active: z.boolean().optional().describe('Bring the new tab to the front. Default true.'),
  },
  annotations: ACTS,
  timeoutMs: 45_000,
});

registerTool('switch_tab', {
  title: 'Switch tab',
  description: 'Make a tab the visible tab in its window (needed for take_screenshot of that tab).',
  inputSchema: {
    tabId: z.number().int().describe('Tab to show (from list_tabs).'),
    focusWindow: z.boolean().optional().describe('Also bring its Chrome window to the front. Default false.'),
  },
  annotations: GENTLE,
});

registerTool('close_tab', {
  title: 'Close tab',
  description: "Close a tab. tabId is required so the user's current tab is never closed by accident.",
  inputSchema: { tabId: z.number().int().describe('Tab to close (from list_tabs).') },
  annotations: ACTS,
});

registerTool('wait_for', {
  title: 'Wait for',
  description:
    'Wait until an element or text appears (state "visible", default), disappears ("hidden"), is in the DOM ("attached") or is removed ("detached"), or until the URL contains a string. Use after actions that load content.',
  inputSchema: {
    tabId,
    selector: z.string().optional(),
    text: z.string().optional().describe('Text anywhere on the page (case-insensitive).'),
    state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
    urlIncludes: z.string().optional().describe('Wait until the tab URL contains this.'),
    timeoutMs: z.number().int().min(100).max(60_000).optional().describe('Default 5000.'),
  },
  timeoutMs: 65_000,
});

const transport = new StdioServerTransport();
await server.connect(transport);
log(`MCP server ready (bridge port ${PORT}).`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await bridge.close().catch(() => {});
  process.exit(0);
}
process.stdin.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
