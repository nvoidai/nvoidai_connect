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
  const favicon = "/mcp/assets/favicon.ico?v=3";
  return \`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#ffffff">
  <meta name="description" content="Connect Claude, ChatGPT, Cursor and other MCP-compatible assistants to NvoidAI. Search jobs, compare matches and continue on NvoidAI with one Streamable HTTP connection.">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="NvoidAI">
  <meta property="og:title" content="NvoidAI Connect — Job discovery in your AI assistant">
  <meta property="og:description" content="One read-only MCP connection to search NvoidAI jobs from the AI assistant you already use.">
  <link rel="canonical" href="https://nvoidai.com/mcp">
  <link rel="icon" href="\${favicon}" sizes="any">
  <link rel="icon" type="image/png" sizes="96x96" href="/mcp/assets/favicon-96x96.png?v=3">
  <link rel="apple-touch-icon" sizes="180x180" href="/mcp/assets/apple-touch-icon.png?v=3">
  <link rel="manifest" href="/mcp/assets/site.webmanifest">
  <title>NvoidAI Connect — Job discovery in your AI assistant</title>
  <style>
    :root{color-scheme:light;--bg:#fff;--ink:#111827;--muted:#667085;--subtle:#98a2b3;--line:#e6eaf0;--surface:#f8f9fc;--surface-blue:#f4f7ff;--brand:#315be8;--brand-dark:#2448c6;--green:#16804a;--green-bg:#effaf3;--shadow:0 24px 70px rgba(17,24,39,.08);--radius:20px}
    *{box-sizing:border-box}
    html{scroll-behavior:smooth;scroll-padding-top:88px}
    body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.65 Geist,Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
    a{color:inherit;text-decoration:none}
    button{font:inherit}
    button:focus-visible,a:focus-visible{outline:3px solid rgba(49,91,232,.35);outline-offset:3px}
    .shell{width:min(1120px,calc(100% - 48px));margin:0 auto}
    .topbar{height:78px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line)}
    .brand{display:inline-flex;align-items:center;gap:10px;min-width:0}
    .brand img{width:34px;height:34px;object-fit:contain}
    .wordmark{font-size:19px;font-weight:750;letter-spacing:-.7px;white-space:nowrap}
    .wordmark-ai{color:var(--brand)}
    .brand-divider{height:20px;width:1px;background:var(--line);margin:0 4px}
    .brand-product{font-size:11px;font-weight:750;letter-spacing:.12em;color:#667085}
    .nav{display:flex;align-items:center;gap:26px;color:#475467;font-size:13px;font-weight:650}
    .nav a:hover{color:var(--brand)}
    .nav .nav-cta{padding:9px 14px;border:1px solid var(--line);border-radius:10px;color:var(--ink);background:#fff}
    .nav .nav-cta:hover{border-color:#c8d3f5;background:var(--surface-blue);color:var(--brand)}
    .hero{padding:82px 0 76px;display:grid;grid-template-columns:minmax(0,1.12fr) minmax(340px,.88fr);gap:64px;align-items:center}
    .eyebrow{display:inline-flex;align-items:center;gap:9px;color:var(--brand);font-size:11px;font-weight:800;letter-spacing:.13em;text-transform:uppercase}
    .eyebrow-mark{width:22px;height:2px;border-radius:9px;background:var(--brand)}
    h1{font-size:clamp(42px,5.7vw,66px);line-height:1.04;letter-spacing:-3.6px;margin:20px 0 20px;font-weight:760;max-width:650px}
    h1 span{color:var(--brand)}
    .lead{font-size:17px;line-height:1.75;color:#596579;max-width:590px;margin:0 0 30px}
    .endpoint-label{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:9px;color:#667085;font-size:10px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}
    .endpoint-label span:last-child{color:var(--green);letter-spacing:.04em}
    .endpoint{display:flex;align-items:center;gap:12px;background:#fff;border:1px solid #dce2ec;border-radius:14px;padding:10px 10px 10px 16px;max-width:570px;box-shadow:0 5px 18px rgba(16,24,40,.035)}
    .endpoint-value{flex:1;min-width:0;color:#243047;font:600 13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
    .copy{border:0;border-radius:10px;background:var(--brand);color:#fff;font-size:12px;font-weight:750;padding:11px 15px;cursor:pointer;white-space:nowrap;transition:background .15s,transform .15s}
    .copy:hover{background:var(--brand-dark);transform:translateY(-1px)}
    .endpoint-note{display:flex;align-items:center;gap:8px;margin:11px 0 0;color:#667085;font-size:11px}
    .endpoint-note svg{flex:none;color:var(--green)}
    .hero-links{display:flex;align-items:center;gap:18px;margin-top:22px;font-size:12px;font-weight:700}
    .hero-links a{color:#475467}
    .hero-links a:hover{color:var(--brand)}
    .hero-links .text-arrow{color:var(--brand)}
    .visual{position:relative;border:1px solid #e4e9f2;border-radius:24px;background:linear-gradient(145deg,#fff 0%,#f7f9ff 100%);padding:26px;box-shadow:var(--shadow);overflow:hidden}
    .visual:before{content:"";position:absolute;width:280px;height:280px;border-radius:50%;background:rgba(49,91,232,.055);right:-132px;top:-145px}
    .visual-top{position:relative;display:flex;justify-content:space-between;align-items:center;gap:12px}
    .visual-label{font-size:10px;font-weight:800;letter-spacing:.12em;color:#667085;text-transform:uppercase}
    .visual-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid #d5efdf;border-radius:999px;padding:5px 9px;color:#167446;background:var(--green-bg);font-size:10px;font-weight:750}
    .visual-chip i{width:6px;height:6px;border-radius:50%;background:#1b9a55}
    .flow{position:relative;display:grid;gap:0;margin-top:25px}
    .flow-step{display:flex;align-items:center;gap:14px;border:1px solid #e7ebf2;background:#fff;border-radius:14px;padding:14px 15px;box-shadow:0 3px 10px rgba(16,24,40,.025)}
    .flow-icon{width:40px;height:40px;display:grid;place-items:center;flex:none;border-radius:11px;background:#eef2ff;color:var(--brand);font-size:12px;font-weight:850;letter-spacing:-.03em}
    .flow-copy strong{display:block;font-size:13px;font-weight:750;line-height:1.35}
    .flow-copy small{display:block;margin-top:3px;color:#667085;font-size:11px;line-height:1.45}
    .flow-connector{height:24px;width:1px;background:#cbd5e1;margin-left:34px;position:relative}
    .flow-connector:after{content:"";position:absolute;bottom:0;left:-3px;width:6px;height:6px;border-right:1px solid #94a3b8;border-bottom:1px solid #94a3b8;transform:rotate(45deg)}
    .visual-foot{position:relative;margin-top:17px;padding-top:15px;border-top:1px solid #e8ecf2;color:#667085;font-size:11px}
    .trust-row{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;padding:0 0 70px}
    .trust-item{display:flex;align-items:flex-start;gap:12px;padding:17px;border:1px solid var(--line);border-radius:14px;background:#fff}
    .trust-icon{display:grid;place-items:center;flex:none;width:34px;height:34px;border-radius:10px;background:var(--surface-blue);color:var(--brand)}
    .trust-item strong{display:block;font-size:12px;font-weight:750}
    .trust-item p{margin:3px 0 0;color:#667085;font-size:11px;line-height:1.5}
    .section{padding:70px 0;border-top:1px solid var(--line)}
    .section-heading{max-width:680px;margin-bottom:28px}
    .section-kicker{color:var(--brand);font-size:10px;font-weight:850;letter-spacing:.14em;text-transform:uppercase}
    h2{font-size:clamp(26px,3.2vw,36px);line-height:1.18;letter-spacing:-1.3px;margin:10px 0 10px;font-weight:760}
    .section-intro{font-size:14px;line-height:1.75;color:#667085;margin:0;max-width:640px}
    .connect-layout{display:grid;grid-template-columns:1fr .82fr;gap:18px;align-items:stretch}
    .connect-panel{border:1px solid var(--line);border-radius:18px;background:#fff;padding:24px}
    .steps{display:grid;gap:21px}
    .step{display:grid;grid-template-columns:34px 1fr;gap:13px;align-items:start}
    .step-number{display:grid;place-items:center;width:30px;height:30px;border-radius:9px;background:#eef2ff;color:var(--brand);font-size:11px;font-weight:850}
    .step strong{display:block;font-size:13px;font-weight:750;margin:1px 0 4px}
    .step p{font-size:12px;line-height:1.65;color:#667085;margin:0}
    .prompt-panel{background:#101828;border-radius:18px;padding:24px;color:#fff;display:flex;flex-direction:column;justify-content:space-between;min-height:270px}
    .prompt-label{color:#aab7d0;font-size:10px;font-weight:800;letter-spacing:.13em;text-transform:uppercase}
    .prompt-panel blockquote{margin:17px 0 24px;font-size:19px;line-height:1.55;letter-spacing:-.35px;font-weight:550}
    .prompt-panel .copy{align-self:flex-start;background:#fff;color:#1d2939}
    .prompt-panel .copy:hover{background:#e8edff}
    .microcopy{font-size:10px;color:#aab7d0;margin:10px 0 0}
    .client-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:22px}
    .client{padding:17px;border:1px solid var(--line);border-radius:14px;background:#fff}
    .client-heading{display:flex;align-items:center;gap:10px;margin-bottom:8px}
    .client-mark{display:grid;place-items:center;width:32px;height:32px;border-radius:9px;background:var(--surface);color:#344054;font-size:11px;font-weight:850}
    .client strong{font-size:12px;font-weight:750}
    .client p{margin:0;color:#667085;font-size:11px;line-height:1.55}
    .client-note{margin:13px 0 0;color:#667085;font-size:11px;line-height:1.6}
    .tool-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
    .tool{padding:18px;border:1px solid var(--line);border-radius:14px;background:#fff;min-height:136px;transition:border-color .15s,transform .15s,box-shadow .15s}
    .tool:hover{border-color:#cbd6f5;transform:translateY(-2px);box-shadow:0 10px 25px rgba(16,24,40,.05)}
    .tool-head{display:flex;align-items:center;gap:9px;margin-bottom:9px}
    .tool-symbol{display:grid;place-items:center;width:28px;height:28px;border-radius:8px;background:var(--surface-blue);color:var(--brand);font-size:12px;font-weight:850}
    .tool code{font-size:12px;font-weight:800;color:#263c86}
    .tool p{font-size:11px;line-height:1.6;color:#667085;margin:0}
    .architecture{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
    .architecture-item{position:relative;padding:20px;border:1px solid var(--line);border-radius:15px;background:#fff}
    .architecture-index{font-size:10px;font-weight:850;color:var(--brand);letter-spacing:.12em}
    .architecture-item strong{display:block;margin:10px 0 6px;font-size:13px;font-weight:750}
    .architecture-item p{margin:0;color:#667085;font-size:11px;line-height:1.65}
    .architecture-arrow{position:absolute;right:-12px;top:50%;z-index:1;transform:translateY(-50%);display:grid;place-items:center;width:22px;height:22px;border:1px solid var(--line);border-radius:50%;background:#fff;color:#98a2b3;font-size:12px}
    .architecture-item:last-child .architecture-arrow{display:none}
    .destination{display:flex;align-items:flex-start;gap:13px;margin-top:18px;padding:17px;border:1px solid #dce5ff;border-radius:14px;background:#f7f9ff}
    .destination-icon{display:grid;place-items:center;flex:none;width:32px;height:32px;border-radius:9px;background:#e8eeff;color:var(--brand);font-size:14px;font-weight:850}
    .destination strong{display:block;font-size:12px;font-weight:800}
    .destination p{margin:4px 0 0;color:#596579;font-size:11px;line-height:1.65}
    .security-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
    .security-card{padding:19px;border:1px solid var(--line);border-radius:14px;background:#fff}
    .security-card svg{color:var(--brand)}
    .security-card strong{display:block;font-size:12px;font-weight:750;margin:11px 0 5px}
    .security-card p{margin:0;color:#667085;font-size:11px;line-height:1.65}
    .faq-list{display:grid;grid-template-columns:1fr 1fr;gap:10px}
    details{border:1px solid var(--line);border-radius:13px;padding:15px 17px;background:#fff}
    summary{cursor:pointer;list-style:none;font-size:12px;font-weight:750;color:#344054;display:flex;justify-content:space-between;gap:14px}
    summary::-webkit-details-marker{display:none}
    summary:after{content:"+";font-size:17px;line-height:1;color:var(--brand);font-weight:500}
    details[open] summary:after{content:"−"}
    details p{margin:10px 0 0;color:#667085;font-size:11px;line-height:1.7}
    .bottom-cta{margin:68px 0 70px;padding:30px;border-radius:20px;background:#101828;color:#fff;display:flex;align-items:center;justify-content:space-between;gap:24px}
    .bottom-cta h2{font-size:25px;margin:0 0 6px;letter-spacing:-.8px}
    .bottom-cta p{margin:0;color:#c0c9d8;font-size:12px}
    .bottom-cta a{display:inline-flex;align-items:center;gap:9px;flex:none;background:#fff;color:#1d2939;border-radius:10px;padding:11px 15px;font-size:12px;font-weight:800}
    .bottom-cta a:hover{background:#e8edff}
    footer{border-top:1px solid var(--line);padding:24px 0 30px;color:#667085;font-size:11px}
    .footer-inner{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
    .footer-brand{display:flex;align-items:center;gap:8px;color:var(--ink);font-weight:800}
    .footer-brand img{width:22px;height:22px;object-fit:contain}
    .footer-links{display:flex;gap:18px;flex-wrap:wrap}
    .footer-links a:hover{color:var(--brand)}
    @media(max-width:900px){.hero{gap:34px;grid-template-columns:minmax(0,1fr) minmax(300px,.85fr)}.trust-row{grid-template-columns:1fr 1fr 1fr}.tool-grid{grid-template-columns:repeat(2,1fr)}.client-grid{grid-template-columns:1fr 1fr 1fr}}
    @media(max-width:720px){.shell{width:min(100% - 36px,1120px)}.topbar{height:68px}.nav{gap:14px}.nav a:not(.nav-cta){display:none}.hero{grid-template-columns:1fr;padding:56px 0 42px;gap:28px}.visual{max-width:560px}.trust-row{grid-template-columns:1fr;padding-bottom:48px}.section{padding:54px 0}.connect-layout{grid-template-columns:1fr}.prompt-panel{min-height:220px}.client-grid,.security-grid{grid-template-columns:1fr 1fr}.architecture{grid-template-columns:1fr}.architecture-arrow{display:none}.faq-list{grid-template-columns:1fr}.bottom-cta{margin:50px 0;padding:24px;align-items:flex-start;flex-direction:column}}
    @media(max-width:460px){.shell{width:min(100% - 28px,1120px)}.brand-product,.brand-divider{display:none}.wordmark{font-size:18px}.nav .nav-cta{padding:8px 10px;font-size:11px}.hero{padding-top:44px}.hero h1{letter-spacing:-2.4px}.lead{font-size:15px}.endpoint{align-items:stretch;flex-direction:column;padding:12px}.copy{width:100%}.hero-links{flex-wrap:wrap;gap:13px}.visual{padding:19px}.trust-row{gap:9px}.section{padding:46px 0}.client-grid,.security-grid,.tool-grid{grid-template-columns:1fr}.connect-panel,.prompt-panel{padding:19px}.bottom-cta h2{font-size:22px}.footer-inner{align-items:flex-start;flex-direction:column}.footer-links{gap:13px}}
    @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*:before,*:after{animation:none!important;transition:none!important}}
  </style>
</head>
<body>
  <header class="shell topbar">
    <a class="brand" href="https://nvoidai.com/" aria-label="NvoidAI home">
      <img src="\${logo}" alt="">
      <span class="wordmark">Nvoid<span class="wordmark-ai">AI</span></span>
      <span class="brand-divider" aria-hidden="true"></span>
      <span class="brand-product">CONNECT</span>
    </a>
    <nav class="nav" aria-label="Main navigation">
      <a href="#connect">Connect</a>
      <a href="#tools">Tools</a>
      <a href="#security">Security</a>
      <a class="nav-cta" href="https://nvoidai.com/en-in/jobs">Explore jobs <span aria-hidden="true">↗</span></a>
    </nav>
  </header>
  <main>
    <section class="shell hero">
      <div>
        <div class="eyebrow"><span class="eyebrow-mark"></span> THE NVOIDAI MCP CONNECTION</div>
        <h1>Your AI assistant.<br><span>Better job discovery.</span></h1>
        <p class="lead">Bring NvoidAI job search into the AI assistant you already use. Search roles and locations, compare relevant opportunities, and open every result on NvoidAI through one simple connection.</p>
        <div class="endpoint-label"><span>Remote MCP endpoint</span><span>Streamable HTTP</span></div>
        <div class="endpoint">
          <span class="endpoint-value" id="endpoint">\${u}</span>
          <button class="copy" id="copy-url" type="button">Copy MCP URL</button>
        </div>
        <p class="endpoint-note" id="copy-status" aria-live="polite">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m4 10 4 4 8-8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
          One endpoint for compatible MCP clients. No NvoidAI API key needs to be shared with your assistant.
        </p>
        <div class="hero-links"><a href="#connect">See how to connect <span class="text-arrow">→</span></a><a href="#how-it-works">How it works <span class="text-arrow">→</span></a></div>
      </div>
      <aside class="visual" aria-label="How a job search moves through NvoidAI Connect">
        <div class="visual-top"><span class="visual-label">One connection. Three layers.</span><span class="visual-chip"><i></i> Read-only tools</span></div>
        <div class="flow">
          <div class="flow-step"><span class="flow-icon">AI</span><span class="flow-copy"><strong>Your AI assistant</strong><small>Ask for roles, skills, locations and preferences</small></span></div>
          <div class="flow-connector" aria-hidden="true"></div>
          <div class="flow-step"><span class="flow-icon">N</span><span class="flow-copy"><strong>NvoidAI Connect</strong><small>Receives MCP requests and calls NvoidAI services</small></span></div>
          <div class="flow-connector" aria-hidden="true"></div>
          <div class="flow-step"><span class="flow-icon">JOB</span><span class="flow-copy"><strong>NvoidAI job index</strong><small>Returns structured matches and NvoidAI job pages</small></span></div>
        </div>
        <div class="visual-foot">Your assistant stays the interface. NvoidAI remains the destination for job details.</div>
      </aside>
    </section>

    <section class="shell trust-row" aria-label="Connection highlights">
      <article class="trust-item"><span class="trust-icon"><svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 5.5h12M4 10h12M4 14.5h7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span><span><strong>One standard endpoint</strong><p>Use the same Streamable HTTP URL with compatible assistants.</p></span></article>
      <article class="trust-item"><span class="trust-icon"><svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 2.5 16 5v4.7c0 3.4-2.3 6.2-6 7.8-3.7-1.6-6-4.4-6-7.8V5l6-2.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="m7.5 9.8 1.7 1.7 3.5-3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span><strong>Read-only by design</strong><p>Discover and retrieve job information; no applications are submitted.</p></span></article>
      <article class="trust-item"><span class="trust-icon"><svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 16.5V8l7-4.5L17 8v8.5H3Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M7 16.5v-5h6v5" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span><span><strong>NvoidAI is the destination</strong><p>Job result links open NvoidAI detail pages, not external job boards.</p></span></article>
    </section>

    <section class="section" id="connect">
      <div class="shell">
        <div class="section-heading"><div class="section-kicker">Get started</div><h2>Connect once. Search from your AI assistant.</h2><p class="section-intro">NvoidAI Connect uses the Model Context Protocol (MCP), an open standard that lets compatible AI applications call tools provided by external services. Add the endpoint as a remote server using Streamable HTTP.</p></div>
        <div class="connect-layout">
          <div class="connect-panel">
            <div class="steps">
              <article class="step"><span class="step-number">01</span><span><strong>Copy the endpoint</strong><p>Copy the URL above. Keep the address exactly as shown, including the <code>/mcp</code> path.</p></span></article>
              <article class="step"><span class="step-number">02</span><span><strong>Add a remote MCP connection</strong><p>Open your assistant's integrations, connectors or MCP settings. Create a remote connection, choose Streamable HTTP, and paste the endpoint. The exact menu names depend on the application and your plan.</p></span></article>
              <article class="step"><span class="step-number">03</span><span><strong>Ask for the jobs you want</strong><p>Enable the NvoidAI tools in that assistant and ask in natural language. Use the coverage tool to check which countries currently have indexed jobs.</p></span></article>
            </div>
          </div>
          <aside class="prompt-panel">
            <div><div class="prompt-label">Try this prompt</div><blockquote id="sample-prompt">Find Java developer jobs in Pune, India. Show salary, experience, skills and links to each job on NvoidAI.</blockquote></div>
            <div><button class="copy" id="copy-prompt" type="button">Copy example prompt</button><p class="microcopy" id="prompt-status" aria-live="polite">Edit the role, location or experience to match your search.</p></div>
          </aside>
        </div>
        <div class="client-grid">
          <article class="client"><div class="client-heading"><span class="client-mark">C</span><strong>Claude</strong></div><p>Add a custom connector or remote MCP server where supported, then paste the endpoint URL.</p></article>
          <article class="client"><div class="client-heading"><span class="client-mark">GPT</span><strong>ChatGPT</strong></div><p>Use the connectors or developer settings available in your ChatGPT workspace to add a remote MCP app.</p></article>
          <article class="client"><div class="client-heading"><span class="client-mark">⌘</span><strong>Cursor and more</strong></div><p>Configure an MCP server with the Streamable HTTP transport and the same endpoint.</p></article>
        </div>
        <p class="client-note">MCP support, availability and setup steps can vary by product, account type, workspace policy and software version. Consult the relevant platform's current documentation if a setting is unavailable.</p>
      </div>
    </section>

    <section class="section" id="tools">
      <div class="shell">
        <div class="section-heading"><div class="section-kicker">Tool directory</div><h2>Six focused tools for job discovery.</h2><p class="section-intro">Your AI assistant chooses the appropriate tool based on the request. Structured filters help produce more relevant results; free-text search is available for quick discovery.</p></div>
        <div class="tool-grid">
          <article class="tool"><div class="tool-head"><span class="tool-symbol">01</span><code>search_jobs</code></div><p>Search by job title, city or region, country, employment type, salary range and company. Returns paginated job results.</p></article>
          <article class="tool"><div class="tool-head"><span class="tool-symbol">02</span><code>get_job</code></div><p>Retrieve a job by its identifier, including the available description and details, with its NvoidAI job-page link.</p></article>
          <article class="tool"><div class="tool-head"><span class="tool-symbol">03</span><code>recommend_jobs</code></div><p>Find and rank opportunities against the role, location, compensation and other preferences supplied in the request.</p></article>
          <article class="tool"><div class="tool-head"><span class="tool-symbol">04</span><code>coverage</code></div><p>Check the countries and job counts currently reported by the NvoidAI index before searching a market.</p></article>
          <article class="tool"><div class="tool-head"><span class="tool-symbol">05</span><code>search</code></div><p>Run a free-text job search for assistants that use a simple search interface.</p></article>
          <article class="tool"><div class="tool-head"><span class="tool-symbol">06</span><code>fetch</code></div><p>Fetch a job record using the identifier returned by the search tool.</p></article>
        </div>
      </div>
    </section>

    <section class="section" id="how-it-works">
      <div class="shell">
        <div class="section-heading"><div class="section-kicker">Under the hood</div><h2>A clear route from question to job page.</h2><p class="section-intro">MCP connects the assistant to NvoidAI's job discovery tools. The assistant remains in control of the conversation, while NvoidAI provides the job search and destination pages.</p></div>
        <div class="architecture">
          <article class="architecture-item"><span class="architecture-index">LAYER 01</span><strong>AI application</strong><p>You describe the job you want. The assistant turns that request into a structured MCP tool call.</p><span class="architecture-arrow" aria-hidden="true">→</span></article>
          <article class="architecture-item"><span class="architecture-index">LAYER 02</span><strong>NvoidAI Connect</strong><p>The server receives the MCP request and securely calls the NvoidAI job service using its server-side configuration.</p><span class="architecture-arrow" aria-hidden="true">→</span></article>
          <article class="architecture-item"><span class="architecture-index">LAYER 03</span><strong>NvoidAI job index</strong><p>Job data is returned to the assistant with tracked NvoidAI detail links and a matching search-page link.</p><span class="architecture-arrow" aria-hidden="true"> </span></article>
        </div>
        <div class="destination"><span class="destination-icon">↗</span><span><strong>Every result brings the candidate to NvoidAI first.</strong><p>Job links open the matching NvoidAI detail page with referral attribution. Candidates can review the job there and continue using the employer application action available on that page. NvoidAI Connect does not submit an application on the candidate's behalf.</p></span></div>
      </div>
    </section>

    <section class="section" id="security">
      <div class="shell">
        <div class="section-heading"><div class="section-kicker">Security and boundaries</div><h2>Built to discover. Not to act on your behalf.</h2><p class="section-intro">The connection is intentionally limited to job discovery and retrieval. Here is what this server does—and what it does not do.</p></div>
        <div class="security-grid">
          <article class="security-card"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3 19 6v5.5c0 4-2.7 7.2-7 9.5-4.3-2.3-7-5.5-7-9.5V6l7-3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m8.7 12 2.2 2.2 4.5-4.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg><strong>Read-only tool set</strong><p>The six exposed tools search and retrieve job information. They do not create, edit or submit job applications.</p></article>
          <article class="security-card"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg><strong>Server-side API credential</strong><p>The NvoidAI agent API key is used by the server for its upstream request. It is not included in tool results or the connection page.</p></article>
          <article class="security-card"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 5.5h16v13H4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m4.5 7 7.5 6 7.5-6" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg><strong>Optional endpoint access key</strong><p>The deployment can require an MCP bearer key. When enabled by the operator, the client must send that key when connecting.</p></article>
        </div>
      </div>
    </section>

    <section class="section" id="faq">
      <div class="shell">
        <div class="section-heading"><div class="section-kicker">Helpful details</div><h2>Frequently asked questions.</h2><p class="section-intro">A few practical notes about connecting and using NvoidAI from an AI assistant.</p></div>
        <div class="faq-list">
          <details><summary>Does NvoidAI Connect apply to jobs for me?</summary><p>No. It helps discover jobs and retrieve job information. Open the NvoidAI job page to review the details and continue with the employer application action available there.</p></details>
          <details><summary>Do I need to share my NvoidAI API key?</summary><p>No. The agent API credential stays in the NvoidAI Connect server environment. Never paste a server-side secret into an AI assistant or a browser. If endpoint access keys are enabled, use only the MCP access key supplied by the server operator.</p></details>
          <details><summary>Which countries can I search?</summary><p>Market coverage can change as the job index updates. Ask the assistant to call the coverage tool first for current country availability and job counts.</p></details>
          <details><summary>Why do job links open NvoidAI?</summary><p>NvoidAI is the candidate destination for results returned by this connector. The detail page keeps job information and the employer application action together and includes referral attribution for MCP traffic.</p></details>
          <details><summary>What should I do if no jobs are found?</summary><p>Try a broader job title, a nearby city or state, or remove a restrictive salary or employment-type filter. You can also check country coverage before searching.</p></details>
          <details><summary>Does every AI assistant support this connection?</summary><p>The endpoint uses MCP Streamable HTTP. Your AI application must support remote MCP servers using this transport, and its own plan or workspace settings may control whether the feature is available.</p></details>
        </div>
      </div>
    </section>

    <section class="shell bottom-cta">
      <div><h2>Start your next job search with NvoidAI.</h2><p>Connect your assistant, describe the role, and explore matching opportunities.</p></div>
      <a href="https://nvoidai.com/en-in/jobs">Explore NvoidAI jobs <span aria-hidden="true">↗</span></a>
    </section>
  </main>
  <footer>
    <div class="shell footer-inner">
      <a class="footer-brand" href="https://nvoidai.com/"><img src="\${logo}" alt=""><span>NvoidAI Connect</span></a>
      <span>One connection for AI-powered job discovery.</span>
      <nav class="footer-links" aria-label="Footer navigation"><a href="https://nvoidai.com/">NvoidAI home</a><a href="https://nvoidai.com/en-in/jobs">Browse jobs</a><a href="https://nvoidai.com/mcp/info">MCP information</a></nav>
      <span>© \${new Date().getFullYear()} NvoidAI</span>
    </div>
  </footer>
  <script>
    (function(){
      function copyText(value, button, status, success, fallback){
        var copied=function(){button.textContent="Copied";status.textContent=success;window.setTimeout(function(){button.textContent=fallback;},1800);};
        if(navigator.clipboard&&window.isSecureContext){
          navigator.clipboard.writeText(value).then(copied).catch(function(){status.textContent="Clipboard access is unavailable. Select and copy the text manually.";});
          return;
        }
        var area=document.createElement("textarea");
        area.value=value;area.setAttribute("readonly","");area.style.position="fixed";area.style.opacity="0";
        document.body.appendChild(area);area.select();
        try{var ok=document.execCommand("copy");if(ok)copied();else status.textContent="Select and copy the text manually.";}
        catch(error){status.textContent="Select and copy the text manually.";}
        document.body.removeChild(area);
      }
      var endpoint=document.getElementById("endpoint");
      var endpointButton=document.getElementById("copy-url");
      var endpointStatus=document.getElementById("copy-status");
      if(endpoint&&endpointButton&&endpointStatus)endpointButton.addEventListener("click",function(){copyText(endpoint.textContent||"",endpointButton,endpointStatus,"MCP endpoint copied. Paste it into your AI assistant's remote MCP settings.","Copy MCP URL");});
      var prompt=document.getElementById("sample-prompt");
      var promptButton=document.getElementById("copy-prompt");
      var promptStatus=document.getElementById("prompt-status");
      if(prompt&&promptButton&&promptStatus)promptButton.addEventListener("click",function(){copyText(prompt.textContent||"",promptButton,promptStatus,"Example prompt copied. Paste it into your AI assistant.","Copy example prompt");});
    })();
  </script>
</body>
</html>\`;
}
