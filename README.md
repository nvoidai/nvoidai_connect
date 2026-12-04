# Nvoid Connect

**One connection. Every AI. Unlimited possibilities.**

A public [MCP](https://modelcontextprotocol.io) server that lets Claude, ChatGPT, Cursor and any other MCP client search Nvoid's live job index: titles, cities, states, salary, job type, company. People connect by pasting one URL. **They need no account and no API key.**

```
Claude / ChatGPT / any MCP client ──► Nvoid Connect (this server, public, read-only) ──► Nvoid agent API (/agent/crawl ...)
        no key needed                       holds the agent API key itself               jobs live in Redis
```

## Connect

Server URL: `https://<your-connect-host>/mcp`  (the landing page at that address shows the same steps with your URL filled in)

| Client | How |
|---|---|
| **Claude** (web, desktop, mobile) | Settings → Connectors → Add custom connector → paste the URL |
| **ChatGPT** | Settings → Connectors → Advanced → Developer mode → add a connector with the URL |
| **Cursor, VS Code, other clients** | add an MCP server of type *streamable HTTP* with the URL |
| **Clients that only speak stdio** | `npx mcp-remote https://<your-connect-host>/mcp` |
| **Run it locally** (Claude Desktop config) | `{"mcpServers":{"nvoid-jobs":{"command":"npx","args":["tsx","/path/to/nvoidai_connect/src/stdio.ts"],"env":{"AGENT_API_KEY":"…"}}}}` |

Claude and ChatGPT reach custom connectors from the internet, so the server must be served over **HTTPS on a public address** (see *Deploy*).

## Tools

All tools are **read-only**: this connector can look jobs up, it can never apply, write or change anything.

| Tool | What it does | Filters |
|---|---|---|
| `search_jobs` | search live jobs, newest first | `jobTitle` `location` `country` `jobType` `salary` `companyName` `page` `size` — the same as `GET /agent/crawl` |
| `get_job` | full description of one job | `id` |
| `recommend_jobs` | rank jobs for a person's wishes, with the reasons | `jobTitle` `location` `country` `jobType` `salary` `noticePeriod` `page` `size` — the same as `GET /agent/recommend` |
| `coverage` | countries covered and how many jobs each holds | – |
| `search`, `fetch` | the two tools ChatGPT connectors / deep research look for (free-text query, then fetch by id) | `query` / `id` |

`salary` is **annual**, in the currency of the country (`100000-150000`, `120k+`); for India lakh per year: `10-20` = 10 to 20 LPA. A place inside the title (`"data analyst in pune"`) is understood.

Try: *"Find java developer jobs in Pune paying 10-20 LPA and show me the apply links."* · *"Remote React jobs posted this week."* · *"Which countries do you cover?"*

## How it stays safe while being public

- **No key for people, one key for the server.** `AGENT_API_KEY` lives only in this server's environment. It is never sent to a client, never in a response, and a failing agent returns a generic message (tested).
- **Read-only tools**, flagged with `readOnlyHint` so clients can skip confirmation prompts.
- **Not a bulk export.** `size` ≤ 25 and `page` ≤ 40 by default (1,000 jobs per query), a per-IP rate limit (60 requests a minute) and a 30 second cache. Tune with `MAX_SIZE`, `MAX_PAGE`, `RATE_PER_MINUTE`, `CACHE_SECONDS`.
- **Want it private?** Set `MCP_KEYS` and clients must send `Authorization: Bearer <key>`.
- Stateless: no sessions, no cookies, no user data stored.

## Configuration

Copy `.env.example` to `.env` (git ignores it). Only `AGENT_API_KEY` is required.

| Variable | Default | |
|---|---|---|
| `AGENT_BASE_URL` | `https://agent.nvoidai.com` | the Nvoid agent API |
| `AGENT_API_KEY` | – | key for that API (an `API_KEY` of the agent) |
| `PUBLIC_BASE_URL` | from the request | public address shown on the landing page |
| `PORT` / `HOST` | `3200` / `0.0.0.0` | |
| `MCP_KEYS` | empty = public | comma separated keys to make `/mcp` private |
| `RATE_PER_MINUTE` | `60` | per client IP |
| `MAX_SIZE` / `MAX_PAGE` | `25` / `40` | caps |
| `CACHE_SECONDS` | `30` | identical searches are answered from memory |
| `TRUST_PROXY` | – | set `1` behind nginx so the real client IP is rate limited |

## Run

```bash
npm install
cp .env.example .env        # set AGENT_API_KEY
npm run dev                 # http://localhost:3200/mcp
npm test                    # 12 checks against a mock agent API
npm run build && npm start  # production
npm run stdio               # stdio transport for local clients
```

## Deploy

Docker: `docker compose up -d --build` (reads `.env`). pm2: `npm ci && npm run build && pm2 start ecosystem.config.cjs`.
Put it behind HTTPS, for example nginx on `connect.nvoidai.com`:

```nginx
server {
  server_name connect.nvoidai.com;
  location / { proxy_pass http://127.0.0.1:3200; proxy_set_header Host $host; proxy_set_header X-Forwarded-For $remote_addr; proxy_buffering off; }
  # certificates: certbot --nginx -d connect.nvoidai.com
}
```

## Check it works

```bash
curl -s https://<host>/health
curl -s https://<host>/mcp/info
curl -s https://<host>/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_jobs","arguments":{"jobTitle":"java developer","location":"Pune","size":3}}}'
```
Or point the official inspector at it: `npx @modelcontextprotocol/inspector`.

## Files

`src/tools.ts` the tools · `src/agent.ts` the agent API client (key, cache, error mapping) · `src/http.ts` the HTTP server (`/mcp`, landing page, rate limit, optional keys) · `src/stdio.ts` stdio transport · `src/config.ts` settings · `test/mcp.test.ts` the tests.
