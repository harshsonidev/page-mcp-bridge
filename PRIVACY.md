# Page MCP Bridge privacy policy

Last updated: November 27, 2026

Page MCP Bridge is a Chrome extension that lets an AI coding agent running on
your own computer inspect, and with your permission control, the browser tab
you are working in.

## What the extension accesses

When an AI agent you have connected asks for it, the extension can read the
following from your open tabs:

- Page content: structure, visible text and screenshots
- Console messages and network requests made by the page
- Page storage (localStorage, sessionStorage, IndexedDB) and cookies
- The URLs and titles of your open tabs

Storage access and screenshots can each be turned off in the extension popup.
Cookie values and Authorization, Cookie and API key headers are hidden unless
you turn on "Secrets". The contents of password fields are never returned.

## Where the data goes

The extension sends this data only to the Page MCP Bridge server running on
your own computer, at 127.0.0.1. That server passes it to the AI agent you
started, such as Claude Code or Cursor, and the agent may send it to its AI
provider as part of your conversation. That provider's privacy policy applies
to what it receives.

The developer of Page MCP Bridge does not receive, collect, store, sell or
share any of your data. The extension has no analytics, tracking or remote
servers.

## What is stored

The extension stores your settings and a short list of recent agent requests
(tool name, site and time) in Chrome's extension storage on your computer.
The activity list is cleared when the browser closes, and you can clear it at
any time from the popup.

## Contact

Questions and problems: https://github.com/harshsonidev/page-mcp-bridge/issues
