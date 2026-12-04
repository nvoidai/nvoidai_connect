import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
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
  const base = (req: express.Request) => {
    const hostname = req.hostname.toLowerCase();
    const requestBase = `${req.protocol}://${req.get("host")}`;
    if (["localhost", "127.0.0.1", "::1"].includes(hostname)) return requestBase;
    return cfg.publicBaseUrl || requestBase;
  };

  app.get("/health", (_req, res) => res.json({ ok: true, version: VERSION }));
  app.use("/mcp/assets", express.static(resolve(process.cwd(), "public"), { etag: true, maxAge: "1d", index: false }));

  app.use("/mcp", (req, res, next) => {
    res.setHeader("access-control-allow-origin", "*"); // browser-based MCP clients; nothing here is specific to a visitor
    res.setHeader("access-control-allow-headers", "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-expose-headers", "mcp-session-id");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });
  app.get("/mcp/info", (req, res) => res.json({ name: "nvoidai-connect", title: "NvoidAI", version: VERSION, mcp: `${base(req)}/mcp`, transport: "streamable-http", authentication: cfg.mcpKeys.length ? "Authorization: Bearer <key>" : "none", tools: TOOLS, instructions: INSTRUCTIONS }));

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
    const server = buildServer(agent, { ...cfg, publicBaseUrl: base(req) });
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
  const logo = "/mcp/assets/logo.svg";
  const favicon = "/mcp/assets/favicon.ico?v=2";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#ffffff">
  <meta name="description" content="Connect NvoidAI to Claude, ChatGPT, Cursor and other AI assistants. Search live jobs and open original application links using one read-only MCP connection.">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="NvoidAI">
  <meta property="og:title" content="NvoidAI Connect — Find jobs with any AI">
  <meta property="og:description" content="One secure, read-only MCP connection for searching NvoidAI jobs from your AI assistant.">
  <link rel="icon" href="${favicon}" sizes="any">
  <link rel="icon" type="image/png" sizes="96x96" href="/mcp/assets/favicon-96x96.png?v=2">
  <link rel="apple-touch-icon" sizes="180x180" href="/mcp/assets/apple-touch-icon.png?v=2">
  <link rel="manifest" href="/mcp/assets/site.webmanifest">
  <title>NvoidAI Connect — Find jobs with any AI</title>
  <style>
    :root{color-scheme:light;--bg:#fff;--fg:#111827;--muted:#667085;--line:#e7eaf0;--soft:#f7f8fb;--brand:#315be8;--brand-dark:#2448c6;--green:#14804a;--shadow:0 18px 60px rgba(19,32,65,.08)}
    *{box-sizing:border-box}
    html{scroll-behavior:smooth}
    body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 Geist,Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
    a{color:inherit;text-decoration:none}
    button{font:inherit}
    .shell{width:min(1080px,calc(100% - 40px));margin:0 auto}
    .topbar{height:76px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between}
    .brand{display:flex;align-items:center;gap:11px;font-size:19px;font-weight:700;letter-spacing:-.65px}
    .brand img{width:34px;height:34px;object-fit:contain}
    .brand span span{color:var(--brand)}
    .top-actions{display:flex;align-items:center;gap:18px;color:var(--muted);font-size:13px;font-weight:600}
    .top-link:hover{color:var(--brand)}
    .status{display:inline-flex;align-items:center;gap:7px;border:1px solid #d9eee2;background:#f4fbf6;color:#167446;border-radius:999px;padding:6px 10px;font-size:11px;font-weight:700;letter-spacing:.04em}
    .dot{width:7px;height:7px;border-radius:50%;background:#20a05b;box-shadow:0 0 0 3px #dff4e7}
    .hero{padding:74px 0 56px;display:grid;grid-template-columns:1.12fr .88fr;gap:52px;align-items:center}
    .eyebrow{display:inline-flex;align-items:center;gap:8px;color:var(--brand);font-size:11px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}
    .eyebrow-mark{width:20px;height:2px;background:var(--brand);border-radius:9px}
    h1{font-size:clamp(38px,5vw,58px);line-height:1.06;letter-spacing:-2.9px;margin:18px 0 17px;font-weight:750;max-width:650px}
    h1 em{font-style:normal;color:var(--brand)}
    .lead{font-size:17px;color:var(--muted);max-width:560px;margin:0 0 26px;line-height:1.7}
    .endpoint{display:flex;align-items:center;gap:10px;background:#f8f9fc;border:1px solid var(--line);border-radius:13px;padding:9px 10px 9px 15px;max-width:520px}
    .endpoint-copy{flex:1;min-width:0;font:600 13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;color:#273247}
    .copy{border:0;border-radius:9px;background:var(--brand);color:#fff;font-size:12px;font-weight:700;padding:10px 14px;cursor:pointer;white-space:nowrap}
    .copy:hover{background:var(--brand-dark)}
    .copy:focus-visible,.top-link:focus-visible,.primary:focus-visible{outline:3px solid #b7c8ff;outline-offset:3px}
    .fine{font-size:12px;color:var(--muted);margin:10px 0 0}
    .hero-card{border:1px solid var(--line);border-radius:22px;background:linear-gradient(145deg,#fff 0%,#f8faff 100%);padding:24px;box-shadow:var(--shadow);position:relative;overflow:hidden}
    .hero-card:before{content:"";position:absolute;width:210px;height:210px;border-radius:50%;background:rgba(49,91,232,.06);right:-90px;top:-100px}
    .card-label{position:relative;font-size:11px;color:var(--muted);font-weight:800;letter-spacing:.1em;text-transform:uppercase}
    .flow{position:relative;display:grid;gap:12px;margin-top:22px}
    .flow-item{display:flex;align-items:center;gap:13px;border:1px solid var(--line);border-radius:13px;background:#fff;padding:13px}
    .flow-icon{display:grid;place-items:center;width:38px;height:38px;border-radius:11px;background:#eef2ff;color:var(--brand);font-size:13px;font-weight:800;flex:none}
    .flow-item strong{display:block;font-size:13px}
    .flow-item small{display:block;color:var(--muted);font-size:11px;margin-top:1px}
    .flow-arrow{text-align:center;color:#9aa4b5;font-size:16px;line-height:8px;margin:-5px 0}
    .section{padding:34px 0 64px}
    .section-head{display:flex;align-items:end;justify-content:space-between;gap:20px;margin-bottom:20px}
    h2{font-size:25px;line-height:1.2;letter-spacing:-.8px;margin:0;font-weight:750}
    .section-sub{color:var(--muted);margin:7px 0 0;font-size:13px}
    .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
    .client{border:1px solid var(--line);border-radius:15px;padding:18px;background:#fff;min-height:145px}
    .client-top{display:flex;align-items:center;gap:11px;margin-bottom:10px}
    .client-icon{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;background:var(--soft);font-size:12px;font-weight:800;color:#273247}
    .client strong{font-size:14px}
    .client p{margin:0;color:var(--muted);font-size:12px;line-height:1.55}
    .steps{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
    .step{border:1px solid var(--line);border-radius:15px;padding:18px;background:var(--soft)}
    .step-num{font-size:11px;color:var(--brand);font-weight:800;letter-spacing:.08em}
    .step strong{display:block;font-size:14px;margin:7px 0 4px}
    .step p{margin:0;color:var(--muted);font-size:12px}
    .tools{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
    .tool{border:1px solid var(--line);border-radius:11px;padding:13px 14px;background:#fff}
    .tool code{color:#2347bc;font-size:12px;font-weight:700}
    .tool p{font-size:11px;color:var(--muted);margin:4px 0 0}
    .notice{display:flex;align-items:flex-start;gap:12px;border:1px solid #dce7ff;background:#f7f9ff;border-radius:14px;padding:16px;margin-top:22px}
    .notice-icon{font-size:16px;color:var(--brand);font-weight:800}
    .notice strong{display:block;font-size:13px}
    .notice p{margin:3px 0 0;color:var(--muted);font-size:12px}
    footer{border-top:1px solid var(--line);padding:22px 0 30px;color:var(--muted);font-size:11px}
    .footer-inner{display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap}
    .footer-brand{font-weight:700;color:var(--fg)}
    @media(max-width:760px){.hero{grid-template-columns:1fr;gap:28px;padding:52px 0 40px}.grid,.steps{grid-template-columns:1fr}.tools{grid-template-columns:repeat(2,1fr)}.topbar{height:66px}.hero-card{max-width:520px}h1{letter-spacing:-1.8px}}
    @media(max-width:430px){.shell{width:min(100% - 28px,1080px)}.top-actions{gap:9px}.status{font-size:9px;padding:5px 8px}.top-link{display:none}.tools{grid-template-columns:1fr}.endpoint{align-items:stretch;flex-direction:column}.copy{width:100%}.section{padding-bottom:46px}}
    @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{animation:none!important;transition:none!important}}
  </style>
</head>
<body>
  <header class="shell topbar">
    <a class="brand" href="https://nvoidai.com/" aria-label="NvoidAI home">
      <img src="${logo}" alt="">
      <span>Nvoid<span>AI</span></span>
    </a>
    <div class="top-actions">
      <a class="top-link" href="#tools">MCP tools</a>
      <span class="status"><span class="dot"></span> PUBLIC MCP SERVER</span>
    </div>
  </header>
  <main class="shell">
    <section class="hero">
      <div>
        <div class="eyebrow"><span class="eyebrow-mark"></span> NVOIDAI CONNECT</div>
        <h1>Your next job.<br><em>Any AI assistant.</em></h1>
        <p class="lead">Connect NvoidAI to the AI assistant you already use. Search live job opportunities, compare matches and open original application links through one simple, read-only connection.</p>
        <div class="endpoint">
          <span class="endpoint-copy" id="endpoint">${u}</span>
          <button class="copy" id="copy-url" type="button">Copy URL</button>
        </div>
        <p class="fine" id="copy-status">No NvoidAI account or client-side API key required.</p>
      </div>
      <aside class="hero-card" aria-label="How NvoidAI Connect works">
        <div class="card-label">One connection · Job discovery everywhere</div>
        <div class="flow">
          <div class="flow-item"><span class="flow-icon">AI</span><span><strong>Your AI assistant</strong><small>Claude, ChatGPT, Cursor and more</small></span></div>
          <div class="flow-arrow" aria-hidden="true">↓</div>
          <div class="flow-item"><span class="flow-icon">N</span><span><strong>NvoidAI Connect</strong><small>Secure, read-only MCP tools</small></span></div>
          <div class="flow-arrow" aria-hidden="true">↓</div>
          <div class="flow-item"><span class="flow-icon">Jobs</span><span><strong>NvoidAI job index</strong><small>Search, details and recommendations</small></span></div>
        </div>
      </aside>
    </section>

    <section class="section" aria-labelledby="clients-title">
      <div class="section-head"><div><h2 id="clients-title">Works with your AI tools</h2><p class="section-sub">Use the same MCP endpoint wherever remote Streamable HTTP servers are supported.</p></div></div>
      <div class="grid">
        <article class="client"><div class="client-top"><span class="client-icon">C</span><strong>Claude</strong></div><p>Add a custom connector in Claude settings and enter the NvoidAI MCP URL.</p></article>
        <article class="client"><div class="client-top"><span class="client-icon">GPT</span><strong>ChatGPT</strong></div><p>Add a remote MCP app or connector in a workspace that supports developer-mode MCP connections.</p></article>
        <article class="client"><div class="client-top"><span class="client-icon">⌘</span><strong>Cursor &amp; others</strong></div><p>Choose Streamable HTTP as the transport and use the same endpoint URL.</p></article>
      </div>
    </section>

    <section class="section" aria-labelledby="steps-title">
      <div class="section-head"><div><h2 id="steps-title">Connect in three steps</h2><p class="section-sub">No account setup. No browser extension. No API key to share.</p></div></div>
      <div class="steps">
        <article class="step"><span class="step-num">01 / COPY</span><strong>Copy the MCP URL</strong><p>Use the endpoint shown above: ${u}</p></article>
        <article class="step"><span class="step-num">02 / CONNECT</span><strong>Add a remote MCP server</strong><p>Open your AI assistant's connector settings and paste the URL.</p></article>
        <article class="step"><span class="step-num">03 / SEARCH</span><strong>Ask for jobs</strong><p>Try “Find Java developer jobs in Pune paying 10–20 LPA.”</p></article>
      </div>
    </section>

    <section class="section" id="tools" aria-labelledby="tools-title">
      <div class="section-head"><div><h2 id="tools-title">NvoidAI job tools</h2><p class="section-sub">Current tools exposed by this MCP server.</p></div></div>
      <div class="tools">
        <article class="tool"><code>search_jobs</code><p>Search by role, location, country, salary, job type and company.</p></article>
        <article class="tool"><code>get_job</code><p>Get a full job description and its application link.</p></article>
        <article class="tool"><code>recommend_jobs</code><p>Rank jobs against a candidate's preferences.</p></article>
        <article class="tool"><code>coverage</code><p>Check countries with indexed jobs and current counts.</p></article>
        <article class="tool"><code>search</code><p>Search jobs using a free-text query.</p></article>
        <article class="tool"><code>fetch</code><p>Fetch a job by the identifier returned from search.</p></article>
      </div>
      <div class="notice"><span class="notice-icon" aria-hidden="true">✓</span><div><strong>Read-only by design</strong><p>NvoidAI Connect can discover jobs and return original apply links. It never submits applications or changes candidate or employer data.</p></div></div>
    </section>
  </main>
  <footer><div class="shell footer-inner"><span class="footer-brand">NvoidAI Connect</span><span>Job discovery, wherever you use AI.</span><span>© ${new Date().getFullYear()} NvoidAI</span></div></footer>
  <script>
    (function(){
      var button=document.getElementById("copy-url");
      var status=document.getElementById("copy-status");
      var endpoint=document.getElementById("endpoint");
      if(!button||!status||!endpoint)return;
      button.addEventListener("click",async function(){
        try{
          await navigator.clipboard.writeText(endpoint.textContent||"");
          button.textContent="Copied";
          status.textContent="MCP URL copied to clipboard.";
          window.setTimeout(function(){button.textContent="Copy URL";},1800);
        }catch(error){
          status.textContent="Select and copy the MCP URL shown above.";
        }
      });
    })();
  </script>
</body>
</html>`;
}
