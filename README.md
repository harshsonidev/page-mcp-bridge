# Page MCP Bridge

Let AI coding agents (Claude Code, Cursor, any MCP client) see and drive the
Chrome tab you are looking at: its DOM, console output, network traffic,
storage and screenshots, plus clicking, typing, navigating and running test
cases. It all happens in your real, logged-in browser, so the agent debugs and
tests exactly what you see instead of a fresh headless browser.

```
Claude Code / Cursor ──stdio──> MCP server (Node) <──WebSocket 127.0.0.1:17333── Chrome extension ──> your tab
```

- **`extension/`**: a Manifest V3 Chrome extension. A script running in the page
  from `document_start` records console output, uncaught errors and fetch/XHR
  traffic. DOM, storage and screenshots are read on demand. Page control uses
  Chrome's debugger for real input, with DOM events as a fallback.
- **`server/`**: an MCP server that the agent launches. It listens on
  `127.0.0.1` and the extension connects to it.
- **`skills/run-ui-tests/`**: a Claude Code skill that runs test cases and
  writes a pass/fail report. **`examples/test-cases.md`** shows the format.

## Setup

You need Node.js 18 or later.

1. **Install the extension** from the Chrome Web Store.
2. **Add the server to your agent.** Your agent starts it with `npx`, so
   there is nothing else to install.

   Claude Code:

   ```bash
   claude mcp add --scope user page-bridge -- npx -y page-mcp-bridge-server
   ```

   Cursor: add this to `~/.cursor/mcp.json` (on Windows,
   `%USERPROFILE%\.cursor\mcp.json`):

   ```json
   {
     "mcpServers": {
       "page-bridge": { "command": "npx", "args": ["-y", "page-mcp-bridge-server"] }
     }
   }
   ```

3. Start a session. The extension badge turns green **ON** within a few seconds.
   Ask something like *"check the console and failed requests on my current tab"*.
4. To let the agent act on pages, open the extension popup and tick
   **Control pages**.

To try the server without an agent, run `npx page-mcp-bridge-server` in a
terminal: the popup shows **Connected**.

The Chrome Web Store version does not include `evaluate_js`, because store
policy does not allow running code that isn't in the package. Load the
extension from source to get it.

### From source

1. **Load the extension**: open `chrome://extensions`, turn on Developer mode,
   click **Load unpacked**, and pick the `extension/` folder.
2. **Install the server** (commands below start in this `page-mcp-bridge/`
   folder):

   ```bash
   cd server && npm install
   ```

3. **Register it with your agent.** The agent needs the absolute path to
   `server/index.js`. Run this from the `server/` folder to print it:

   ```bash
   node -e "console.log(require('path').resolve('index.js'))"
   ```

   Claude Code (`--scope user` makes it available in every project). From the
   `server/` folder:

   ```bash
   claude mcp add --scope user page-bridge -- node "$(pwd)/index.js"
   ```

   Cursor: add this to `~/.cursor/mcp.json` (on Windows,
   `%USERPROFILE%\.cursor\mcp.json`), replacing the path with the one printed
   above. On Windows, use forward slashes or escaped backslashes (`\\`):

   ```json
   {
     "mcpServers": {
       "page-bridge": {
         "command": "node",
         "args": ["/absolute/path/to/page-mcp-bridge/server/index.js"]
       }
     }
   }
   ```

4. Start a session. The extension badge turns green **ON** within a few seconds.
   Ask something like *"check the console and failed requests on my current tab"*.
5. To let the agent act on pages, open the extension popup and tick
   **Control pages** (and **Run JavaScript in pages** if you want that too).

### Publishing to the Chrome Web Store

Run `node store/build.mjs`. It writes `store/dist/page-mcp-bridge-<version>.zip`,
with the code between `@store-strip-start` and `@store-strip-end` markers
removed (`evaluate_js` and its popup toggle), and fails if anything the store
would flag is left. Listing text, permission justifications and reviewer
instructions are in [store/LISTING.md](store/LISTING.md); images are in
`store/images/` and their sources in `store/src/`.

## Tools

By default every tool targets the **working tab**: the tab the agent last used.
It stays the target when you switch to another tab or window, so a task keeps
running in the background while you use Chrome. After 5 minutes without any
tool call, the default goes back to the active tab of the last-focused window.
`open_tab` and `switch_tab` make the new tab the working tab, and closing it
hands the default back to your current tab. Pass `tabId` (from `list_tabs`) to
target any tab; `list_tabs` also reports `userTabId`, the tab you are looking at.

Background tabs can be read and controlled like visible ones. Screenshots of a
background tab go through the Chrome debugger, so they need **Use real input**
on. Chrome slows timers in hidden tabs, so waits there can take a little longer.

**Reading** (always available while the bridge is on)

| Tool | What it returns |
| --- | --- |
| `get_page_info` | URL, title, load state, HTTP status, timing, viewport, meta tags, element counts, detected frameworks, capture stats |
| `get_dom` | `outline` (compact tree, the default), `html` (scripts and styles stripped) or `text`, optionally scoped to a selector |
| `query_selector` | Matching elements with a unique CSS path, attributes, text, box, visibility and computed styles |
| `get_console_logs` | console.* calls, uncaught exceptions, unhandled rejections, failed resource loads, CSP violations |
| `get_network_requests` | fetch/XHR list with status, timing and type, plus static resources if asked |
| `get_network_request` | One request's headers and request and response bodies |
| `get_storage` | localStorage or sessionStorage |
| `get_indexeddb` | Databases, stores and counts, or records from one store |
| `get_cookies` | Cookies for the tab URL, including HttpOnly ones |
| `take_screenshot` | JPEG or PNG of the tab (background tabs via the debugger). `savePath` also writes it to a file |
| `wait_for` | Waits for an element or text to appear or disappear, or for the URL to change |
| `list_tabs` | Open tabs |
| `bridge_status` | Whether the extension is connected |

**Controlling** (needs **Control pages** in the popup)

| Tool | What it does |
| --- | --- |
| `click` | Left, right or double click. Scrolls into view and refuses hidden, disabled or covered elements |
| `type_text` | Types into inputs, textareas and rich-text editors. Replaces or appends, can press Enter after, can type key by key |
| `press_key` | Keys and shortcuts: `Enter`, `Tab`, `Shift+Tab`, `Escape`, `ArrowDown`, `Control+A`, ... |
| `select_option` | Picks options in a native `<select>` by value or label |
| `hover` | Moves the mouse over an element (hover menus, tooltips) |
| `scroll` | Scrolls the page or a container, or scrolls an element into view |
| `drag` | Drag and drop, including HTML5 drag and drop and sortable lists |
| `upload_file` | Puts local files into a file input, even a hidden one behind a styled button |
| `handle_dialog` | Accepts or dismisses `alert`, `confirm`, `prompt` and "Leave site?" dialogs |
| `navigate` | Opens a URL, or goes back, forward or reloads |
| `open_tab`, `switch_tab`, `close_tab` | Tab management |
| `evaluate_js` | Runs JavaScript in the page and returns the result (needs **Run JavaScript in pages**) |

Elements are found by visible text or label (`target: "Sign in"`), by CSS
`selector`, or by `x`/`y` from a screenshot. Every action reports what it
clicked, whether the page navigated, whether a dialog opened, and any console
errors that happened as a result.

### Real input and synthetic input

With **Use real input** on (the default), actions go through Chrome's debugger
as real user input: CSS `:hover` works, keys do what they normally do, and
canvas-based apps respond. File upload and dialog handling need it. While an
agent is in control, Chrome shows a "started debugging this browser" bar. The
debugger detaches after 60 seconds without actions. If you click **Cancel** on
that bar, actions fall back to synthetic DOM events until the extension restarts.

Synthetic events work for most apps, including React and Vue, but they are
marked untrusted. They don't apply CSS `:hover`, can't open file pickers or
popups, and can't detect dialogs.

## Running test cases

You log in. Claude runs the tests in that session and reports what passed.

1. Write test cases in Markdown: steps and expected results in plain English.
   See [examples/test-cases.md](examples/test-cases.md).
2. Install the skill once:

   ```bash
   # from the page-mcp-bridge/ folder
   mkdir -p ~/.claude/skills && cp -r skills/run-ui-tests ~/.claude/skills/
   ```

3. In Chrome, log in to the app under test and turn on **Control pages**.
4. In Claude Code run `/run-ui-tests path/to/test-cases.md`, or just ask
   *"run the test cases in test-cases.md on my current tab"*.

Claude runs each case, checks every expected result against the page, saves
screenshots, and records console errors and failed requests. It writes
`test-results/<date>/report.md` with PASS, FAIL, BLOCKED or SKIPPED for each
case, plus expected versus actual and the evidence for every failure. It never
asks for your password. It stops and asks before irreversible actions the test
doesn't call for, such as payments, sending messages or deleting data.

Claude Code asks for permission before each action tool. For a long run you can
allow them for the session when prompted, or add `mcp__page-bridge__*` to your
allowed tools.

## Privacy and safety

- **Control is off by default.** Reading tools work while the bridge is on.
  Clicking, typing, navigation and tabs need **Control pages**, and JavaScript
  needs **Run JavaScript in pages**. Turning either off detaches the debugger
  immediately.
- **This is your real account.** With control on, an agent can do anything you
  can on sites you are signed in to. Turn it off when you're done. The
  agent-side instructions tell agents to ask before purchases, sending messages
  and deleting data.
- **Local only.** The server binds to `127.0.0.1`. It refuses WebSocket
  connections from web pages, since browsers send an `http(s)` Origin and only
  `chrome-extension://` origins are allowed. Before connecting, the extension
  checks `GET /health`, so retries stay silent while no agent is running. The
  server returns 403 to web pages there as well. To accept only your copy of the
  extension, set `PAGE_MCP_EXTENSION_ID` to the ID shown in the popup:
  `claude mcp add --scope user --env PAGE_MCP_EXTENSION_ID=<id> page-bridge -- node ...`
- **Secrets are hidden by default.** Cookie values and `Authorization`, `Cookie`
  and API key headers are redacted unless you tick **Secrets**. Typed passwords
  are never echoed back. Storage access and screenshots have their own toggles.
- **You can see what happened.** The popup lists recent tool calls, with actions
  highlighted, and the page briefly outlines each element an agent acts on.
- Whatever a tool returns is sent to your AI provider as part of the conversation.

## Multiple agents

Every MCP client launches its own copy of the server. The first copy owns the
port, and later copies relay through it, so two Claude Code sessions and Cursor
can all use the bridge at once. If the first copy exits, another takes over.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAGE_MCP_PORT` | `17333` | WebSocket port. Change the port in the extension popup to match. |
| `PAGE_MCP_EXTENSION_ID` | unset | Accept only this extension ID. |

## Limitations

- Console and network capture starts when a page loads. Tabs that were open
  before the extension was installed start capturing on the first tool call.
  Reload those tabs to capture from the start of the page.
- Only the top frame is read and controlled, not iframes, so embedded payment
  forms and other cross-origin widgets can't be driven. WebSocket messages,
  `sendBeacon` and service-worker requests are not captured.
- Response bodies are captured for text types up to about 20 KB each. The buffers
  keep the latest 1000 console entries and 500 requests per page, and are cleared
  on reload.
- Screenshots show the visible part of the tab, and only for the tab shown in its
  window.
- Synthetic-input `evaluate_js` (debugger off) needs an explicit `return` for
  multi-statement code that uses `await`, and is blocked by strict Content
  Security Policies.
- Because `console.*` is wrapped, DevTools may show `page-hooks.js` as the
  source of log lines unless content scripts are on its ignore list (the default
  in recent Chrome).
- Chrome does not allow extensions on `chrome://` pages or the Web Store.
  `file://` pages need **Allow access to file URLs** on the extension.

## Development

From the `page-mcp-bridge/` folder:

```bash
cd server && npm test && npm run test:browser
```

- `npm test` runs the MCP server against a fake extension: tool list and
  annotations, routing, errors, the Origin check, saving screenshots, peer
  relaying, and takeover when the port owner exits.
- `npm run test:browser` loads the extension into a throwaway headless browser
  and checks the read tools and every control tool, in both real and synthetic
  input modes, against a React test page. It needs Microsoft Edge, Chromium or
  Chrome for Testing, because branded Chrome no longer loads extensions from the
  command line. Set `BROWSER` to its path if it isn't found automatically, and
  `VERBOSE=1` for progress output. It uses port 17444, so it never interferes
  with a running agent session.

After you change extension code, click reload on `chrome://extensions`.
