# NvoidAI Connect

**Job discovery from the AI assistant you already use.**

NvoidAI Connect is a read-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server. It lets compatible AI assistants search the NvoidAI job index, retrieve job details and return tracked links to NvoidAI job pages. The assistant remains the conversation interface; NvoidAI is the destination for job details.

**Remote MCP endpoint:** `https://nvoidai.com/mcp`  
**Transport:** Streamable HTTP  
**Server identity:** `nvoidai-connect` (`NvoidAI`)

## How it works

1. You ask your AI assistant to find jobs using a role, location, country, salary range or other preferences.
2. The assistant calls the matching NvoidAI Connect tool using MCP.
3. NvoidAI Connect sends a server-to-server request to the NvoidAI job service and returns structured results.
4. Each result links to its NvoidAI job detail page. Candidates review the details on NvoidAI and continue using the employer application action available there.

MCP is an open protocol for connecting AI applications to external tools. This server uses Streamable HTTP, so the client must support remote MCP connections over that transport.

## Connect

| Client | How |
|---|---|
| **Claude** | Add a remote MCP connector/server in the supported connector settings and paste the endpoint. |
| **ChatGPT** | Add a remote MCP app/connector using the workspace settings and capabilities available to your account. |
| **Cursor, VS Code and other clients** | Add an MCP server with the *Streamable HTTP* transport and the endpoint. |
| **Clients that only speak stdio** | `npx mcp-remote https://nvoidai.com/mcp` |
| **Run it locally** | Use `npm run stdio` with `AGENT_API_KEY` set in the local environment |

Claude and ChatGPT need a publicly reachable HTTPS endpoint. The Nvoid agent API key stays on this server; MCP clients never receive it.

## Tools

All six tools are read-only. This server can search and retrieve job information; it cannot apply for jobs or modify NvoidAI data. The MCP server identity, job provider and source label are all **NvoidAI**; underlying job-feed and ATS names are not presented as the provider.

| Tool | What it does |
|---|---|
| `search_jobs` | Structured job search by role, city/state, country, employment type, salary and company |
| `get_job` | Full description and details for one job id |
| `recommend_jobs` | Ranks jobs against a person's role, location, pay and notice-period preferences |
| `coverage` | Lists the countries that currently have indexed jobs and their counts |
| `search` | Free-text search for clients such as ChatGPT that expect a `search` tool |
| `fetch` | Fetches one job by the id returned from `search` |

Use `coverage` to check current countries instead of assuming a market is available. Use separate role and location filters in `search_jobs` whenever possible. Salary filters are annual pay in the country's currency; for India, `10-20` means 10 to 20 lakh per year.

Example request: “Find Java developer jobs in Pune paying 10–20 LPA. Show salary, experience, skills and the NvoidAI job-page links.”

Every job result sends users to NvoidAI first. The primary `url` and `applyUrl` open the canonical job detail page (`https://nvoidai.com/job/...`) with `utm_source=nvoidai_mcp`, `utm_medium=referral`, `utm_campaign=ai_job_discovery` and a job-specific `utm_content`. Each search also returns a country-specific `searchUrl` such as `https://nvoidai.com/en-in/jobs` or `https://nvoidai.com/en-us/jobs`, preserving the actual site filters (`q`, `location`, `company`, `jobType`, `salary`) and adding the same campaign attribution. The MCP payload does not expose direct employer URLs as result links. Users open the NvoidAI job page first, where the employer application action is available. Listings can close or change at their original source, so candidates should verify availability before applying.

## Security and operating boundaries

- All six exposed tools are read-only: they search and retrieve job information; they do not apply for jobs or modify candidate, employer or job records.
- The `AGENT_API_KEY` is used only by the MCP server when it calls the upstream agent API. It is not returned to the AI client or included in the landing page.
- `MCP_KEYS` can optionally require a bearer key for incoming MCP requests. When enabled, provide the MCP access key to the client using its supported authorization settings.
- The public deployment should be served over HTTPS. Keep `.env` private and never place server credentials in frontend code, a public example file or an AI-client prompt.
- A job result link opens NvoidAI first. The MCP response does not give the assistant a direct external ATS/application URL; candidates continue from the NvoidAI job detail page.

The landing page at `/mcp` explains the connection, setup steps, available tools, request flow and security boundaries. `/mcp/info` returns machine-readable server information; `/health` is intended for service health checks.

## How job search works

The MCP server calls the Nvoid agent API from the server side:

```
AI client → https://nvoidai.com/mcp → NvoidAI Connect → https://agent.nvoidai.com/agent/crawl
                                                        /agent/crawl/jobs/{id}
                                                        /agent/recommend
                                                        /agent/stats
```

The server sends `AGENT_API_KEY` only to the agent API using the `x-api-key` request header. It does not return that key to clients. Search results are cached briefly; recommendations are not cached.

A free-text search passes the query to the agent's job-title search. For the most precise result, MCP clients should use `search_jobs` with a role in `jobTitle`, a city or state in `location`, and a country in `country`.

## Configuration

Create or preserve a server-side `.env` file in the application directory. The tracked `.env.example` is a template only; put the real agent key in the server's private `.env` or process environment.

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_BASE_URL` | `https://agent.nvoidai.com` | Nvoid agent API |
| `AGENT_API_KEY` | required | Server-side API key for the agent |
| `PUBLIC_BASE_URL` | `https://nvoidai.com` | Public site base; the MCP path is appended |
| `PORT` / `HOST` | `3200` / `0.0.0.0` | Listener |
| `MCP_KEYS` | empty = public | Optional comma-separated keys to make the MCP endpoint private |
| `RATE_PER_MINUTE` | `60` | Per-client request limit |
| `MAX_SIZE` / `MAX_PAGE` | `25` / `40` | Maximum page size and page index |
| `CACHE_SECONDS` | `30` | Search cache duration |
| `REQUEST_TIMEOUT_MS` | `15000` | Agent API request timeout |
| `TRUST_PROXY` | `1` behind Nginx | Enables correct client-IP handling behind the reverse proxy |

Never publish a real `.env` file or API key. If a real key was committed to a public repository, rotate it at the agent API; deleting the file in a later commit does not remove it from earlier Git history.

## Run locally first

Use Node.js 20.12 or newer. Keep your existing `.env` file in the project root; `src/config.ts` loads it automatically. Do not paste the agent API key into an AI client or the browser.

```bash
node --version
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

Open `http://localhost:3200/mcp` in a browser. The local landing page detects localhost and shows the local MCP URL even when your `.env` contains the production public URL. Verify `http://localhost:3200/health` and `http://localhost:3200/mcp/info`. Connect a local MCP client to `http://localhost:3200/mcp` and call `coverage`, then `search_jobs` with `jobTitle: "java developer"`, `location: "Pune"`, `country: "IN"` and `size: 3`. Stop the dev server with Ctrl+C. Local stdio clients can use `npm run stdio`.

The HTTP server listens on port 3200 and exposes `/mcp`, `/mcp/info`, `/mcp/assets/*` and `/health`.

## Deploy on nvoidai.com

Run the MCP process on the same VPS as the NvoidAI reverse proxy, listening only on localhost. With the current PM2 configuration:

```bash
cd /opt/nvoidai/connect
npm ci
npm run typecheck
npm test
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

Keep the actual `.env` in that application directory. The PM2 configuration sets the public base URL to `https://nvoidai.com` and trusts the local Nginx proxy.

Add these locations **inside the existing HTTPS server block for nvoidai.com**, before the general frontend `location /` rule. The proxy target intentionally has no trailing path component so Nginx preserves `/mcp` and `/mcp/info`:

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:3200;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 90s;
}

location ^~ /mcp/ {
    proxy_pass http://127.0.0.1:3200;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 90s;
}
```

Then validate the Nginx config and reload it using your normal deployment process. These routes must take precedence over the Next.js catch-all so requests for `/mcp` reach port 3200 rather than port 3003.

## Verify after deployment

```bash
curl -i https://nvoidai.com/mcp
curl -fsS https://nvoidai.com/mcp/info
curl -fsS http://127.0.0.1:3200/health
```

The first command should return the human-readable connection page, the second should list the MCP tools, and the health endpoint should return `{"ok":true,...}`.

To test job search with an MCP client, call `search_jobs` with `jobTitle: "java developer"`, `location: "Pune"`, `country: "IN"` and `size: 3`. If the connection works but no jobs are returned, check the agent API key, agent API health, country coverage and the agent API's current filters.

For the MCP protocol inspector, run `npx @modelcontextprotocol/inspector` and connect to `https://nvoidai.com/mcp`.

## Docker

```bash
docker compose up -d --build
```

Docker Compose binds port 3200 to localhost so the public Nginx proxy remains the only network entry point.
