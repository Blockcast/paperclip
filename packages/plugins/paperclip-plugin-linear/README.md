# paperclip-plugin-linear

Paperclip plugin for bidirectional Linear issue sync. Built by [Lucitra](https://lucitra.ai) for use with our [Paperclip fork](https://github.com/lucitra/paperclip).

> **Note:** This plugin provides agent-side tools (search, create, link). The server-side Linear integration (OAuth, import, webhooks, project sync) lives in the [Paperclip fork](https://github.com/lucitra/paperclip) at `server/src/routes/linear-auth.ts`. Both work together — the plugin handles per-issue linking while the server handles org-wide sync.

## Related

- [lucitra/paperclip](https://github.com/lucitra/paperclip) — Paperclip fork with Linear OAuth, import, webhook sync
- [lucitra/paperclip-plugin-chat](https://github.com/lucitra/paperclip-plugin-chat) — Chat interface plugin
- [@lucitra/paperclip-plugin-linear on npm](https://www.npmjs.com/package/@lucitra/paperclip-plugin-linear)

## Features

- **Link issues** — Connect Paperclip issues to Linear issues for bidirectional sync
- **Status sync** — Status changes propagate both directions (configurable: bidirectional, linear-to-paperclip, or paperclip-to-linear)
- **Comment bridging** — Comments sync between linked issues (opt-in)
- **Agent tools** — Agents can search, create, link, and unlink Linear issues
- **Webhook support** — Real-time updates from Linear via webhooks
- **Issue detail tab** — See linked Linear issue info directly in Paperclip UI

## Installation

```bash
# In your Paperclip instance
npx paperclipai plugin install paperclip-plugin-linear
```

## Configuration

In Paperclip Settings → Plugins → Linear Issue Sync:

1. Create a secret with your Linear API key (Settings → Secrets)
2. Set `linearTokenRef` to the secret's UUID
3. Set `teamId` to your Linear team ID
4. Optionally enable comment sync and choose sync direction

The Linear connection is shared by the whole instance. The first company to connect, pick a team or run an import owns it, and only that company's board users can reconnect, change the team, run the bulk import or disconnect. Other companies cannot use it: their actions and agent tools are refused. A company that takes its issue identifiers from Linear can still use its own workspace for new issues by setting both `linearTokenRef` and `teamId` in its own settings. If an unowned connection already stores a team, the first company to claim it moves its new identifiers to that team. Until a company owns it, board users can read the status and list teams to set it up. Disconnecting releases it. If that company can no longer act, an instance admin can release the connection by calling the `oauth-disconnect` action without a `companyId`. An admin release does not revoke a `linearTokenRef` token; revoke it in Linear or remove it from that company's plugin config.

**Upgrading:** an install set up only through `linearTokenRef` and `teamId` may have no owner recorded. Its agent tools and sync actions are refused, and the issue tab shows no links, until a board user chooses the team or runs **Import issues** on the plugin settings page.

## Agent Tools

| Tool | Description |
|------|-------------|
| `search-linear-issues` | Search Linear issues by query |
| `create-linear-issue` | Create a new issue in Linear |
| `link-linear-issue` | Link a Linear issue to a Paperclip issue |
| `unlink-linear-issue` | Remove the sync link |

## Development

```bash
pnpm install
pnpm build      # Build TypeScript
pnpm typecheck  # Type check without emitting
pnpm dev        # Watch mode
```

## License

MIT
