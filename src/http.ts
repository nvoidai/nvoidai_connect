import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { AgentClient } from "./agent.js";
import type { Config } from "./config.js";
import { buildServer, INSTRUCTIONS, TOOLS, VERSION } from "./tools.js";

const sha = (s: string) => createHash("sha256").update(s).digest();
const keyOk = (given: string, keys: string[]) => { const g = sha(given); let ok = false; for (const key of keys) if (timingSafeEqual(g, sha(key))) ok = true; return ok; };
const rpcError = (res: express.Response, status: number, code: number, message: string) => res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Fixed one-minute windows per client IP, kept in memory (one process). Old windows are dropped as the clock moves. */
export function rateLimiter(limit: number) {
  let minute = 0, hits = new Map<string, number>();
  return (id: string) => { const m = Math.floor(Date.now() / 60_000); if (m !== minute) { minute = m; hits = new Map(); } const n = (hits.get(id) ?? 0) + 1; hits.set(id, n); return { allowed: n <= limit, remaining: Math.max(0, limit - n) }; };
}

export function createApp(cfg: Config, agent = new AgentClient(cfg)) {
  const app = express();
  app.disable("x-powered-by");
  if (cfg.trustProxy) app.set("trust proxy", /^\d+$/.test(cfg.trustProxy) ? Number(cfg.trustProxy) : cfg.trustProxy);
  const limit = rateLimiter(cfg.ratePerMinute);
  const base = (req: express.Request) => cfg.publicBaseUrl || `${req.protocol}://${req.get("host")}`;

  app.get("/health", (_req, res) => res.json({ ok: true, version: VERSION }));

  app.use("/mcp", (req, res, next) => {
    res.setHeader("access-control-allow-origin", "*"); // browser-based MCP clients; nothing here is specific to a visitor
    res.setHeader("access-control-allow-headers", "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-expose-headers", "mcp-session-id");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });
  app.get("/mcp/info", (req, res) => res.json({ name: "nvoid-jobs", version: VERSION, mcp: `${base(req)}/mcp`, transport: "streamable-http", authentication: cfg.mcpKeys.length ? "Authorization: Bearer <key>" : "none", tools: TOOLS, instructions: INSTRUCTIONS }));

  app.use("/mcp", (req, res, next) => {
    if (req.method === "GET" && !/text\/event-stream/.test(req.header("accept") ?? "")) return next(); // the landing page needs no key
    if (cfg.mcpKeys.length) {
      const given = /^Bearer\s+(.+)$/i.exec(req.header("authorization") ?? "")?.[1] ?? req.header("x-api-key");
      if (!given || !keyOk(given, cfg.mcpKeys)) return void res.status(401).json({ error: { code: "unauthorized", message: "this MCP server needs a key: Authorization: Bearer <key>" } });
    }
    const r = limit(req.ip ?? req.socket.remoteAddress ?? "anon");
    res.setHeader("x-ratelimit-limit", String(cfg.ratePerMinute)); res.setHeader("x-ratelimit-remaining", String(r.remaining));
    if (!r.allowed) return void rpcError(res, 429, -32000, "too many requests, slow down");
    next();
  });
  app.post("/mcp", express.json({ limit: "256kb" }), async (req, res) => {
    const server = buildServer(agent, cfg);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }); // stateless: nothing to remember between calls
    res.on("close", () => { void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (e) { console.error("mcp request failed:", e); if (!res.headersSent) rpcError(res, 500, -32603, "internal error"); }
  });
  // a person who opens the URL in a browser gets the instructions; an MCP client that asks for a stream is told there is none
  app.get("/mcp", (req, res) => {
    if (/text\/event-stream/.test(req.header("accept") ?? "")) return void rpcError(res, 405, -32000, "Method not allowed: this server answers POST /mcp");
    res.type("html").send(landing(`${base(req)}/mcp`));
  });
  app.delete("/mcp", (_req, res) => rpcError(res, 405, -32000, "Method not allowed: this server keeps no sessions"));
  app.get("/", (req, res) => res.type("html").send(landing(`${base(req)}/mcp`)));
  app.use((_req, res) => res.status(404).json({ error: { code: "not_found", message: "the MCP endpoint is POST /mcp" } }));
  return app;
}

function landing(url: string): string {
  const u = esc(url);
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nvoid Connect · Jobs MCP</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#14161a;--mut:#5b6472;--card:#f1f4f8}@media(prefers-color-scheme:dark){:root{--bg:#0f1318;--fg:#e8ebf0;--mut:#9aa3b2;--card:#1a2029}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,sans-serif}main{max-width:700px;margin:0 auto;padding:36px 20px}code{background:var(--card);padding:2px 7px;border-radius:6px;word-break:break-all}li,p{color:var(--mut)}li{margin:7px 0}h1,h2,b{color:var(--fg)}</style>
<main><h1>Nvoid Connect</h1><p><b>One connection. Every AI.</b> Search live job postings from Claude, ChatGPT or any MCP client. No account and no API key are needed to connect.</p>
<h2>Server URL</h2><p><code>${u}</code></p>
<h2>Connect</h2><ul><li><b>Claude:</b> Settings → Connectors → Add custom connector → paste the URL.</li><li><b>ChatGPT:</b> Settings → Connectors → Advanced → turn on Developer mode → add a connector with the URL.</li><li><b>Cursor / VS Code / other clients:</b> add an MCP server of type <i>streamable HTTP</i> with the URL.</li><li><b>Clients that only speak stdio:</b> <code>npx mcp-remote ${u}</code></li></ul>
<h2>Tools</h2><ul>${TOOLS.map((t) => `<li><code>${t}</code></li>`).join("")}</ul></main>`;
}
