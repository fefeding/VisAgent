# VisAgent VSCode extension

Add a local VisAgent app agent to VSCode-family AI chats (VSCode, CodeBuddy, Cursor, Trae, Windsurf, Kiro/Qoder, Cline, Continue) through a temporary MCP reference.

Commands:

- `VisAgent: Add App Agent to AI Chat` — pick an enabled VisAgent app, bind it to the temporary MCP bridge, and prefill the host chat with `[channel]/[mcp]/[bridge]/[tools]/[valid]` context.
- `VisAgent: Detach App Agent from AI Chat` — unbind the app so the reference stops working.
- `VisAgent: Open Dashboard` — open the local VisAgent UI.

Settings:

- `visagent.port` (default `8787`)
- `visagent.dataDir` (default `~/.visagent` or `VISAGENT_DATA_DIR`)

The generated `[mcp]` entry is carried by the chat reference only. The extension never writes or modifies any MCP configuration file.

Build:

```sh
pnpm --dir packages/vscode compile
pnpm --dir packages/vscode test
```
