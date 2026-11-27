# Chrome Web Store listing: Page MCP Bridge

Copy each field into the developer dashboard. Images are in `store/images/`,
the package is `store/dist/page-mcp-bridge-<version>.zip` (`node store/build.mjs`).

## Package

Upload `store/dist/page-mcp-bridge-0.3.0.zip`. Do not zip `extension/` by hand:
the build removes evaluate_js, which store policy does not allow.

## Store listing tab

**Title** (from the manifest): Page MCP Bridge

**Summary** (from the manifest, 118 of 132 characters):
Let AI coding agents inspect and control your Chrome tabs over MCP: DOM, console, network, storage, clicks and typing.

**Description:**

```
Page MCP Bridge connects AI coding agents to the Chrome tab you are working in. Agents that support the Model Context Protocol (MCP), such as Claude Code and Cursor, can read the page and, if you allow it, act on it. Everything runs in your own browser with your own session, so the agent sees exactly what you see.

What agents can read
• Page structure and visible text
• Console messages and uncaught errors
• Network requests, with headers and bodies
• localStorage, sessionStorage, IndexedDB and cookies (optional)
• Screenshots of the tab (optional)

What agents can do, once you turn on page control
• Click, type, press keys, scroll, hover and drag
• Choose options, upload files and answer page dialogs
• Navigate, and open, switch and close tabs

Useful for
• Debugging a page while you look at it: "why does sign in fail on this tab?"
• Checking console errors and failed requests without copying them by hand
• Running manual test steps on a local or staging site

You stay in control
• Page control is off by default and has its own switch in the popup.
• Cookie values and Authorization, Cookie and API key headers are hidden unless you turn on "Secrets".
• Storage access and screenshots each have their own switch.
• The popup lists every recent agent request, and the page briefly outlines each element an agent acts on.
• Turning control off detaches Chrome's debugger immediately.

Local only
The extension talks only to the Page MCP Bridge server on your own computer (127.0.0.1). It has no analytics and sends nothing to the developer or any other server. Whatever a tool returns goes to the AI agent you connected, as part of your conversation with it.

Setup
1. Install this extension.
2. Install the Page MCP Bridge server and add it to your MCP client. Instructions: https://github.com/harshsonidev/page-mcp-bridge#setup
3. Start your agent. The extension badge shows ON when it is connected.
```

**Category:** Developer Tools

**Language:** English

**Store icon:** `store/images/store-icon-128.png` (128x128, 96x96 artwork with 16px padding)

**Screenshots** (1280x800, in this order):
1. `store/images/screenshot-1.png`: what it is, with the popup
2. `store/images/screenshot-2.png`: debugging a failing sign-in
3. `store/images/screenshot-3.png`: privacy and control

**Small promo tile:** `store/images/promo-small-440x280.png`

**Marquee promo tile:** leave empty (only used for homepage features).

**Official URL:** none. **Homepage URL:** https://github.com/harshsonidev/page-mcp-bridge. **Support URL:** https://github.com/harshsonidev/page-mcp-bridge/issues

## Privacy tab

**Single purpose:**

```
Page MCP Bridge lets an AI coding agent running on the user's own computer inspect and, with the user's permission, control the browser tab the user is working in, through a local Model Context Protocol (MCP) server.
```

**Permission justifications:**

debugger
```
Used to send real mouse and keyboard input to the page when the user turns on "Control pages" and "Use real input", which works on sites that ignore synthetic DOM events. Also used for file upload, answering JavaScript dialogs, and screenshots of a tab that is not in front. It is attached only while an agent controls a tab, detached after 60 seconds of inactivity, and detached immediately when the user turns control off. Chrome shows its "started debugging" bar while it is attached.
```

tabs
```
Lists open tabs so the agent can pick the one the user means, and reads the active tab's URL and title. With page control on, the agent can open, switch and close tabs.
```

scripting
```
Runs the extension's own packaged functions in the page to read its structure, text and storage and to perform clicks and typing. No code from outside the package is run.
```

storage
```
Saves the user's settings (which features agents may use, and the local port) and the recent activity list shown in the popup.
```

alarms
```
Wakes the service worker periodically to reconnect to the local MCP server when the user starts an agent session.
```

cookies
```
Lets the agent read the current site's cookies when debugging sign-in problems. Cookie values are hidden unless the user turns on "Secrets" in the popup.
```

Host permission (<all_urls>)
```
The user can ask an agent about whatever site they are working on, including localhost and staging servers, so the extension cannot know the sites in advance. A content script records console messages and network requests from page load, because they cannot be read after the fact. Nothing is read or sent unless the user's own agent asks for it through the local server.
```

**Are you using remote code?** No.

```
All code that runs is included in the package. The extension does not load or evaluate code from any server.
```

**Data usage:** tick
- Authentication information (cookies and headers, hidden unless the user allows it)
- Website content
- Web history (URLs and titles of open tabs)
- User activity (the page's network requests and console are recorded; agents can click and type)

Then tick all three certifications:
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:** https://github.com/harshsonidev/page-mcp-bridge/blob/main/PRIVACY.md (the text is in `PRIVACY.md`)

## Distribution tab

- Payments: free
- Visibility: **Unlisted** for the first release, Public once it is approved and tested
- Regions: all

## Test instructions tab (for the reviewer)

```
This extension needs a small local server that the AI agent starts. To test without an AI agent:

1. Install Node.js 18 or later.
2. Run: npx -y page-mcp-bridge-server
   It listens on 127.0.0.1:17333.
3. Open the extension popup. The status turns green "Connected" within a few seconds and the toolbar badge shows ON.
4. Open any website, for example https://example.com.
5. Reading works right away. To try page control, tick "Control pages" in the popup; Chrome then shows its "started debugging" bar while an agent acts.

The popup's "Recent agent activity" list shows each request. Untick "Control pages" to stop the agent acting; the debugger detaches immediately.
```
