# page-mcp-bridge-server

The MCP server for [Page MCP Bridge](https://github.com/harshsonidev/page-mcp-bridge),
a Chrome extension that lets AI coding agents (Claude Code, Cursor, any MCP
client) inspect and control the Chrome tab you are working in: DOM, console,
network, storage, screenshots, clicks and typing.

It talks to your agent over stdio and to the extension over WebSocket on
`127.0.0.1:17333`. It accepts connections only from Chrome extensions, never
from web pages.

## Setup

1. Install the Page MCP Bridge extension in Chrome.
2. Add the server to your agent (Node.js 18 or later):

   Claude Code:

   ```bash
   claude mcp add --scope user page-bridge -- npx -y page-mcp-bridge-server
   ```

   Cursor (`~/.cursor/mcp.json`):

   ```json
   {
     "mcpServers": {
       "page-bridge": { "command": "npx", "args": ["-y", "page-mcp-bridge-server"] }
     }
   }
   ```

3. Start your agent. The extension badge shows **ON** when it is connected.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAGE_MCP_PORT` | `17333` | WebSocket port. Change the port in the extension popup to match. |
| `PAGE_MCP_EXTENSION_ID` | unset | Accept only this extension ID (shown in the popup). |

See the [full documentation](https://github.com/harshsonidev/page-mcp-bridge#readme)
for the tools and privacy details.
