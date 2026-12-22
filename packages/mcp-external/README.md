# @paperclipai/mcp-external

External multi-tenant Paperclip MCP server (streamable-HTTP). Replaces the Python
`paperclip-mcp` fork. Exposes snake_case Paperclip tools and forwards each
request's inbound `Authorization: Bearer pcp_*` to the Paperclip REST API, so the
server acts **as the calling user** (multi-tenant). Falls back to a baked
`PAPERCLIP_API_KEY` only when no inbound bearer is present.

> Status: TOOL PARITY COMPLETE. Full external surface (25 tools): get_agent +
> issues/projects/goals CRUD (wave 1) + agents (list_agents,
> invoke_agent_heartbeat), approvals (list_approvals, approve, reject,
> request_approval_revision), and monitoring (get_dashboard, get_cost_summary,
> list_activity). Next: cutover (deploy behind the nginx/CLI-auth, diff live
> Python tools/list, flip the route) then retire the Python fork.

> `checkout_issue` picks the agent server-side (the assignee, else the company's
> sole agent). `release_issue` with a user bearer always unassigns.

## Run

    PAPERCLIP_API_URL=http://localhost:3100 MCP_HOST=0.0.0.0 MCP_PORT=9011 \
      node dist/http.js
    # POST/GET/DELETE http://<host>:9011/mcp  (Mcp-Session-Id stateful)

## Env

| Var | Required | Notes |
|---|---|---|
| `PAPERCLIP_API_URL` | yes | `/api` appended if absent |
| `PAPERCLIP_API_KEY` | no | baked fallback bearer (stdio / unauthenticated only) |
| `PAPERCLIP_COMPANY_ID` | no | default company for company-scoped tools |
| `MCP_HOST` / `MCP_PORT` | no | default `127.0.0.1:9011` |

## Auth model

Per request: inbound `Authorization` (verbatim) > `Bearer ${PAPERCLIP_API_KEY}` >
error. Mirrors the Python server's `_headers` precedence, minus its baked session-token (Cookie) tier. The bearer is carried
through an `AsyncLocalStorage` (`auth-context.ts`) so concurrent sessions never
cross identities.
