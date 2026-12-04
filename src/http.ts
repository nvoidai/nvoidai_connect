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
  const favicon = "/mcp/assets/favicon.ico?v=4";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#ffffff">
  <meta name="description" content="Connect compatible AI assistants to NvoidAI. Discover jobs, retrieve job details and open tracked NvoidAI job pages through one read-only MCP connection.">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="NvoidAI">
  <meta property="og:title" content="NvoidAI Connect — Job discovery for your AI">
  <meta property="og:description" content="One remote MCP connection. Six focused tools for discovering jobs on NvoidAI.">
  <link rel="canonical" href="https://nvoidai.com/mcp">
  <link rel="icon" href="${favicon}" sizes="any">
  <link rel="icon" type="image/png" sizes="96x96" href="/mcp/assets/favicon-96x96.png?v=4">
  <link rel="apple-touch-icon" sizes="180x180" href="/mcp/assets/apple-touch-icon.png?v=4">
  <link rel="manifest" href="/mcp/assets/site.webmanifest">
  <title>NvoidAI Connect — Job discovery for your AI</title>
  <style>
    :root{color-scheme:light;--ink:#101828;--ink-soft:#344054;--muted:#667085;--muted-light:#98a2b3;--line:#e4e7ec;--line-strong:#d0d5dd;--paper:#fff;--canvas:#f8f9fb;--wash:#f4f6fb;--brand:#315be8;--brand-dark:#2448c6;--brand-soft:#eef2ff;--green:#16804a;--green-soft:#ecfdf3;--dark:#101828;--dark-2:#182230;--shadow:0 28px 70px rgba(16,24,40,.09)}
    *{box-sizing:border-box}
    html{scroll-behavior:smooth;scroll-padding-top:88px}
    body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.65 Geist,Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
    body,button{font-family:Geist,Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    a{color:inherit;text-decoration:none}
    button{font:inherit}
    button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid rgba(49,91,232,.32);outline-offset:3px}
    .shell{width:min(1160px,calc(100% - 64px));margin-inline:auto}
    .site-header{height:78px;border-bottom:1px solid var(--line);background:rgba(255,255,255,.94)}
    .header-inner{height:100%;display:flex;align-items:center;justify-content:space-between;gap:28px}
    .brand{display:inline-flex;align-items:center;gap:10px;min-width:0}
    .brand img{width:34px;height:34px;object-fit:contain;flex:none}
    .brand-name{font-size:19px;line-height:1;font-weight:760;letter-spacing:-.75px;white-space:nowrap}
    .brand-name span{color:var(--brand)}
    .brand-divider{height:19px;width:1px;background:var(--line-strong);margin-inline:4px}
    .brand-product{font-size:10px;line-height:1;font-weight:800;letter-spacing:.16em;color:#667085}
    .nav{display:flex;align-items:center;justify-content:center;gap:30px;color:#475467;font-size:12px;font-weight:650}
    .nav a{transition:color .15s ease}
    .nav a:hover{color:var(--brand)}
    .header-cta{display:inline-flex;align-items:center;justify-content:center;gap:9px;padding:10px 14px;border:1px solid var(--line-strong);border-radius:9px;background:#fff;color:var(--ink-soft);font-size:11px;font-weight:750;white-space:nowrap;transition:border-color .15s,background .15s,color .15s}
    .header-cta:hover{border-color:#b9c7f8;background:var(--brand-soft);color:var(--brand)}
    .hero-wrap{position:relative;overflow:hidden;background:linear-gradient(180deg,#fbfcff 0%,#fff 90%)}
    .hero-wrap:before{content:"";position:absolute;width:720px;height:520px;top:-300px;right:-160px;border-radius:50%;background:radial-gradient(circle,rgba(49,91,232,.09),rgba(49,91,232,0) 68%);pointer-events:none}
    .hero{position:relative;display:grid;grid-template-columns:minmax(0,1.02fr) minmax(390px,.98fr);gap:72px;align-items:center;padding-block:92px 82px}
    .eyebrow{display:inline-flex;align-items:center;gap:9px;color:var(--brand);font-size:10px;font-weight:850;letter-spacing:.16em;text-transform:uppercase}
    .eyebrow-dot{width:7px;height:7px;border-radius:50%;background:var(--brand);box-shadow:0 0 0 4px rgba(49,91,232,.1)}
    h1{max-width:620px;margin:21px 0 19px;font-size:clamp(44px,5.2vw,68px);line-height:1.015;letter-spacing:-.058em;font-weight:760}
    h1 span{color:var(--brand)}
    .hero-copy{max-width:550px;margin:0;color:#5c6678;font-size:16px;line-height:1.8}
    .endpoint-block{margin-top:31px;max-width:550px}
    .endpoint-heading{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:9px}
    .endpoint-heading strong{font-size:10px;font-weight:850;letter-spacing:.13em;text-transform:uppercase;color:#475467}
    .transport{display:inline-flex;align-items:center;gap:7px;color:#667085;font-size:10px;font-weight:700}
    .transport:before{content:"";width:6px;height:6px;border-radius:50%;background:#16a34a}
    .endpoint{display:flex;align-items:center;gap:12px;min-height:60px;padding:8px 8px 8px 16px;border:1px solid #d9deea;border-radius:11px;background:#fff;box-shadow:0 3px 12px rgba(16,24,40,.035)}
    .endpoint-url{flex:1;min-width:0;overflow-wrap:anywhere;color:#243047;font:600 13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
    .copy-button{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:42px;padding:0 15px;border:0;border-radius:8px;background:var(--brand);color:#fff;font-size:11px;font-weight:800;white-space:nowrap;cursor:pointer;transition:background .15s ease,transform .15s ease}
    .copy-button:hover{background:var(--brand-dark);transform:translateY(-1px)}
    .copy-button svg{width:14px;height:14px;flex:none}
    .endpoint-note{display:flex;align-items:flex-start;gap:8px;margin:11px 0 0;color:#667085;font-size:10px;line-height:1.6}
    .endpoint-note svg{flex:none;margin-top:1px;color:var(--green)}
    .hero-links{display:flex;align-items:center;gap:20px;margin-top:22px;font-size:11px;font-weight:750}
    .hero-links a{display:inline-flex;align-items:center;gap:7px;color:#475467}
    .hero-links a:first-child{color:var(--brand)}
    .hero-links a:hover{color:var(--brand-dark)}
    .preview{position:relative;max-width:540px;margin-left:auto;border:1px solid #273345;border-radius:18px;background:var(--dark);box-shadow:0 32px 80px rgba(16,24,40,.19);overflow:hidden}
    .preview-chrome{height:48px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 17px;border-bottom:1px solid rgba(255,255,255,.09);background:#151f2e}
    .chrome-left{display:flex;align-items:center;gap:7px}
    .chrome-dot{width:7px;height:7px;border-radius:50%;background:#566174}
    .chrome-title{margin-left:8px;color:#cbd5e1;font-size:10px;font-weight:700;letter-spacing:.03em}
    .preview-label{color:#93a0b5;font-size:9px;font-weight:750;letter-spacing:.1em;text-transform:uppercase}
    .preview-body{padding:22px}
    .preview-kicker{color:#9eacc2;font-size:9px;font-weight:800;letter-spacing:.14em;text-transform:uppercase}
    .prompt-bubble{max-width:88%;margin-top:13px;margin-left:auto;padding:12px 14px;border:1px solid rgba(154,174,220,.2);border-radius:12px 12px 3px 12px;background:#202d43;color:#f5f7fb;font-size:12px;line-height:1.6}
    .tool-call{display:flex;align-items:center;gap:10px;margin-top:18px;padding:12px;border:1px solid rgba(148,163,184,.18);border-radius:10px;background:#151f2e}
    .tool-call-icon{display:grid;place-items:center;width:30px;height:30px;flex:none;border-radius:8px;background:rgba(82,117,239,.16);color:#9fb3ff}
    .tool-call-copy{min-width:0;flex:1}
    .tool-call-copy strong{display:block;color:#f5f7fb;font:700 11px ui-monospace,SFMono-Regular,Menlo,monospace}
    .tool-call-copy small{display:block;margin-top:3px;color:#9eacc2;font-size:9px}
    .tool-state{color:#82d7a6;font-size:9px;font-weight:750;white-space:nowrap}
    .result-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:19px 0 9px;color:#aebbd0;font-size:9px;font-weight:750;letter-spacing:.08em;text-transform:uppercase}
    .result-row{display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center;padding:12px 0;border-top:1px solid rgba(255,255,255,.09)}
    .result-row strong{display:block;color:#f5f7fb;font-size:11px;font-weight:700}
    .result-row small{display:block;margin-top:3px;color:#9eacc2;font-size:9px}
    .result-tag{padding:4px 7px;border:1px solid rgba(133,158,225,.26);border-radius:5px;color:#b7c7ff;font-size:8px;font-weight:750;white-space:nowrap}
    .preview-caption{padding:11px 22px;border-top:1px solid rgba(255,255,255,.08);background:#151f2e;color:#8897ad;font-size:9px;line-height:1.5}
    .proof-strip{border-block:1px solid var(--line);background:#fff}
    .proof-inner{display:grid;grid-template-columns:repeat(3,1fr);padding-block:21px}
    .proof-item{display:flex;align-items:center;justify-content:center;gap:12px;padding:4px 18px}
    .proof-item+.proof-item{border-left:1px solid var(--line)}
    .proof-value{color:var(--ink);font-size:18px;font-weight:780;letter-spacing:-.04em}
    .proof-label{color:#667085;font-size:10px;font-weight:650;line-height:1.4}
    .section{padding-block:88px;border-bottom:1px solid var(--line)}
    .section-head{max-width:660px;margin-bottom:36px}
    .section-kicker{color:var(--brand);font-size:10px;font-weight:850;letter-spacing:.16em;text-transform:uppercase}
    h2{margin:12px 0 12px;color:var(--ink);font-size:clamp(29px,3.3vw,40px);line-height:1.12;letter-spacing:-.045em;font-weight:760}
    .section-intro{margin:0;color:#667085;font-size:14px;line-height:1.8;max-width:630px}
    .connect-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,.74fr);gap:52px;align-items:stretch}
    .steps{display:grid;align-content:start}
    .step{display:grid;grid-template-columns:42px minmax(0,1fr);gap:16px;padding:21px 0;border-bottom:1px solid var(--line)}
    .step:first-child{padding-top:0}
    .step:last-child{border-bottom:0;padding-bottom:0}
    .step-number{display:grid;place-items:center;width:34px;height:34px;border:1px solid #d8e0fa;border-radius:9px;background:#f6f8ff;color:var(--brand);font-size:10px;font-weight:850}
    .step strong{display:block;margin:1px 0 5px;color:var(--ink);font-size:13px;font-weight:760}
    .step p{margin:0;color:#667085;font-size:11px;line-height:1.75}
    .prompt-panel{display:flex;flex-direction:column;justify-content:space-between;min-height:300px;padding:25px;border-radius:15px;background:#111c2c;color:#fff}
    .prompt-label{color:#9eacc2;font-size:9px;font-weight:850;letter-spacing:.14em;text-transform:uppercase}
    .prompt-panel blockquote{margin:18px 0 24px;color:#f5f7fb;font-size:19px;line-height:1.55;letter-spacing:-.025em;font-weight:560}
    .prompt-panel .copy-button{align-self:flex-start;background:#fff;color:#182230}
    .prompt-panel .copy-button:hover{background:#e9edff}
    .prompt-note{margin:10px 0 0;color:#9eacc2;font-size:9px;line-height:1.5}
    .integrations{display:grid;grid-template-columns:repeat(3,1fr);gap:0;margin-top:46px;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
    .integration{padding:19px 20px 19px 0}
    .integration+.integration{padding-left:22px;border-left:1px solid var(--line)}
    .integration-head{display:flex;align-items:center;gap:10px;margin-bottom:7px}
    .integration-mark{display:grid;place-items:center;width:29px;height:29px;border:1px solid var(--line);border-radius:8px;background:#fff;color:#344054;font-size:10px;font-weight:850}
    .integration strong{font-size:11px;font-weight:780}
    .integration p{margin:0;color:#667085;font-size:10px;line-height:1.65}
    .integration-note{margin:12px 0 0;color:#8792a4;font-size:9px;line-height:1.6}
    .tool-list{display:grid;grid-template-columns:1fr 1fr;column-gap:54px}
    .tool-item{display:grid;grid-template-columns:34px minmax(0,1fr);gap:13px;padding:20px 0;border-bottom:1px solid var(--line)}
    .tool-index{padding-top:2px;color:#9aa4b2;font:600 10px ui-monospace,SFMono-Regular,Menlo,monospace}
    .tool-content{min-width:0}
    .tool-content code{color:#263c86;font:750 12px ui-monospace,SFMono-Regular,Menlo,monospace}
    .tool-content p{margin:6px 0 0;color:#667085;font-size:11px;line-height:1.7}
    .tool-type{display:inline-block;margin-top:8px;color:#8a94a5;font-size:9px;font-weight:750;letter-spacing:.08em;text-transform:uppercase}
    .architecture{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:26px;counter-reset:layer}
    .architecture-item{position:relative;padding-top:18px;border-top:1px solid var(--line-strong);counter-increment:layer}
    .architecture-item:before{content:"0" counter(layer);display:block;margin-bottom:25px;color:var(--brand);font:750 11px ui-monospace,SFMono-Regular,Menlo,monospace}
    .architecture-item strong{display:block;margin-bottom:7px;color:var(--ink);font-size:13px;font-weight:780}
    .architecture-item p{margin:0;color:#667085;font-size:11px;line-height:1.75}
    .destination{display:flex;align-items:flex-start;gap:13px;margin-top:31px;padding:17px 19px;border-left:3px solid var(--brand);background:#f7f8fc}
    .destination svg{flex:none;color:var(--brand)}
    .destination strong{display:block;color:var(--ink);font-size:11px;font-weight:800}
    .destination p{margin:4px 0 0;color:#667085;font-size:10px;line-height:1.75}
    .security-layout{display:grid;grid-template-columns:minmax(0,.78fr) minmax(0,1.22fr);gap:64px;align-items:start}
    .security-list{display:grid}
    .security-item{display:grid;grid-template-columns:32px 1fr;gap:13px;padding:17px 0;border-bottom:1px solid var(--line)}
    .security-item:first-child{padding-top:0}
    .security-icon{display:grid;place-items:center;width:29px;height:29px;border-radius:8px;background:var(--brand-soft);color:var(--brand)}
    .security-item strong{display:block;font-size:11px;font-weight:780}
    .security-item p{margin:4px 0 0;color:#667085;font-size:10px;line-height:1.7}
    .faq-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 42px;border-top:1px solid var(--line)}
    details{border-bottom:1px solid var(--line);padding:17px 0}
    summary{display:flex;align-items:center;justify-content:space-between;gap:18px;cursor:pointer;list-style:none;color:#344054;font-size:11px;font-weight:760}
    summary::-webkit-details-marker{display:none}
    summary:after{content:"+";flex:none;color:var(--brand);font-size:18px;font-weight:400;line-height:1}
    details[open] summary:after{content:"−"}
    details p{margin:10px 24px 0 0;color:#667085;font-size:10px;line-height:1.75}
    .bottom-cta{display:flex;align-items:center;justify-content:space-between;gap:28px;margin-block:76px;padding:35px 38px;border-radius:15px;background:#111c2c;color:#fff}
    .bottom-cta h2{margin:0 0 7px;color:#fff;font-size:26px;letter-spacing:-.04em}
    .bottom-cta p{margin:0;color:#aebbd0;font-size:11px;line-height:1.65}
    .bottom-cta a{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:43px;padding:0 16px;border-radius:8px;background:#fff;color:#172033;font-size:10px;font-weight:800;white-space:nowrap;transition:background .15s ease}
    .bottom-cta a:hover{background:#e9edff}
    .site-footer{border-top:1px solid var(--line);background:#fff}
    .footer-inner{display:grid;grid-template-columns:1fr auto;gap:14px;align-items:center;padding-block:23px 28px}
    .footer-brand{display:inline-flex;align-items:center;gap:8px;color:var(--ink);font-size:11px;font-weight:800}
    .footer-brand img{width:23px;height:23px;object-fit:contain}
    .footer-meta{color:#8a94a5;font-size:9px}
    .footer-links{display:flex;align-items:center;justify-content:flex-end;gap:19px;flex-wrap:wrap}
    .footer-links a{color:#667085;font-size:9px;font-weight:650}
    .footer-links a:hover{color:var(--brand)}
    @media(max-width:1020px){.hero{grid-template-columns:minmax(0,1fr) minmax(340px,.9fr);gap:38px;padding-block:76px 68px}h1{font-size:clamp(43px,5.2vw,58px)}.connect-layout{gap:34px}.security-layout{gap:38px}}
    @media(max-width:900px){.hero{grid-template-columns:1fr;gap:38px;padding-block:68px 55px}.hero-copy{max-width:650px}.preview{width:100%;max-width:620px;margin:0}}@media(max-width:820px){.shell{width:min(calc(100% - 48px),700px)}.nav{gap:17px}.hero{grid-template-columns:1fr;gap:38px;padding-block:68px 55px}.hero-copy{max-width:650px}.preview{width:100%;max-width:620px;margin:0}.proof-inner{padding-block:16px}.proof-item{padding-inline:10px}.section{padding-block:68px}.connect-layout{grid-template-columns:1fr;gap:28px}.prompt-panel{min-height:235px}.security-layout{grid-template-columns:1fr;gap:26px}}
    @media(max-width:620px){.shell{width:calc(100% - 36px)}.site-header{height:68px}.brand img{width:30px;height:30px}.brand-name{font-size:18px}.brand-product,.brand-divider{display:none}.nav{display:none}.header-cta{padding:9px 11px;font-size:10px}.hero{padding-block:52px 42px;gap:30px}.eyebrow{font-size:9px}h1{margin:17px 0 15px;font-size:clamp(40px,11vw,54px);letter-spacing:-.06em}.hero-copy{font-size:14px;line-height:1.75}.endpoint-block{margin-top:24px}.endpoint{align-items:stretch;flex-direction:column;padding:12px}.endpoint-url{font-size:12px;padding:2px 2px 4px}.copy-button{width:100%;min-height:43px}.hero-links{gap:15px;font-size:10px}.preview{border-radius:14px}.preview-body{padding:17px}.preview-caption{padding:10px 17px}.proof-inner{grid-template-columns:1fr;gap:0;padding-block:7px}.proof-item{justify-content:flex-start;padding:12px 2px}.proof-item+.proof-item{border-left:0;border-top:1px solid var(--line)}.proof-value{min-width:27px;font-size:16px}.proof-label{font-size:9px}.section{padding-block:54px}.section-head{margin-bottom:25px}h2{font-size:30px}.section-intro{font-size:12px}.step{grid-template-columns:35px minmax(0,1fr);gap:12px;padding-block:17px}.step-number{width:30px;height:30px}.prompt-panel{padding:20px;min-height:255px}.prompt-panel blockquote{font-size:17px}.integrations{grid-template-columns:1fr;margin-top:32px}.integration,.integration+.integration{padding:14px 0;border-left:0}.integration+.integration{border-top:1px solid var(--line)}.tool-list{grid-template-columns:1fr;column-gap:0}.tool-item{padding:17px 0}.architecture{grid-template-columns:1fr;gap:20px}.architecture-item{display:grid;grid-template-columns:37px 1fr;column-gap:12px;padding-top:15px}.architecture-item:before{grid-row:span 2;margin:0}.architecture-item strong{margin:0 0 4px}.architecture-item p{grid-column:2}.destination{margin-top:23px;padding:14px}.faq-grid{grid-template-columns:1fr}.bottom-cta{align-items:stretch;flex-direction:column;margin-block:48px;padding:24px 21px;gap:20px}.bottom-cta h2{font-size:23px}.bottom-cta a{width:100%}.footer-inner{grid-template-columns:1fr;gap:12px}.footer-links{justify-content:flex-start;gap:14px}}
    @media(max-width:360px){.shell{width:calc(100% - 28px)}.header-cta{font-size:9px;padding:8px 9px}.preview-chrome{padding-inline:12px}.preview-body{padding:14px}.result-row{gap:7px}.result-tag{font-size:7px}.hero-links{flex-wrap:wrap}.bottom-cta{padding:21px 17px}}
    @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*:before,*:after{animation:none!important;transition:none!important}}
  </style>
</head>
<body>
  <header class="site-header">
    <div class="shell header-inner">
      <a class="brand" href="https://nvoidai.com/" aria-label="NvoidAI home">
        <img src="${logo}" alt="">
        <span class="brand-name">Nvoid<span>AI</span></span>
        <span class="brand-divider" aria-hidden="true"></span>
        <span class="brand-product">CONNECT</span>
      </a>
      <nav class="nav" aria-label="Main navigation">
        <a href="#connect">Get connected</a>
        <a href="#tools">Tools</a>
        <a href="#security">Security</a>
        <a href="#faq">FAQ</a>
      </nav>
      <a class="header-cta" href="https://nvoidai.com/en-in/jobs">Explore jobs <span aria-hidden="true">↗</span></a>
    </div>
  </header>

  <main>
    <div class="hero-wrap">
      <section class="shell hero">
        <div class="hero-main">
          <div class="eyebrow"><span class="eyebrow-dot"></span> JOB DISCOVERY · CONNECTED</div>
          <h1>Your AI assistant.<br><span>Connected to NvoidAI.</span></h1>
          <p class="hero-copy">Search jobs from the AI assistant you already use. NvoidAI Connect gives compatible assistants a direct, structured way to discover opportunities and bring every result back to NvoidAI.</p>
          <div class="endpoint-block">
            <div class="endpoint-heading"><strong>Remote MCP endpoint</strong><span class="transport">Streamable HTTP</span></div>
            <div class="endpoint">
              <code class="endpoint-url" id="endpoint">${u}</code>
              <button class="copy-button" id="copy-url" type="button">
                <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="7" y="6" width="9" height="11" rx="1.6" stroke="currentColor" stroke-width="1.5"/><path d="M12 6V4.8A1.8 1.8 0 0 0 10.2 3H5.8A1.8 1.8 0 0 0 4 4.8v8.4A1.8 1.8 0 0 0 5.8 15H7" stroke="currentColor" stroke-width="1.5"/></svg>
                Copy endpoint
              </button>
            </div>
            <p class="endpoint-note" id="copy-status" aria-live="polite"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3 8 3.1 3.1L13 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Your server-side NvoidAI credential stays on the server. Endpoint authorization can be configured by the operator.</span></p>
          </div>
          <div class="hero-links"><a href="#connect">How to connect <span aria-hidden="true">→</span></a><a href="#tools">Explore the tools <span aria-hidden="true">→</span></a></div>
        </div>

        <aside class="preview" aria-label="Illustrative NvoidAI Connect workflow preview">
          <div class="preview-chrome"><div class="chrome-left"><span class="chrome-dot"></span><span class="chrome-dot"></span><span class="chrome-dot"></span><span class="chrome-title">NvoidAI Connect</span></div><span class="preview-label">Workflow preview</span></div>
          <div class="preview-body">
            <div class="preview-kicker">Example · job discovery request</div>
            <div class="prompt-bubble">Find product manager jobs in Bengaluru with 5+ years of experience.</div>
            <div class="tool-call"><span class="tool-call-icon"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3.5 5.5h13m-13 4h13m-13 4h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span><span class="tool-call-copy"><strong>search_jobs</strong><small>Structured role and location filters</small></span><span class="tool-state">Tool call</span></div>
            <div class="result-heading"><span>Structured response</span><span>Example only</span></div>
            <div class="result-row"><span><strong>Relevant job details</strong><small>Title · company · location · salary · skills</small></span><span class="result-tag">Job data</span></div>
            <div class="result-row"><span><strong>NvoidAI destination</strong><small>Tracked job detail and matching search links</small></span><span class="result-tag">nvoidai.com</span></div>
          </div>
          <div class="preview-caption">Illustrative interface only. Actual results depend on current index coverage and the filters used.</div>
        </aside>
      </section>
    </div>

    <section class="proof-strip" aria-label="Connection summary">
      <div class="shell proof-inner">
        <div class="proof-item"><span class="proof-value">01</span><span class="proof-label">Remote endpoint<br>for compatible MCP clients</span></div>
        <div class="proof-item"><span class="proof-value">06</span><span class="proof-label">Focused, read-only<br>job discovery tools</span></div>
        <div class="proof-item"><span class="proof-value">N</span><span class="proof-label">NvoidAI job pages<br>as the candidate destination</span></div>
      </div>
    </section>

    <section class="section" id="connect">
      <div class="shell">
        <div class="section-head"><div class="section-kicker">01 / Get started</div><h2>One endpoint. A straightforward connection.</h2><p class="section-intro">NvoidAI Connect uses the Model Context Protocol (MCP), an open standard that allows compatible AI applications to call external tools. Add this remote endpoint using Streamable HTTP.</p></div>
        <div class="connect-layout">
          <div class="steps">
            <article class="step"><span class="step-number">01</span><span><strong>Copy the endpoint</strong><p>Use the URL shown at the top of this page. Keep the <code>/mcp</code> path intact.</p></span></article>
            <article class="step"><span class="step-number">02</span><span><strong>Add a remote MCP server</strong><p>Open your AI application's connector or MCP settings. Create a remote server, select Streamable HTTP and paste the endpoint. Exact setup steps depend on the application and your account.</p></span></article>
            <article class="step"><span class="step-number">03</span><span><strong>Ask for relevant opportunities</strong><p>Enable the NvoidAI tools and describe the role, location, country and preferences. Ask the assistant to check coverage when searching a new market.</p></span></article>
          </div>
          <aside class="prompt-panel">
            <div><div class="prompt-label">A useful first request</div><blockquote id="sample-prompt">Find Java developer jobs in Pune, India. Include salary, experience, skills and a link to each job on NvoidAI.</blockquote></div>
            <div><button class="copy-button" id="copy-prompt" type="button">Copy example prompt <span aria-hidden="true">↗</span></button><p class="prompt-note" id="prompt-status" aria-live="polite">Replace the role and location with your own search.</p></div>
          </aside>
        </div>
        <div class="integrations" aria-label="Compatible AI applications">
          <article class="integration"><div class="integration-head"><span class="integration-mark">C</span><strong>Claude</strong></div><p>Add a remote MCP connector in the connector settings available to your account.</p></article>
          <article class="integration"><div class="integration-head"><span class="integration-mark">GPT</span><strong>ChatGPT</strong></div><p>Use the remote MCP app or connector options provided by your workspace and plan.</p></article>
          <article class="integration"><div class="integration-head"><span class="integration-mark">⌘</span><strong>Cursor and other clients</strong></div><p>Configure an MCP server using the Streamable HTTP transport and this endpoint.</p></article>
        </div>
        <p class="integration-note">MCP support and setup options vary by product, account type, workspace policy and software version. The receiving application must support remote MCP over Streamable HTTP.</p>
      </div>
    </section>

    <section class="section" id="tools">
      <div class="shell">
        <div class="section-head"><div class="section-kicker">02 / Tool directory</div><h2>Six tools. Each with a clear job.</h2><p class="section-intro">The assistant selects the tool that best matches your request. Structured search is recommended when role, location and country are known.</p></div>
        <div class="tool-list">
          <article class="tool-item"><span class="tool-index">01</span><div class="tool-content"><code>search_jobs</code><p>Search by role, city or region, country, employment type, salary range and company. Returns paginated matches and a filtered NvoidAI search link.</p><span class="tool-type">Structured search</span></div></article>
          <article class="tool-item"><span class="tool-index">02</span><div class="tool-content"><code>get_job</code><p>Retrieve one job by its identifier, including its available description, key details and NvoidAI destination.</p><span class="tool-type">Job detail</span></div></article>
          <article class="tool-item"><span class="tool-index">03</span><div class="tool-content"><code>recommend_jobs</code><p>Rank opportunities against the role, location, compensation and other preferences supplied in the request.</p><span class="tool-type">Matching</span></div></article>
          <article class="tool-item"><span class="tool-index">04</span><div class="tool-content"><code>coverage</code><p>Check the countries and job counts currently reported by the NvoidAI index before searching a market.</p><span class="tool-type">Market coverage</span></div></article>
          <article class="tool-item"><span class="tool-index">05</span><div class="tool-content"><code>search</code><p>Run a free-text search for AI clients that use a simple search-and-results interface.</p><span class="tool-type">Free-text search</span></div></article>
          <article class="tool-item"><span class="tool-index">06</span><div class="tool-content"><code>fetch</code><p>Fetch the job record associated with an identifier returned by the search tool.</p><span class="tool-type">Record retrieval</span></div></article>
        </div>
      </div>
    </section>

    <section class="section" id="how-it-works">
      <div class="shell">
        <div class="section-head"><div class="section-kicker">03 / Request flow</div><h2>From a question to a NvoidAI job page.</h2><p class="section-intro">Your AI assistant stays in control of the conversation. NvoidAI Connect handles the tool request and returns structured job information with NvoidAI links.</p></div>
        <div class="architecture">
          <article class="architecture-item"><strong>Your AI application</strong><p>You describe a role, location or preference. The assistant turns the request into an MCP tool call.</p></article>
          <article class="architecture-item"><strong>NvoidAI Connect</strong><p>The MCP server receives the request and securely calls the NvoidAI job service using its server-side configuration.</p></article>
          <article class="architecture-item"><strong>NvoidAI job index</strong><p>Job information is returned to the assistant with tracked links to NvoidAI detail and search pages.</p></article>
        </div>
        <div class="destination"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 15 15 5M6 5h9v9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span><strong>NvoidAI is the candidate destination.</strong><p>Each job result opens its NvoidAI detail page first. Candidates review the opportunity there and continue using the employer application action available on that page. The MCP server does not submit applications or send users directly to external job boards.</p></span></div>
      </div>
    </section>

    <section class="section" id="security">
      <div class="shell security-layout">
        <div class="section-head"><div class="section-kicker">04 / Security and boundaries</div><h2>Designed for discovery, not account actions.</h2><p class="section-intro">The exposed tools are intentionally limited to finding and retrieving public job information. They do not perform candidate or employer actions.</p></div>
        <div class="security-list">
          <article class="security-item"><span class="security-icon"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3.5 5.5h13m-13 4h13m-13 4h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span><span><strong>Read-only tools</strong><p>Search and retrieval only. No job applications are submitted and no candidate or employer records are changed.</p></span></article>
          <article class="security-item"><span class="security-icon"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="4" y="8.5" width="12" height="9" rx="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M7 8.5V6a3 3 0 0 1 6 0v2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span><span><strong>Server-side credentials</strong><p>The agent API credential is used by the server for upstream requests. It is not returned in tool results or placed in browser code.</p></span></article>
          <article class="security-item"><span class="security-icon"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 5.5h14v10H3z" stroke="currentColor" stroke-width="1.5"/><path d="m3.5 6 6.5 5 6.5-5" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span><span><strong>Configurable endpoint access</strong><p>Deployments can require an MCP bearer key. When access is restricted, configure the key in the AI client's supported authorization settings.</p></span></article>
          <article class="security-item"><span class="security-icon"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 2.5v3m0 9v3m7.5-7.5h-3m-9 0h-3M15.3 4.7l-2.1 2.1m-6.4 6.4-2.1 2.1m10.6 0-2.1-2.1m-6.4-6.4L4.7 4.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="10" cy="10" r="3" stroke="currentColor" stroke-width="1.5"/></svg></span><span><strong>Request controls</strong><p>The server applies a per-client request limit. Public deployments should use HTTPS and keep environment credentials private.</p></span></article>
        </div>
      </div>
    </section>

    <section class="section" id="faq">
      <div class="shell">
        <div class="section-head"><div class="section-kicker">05 / FAQ</div><h2>Good to know before you connect.</h2><p class="section-intro">The practical details about job applications, supported clients and job-search coverage.</p></div>
        <div class="faq-grid">
          <details><summary>Does NvoidAI Connect apply to jobs for me?</summary><p>No. It discovers jobs and retrieves their information. Open the NvoidAI job page to review the details and continue using the employer application action available there.</p></details>
          <details><summary>Do I need to share an NvoidAI API key?</summary><p>No. The agent API credential remains on the NvoidAI Connect server. Some deployments may require a separate MCP bearer key for endpoint access.</p></details>
          <details><summary>Which countries can I search?</summary><p>Coverage changes as the index is updated. Ask the assistant to use the coverage tool to check current country availability and job counts.</p></details>
          <details><summary>Why do job links open NvoidAI?</summary><p>NvoidAI is the destination for results returned by this connector. Job details and the employer application action are available from the NvoidAI job page.</p></details>
          <details><summary>What if no matching jobs are returned?</summary><p>Try a broader title, a nearby city or state, or remove restrictive salary and employment-type filters. Check market coverage before searching a new country.</p></details>
          <details><summary>Does every AI assistant support this endpoint?</summary><p>The client must support remote MCP connections over Streamable HTTP. Availability and setup can also depend on its product, plan and workspace settings.</p></details>
        </div>
      </div>
    </section>

    <section class="shell bottom-cta">
      <div><h2>Bring your job search to NvoidAI.</h2><p>Connect a compatible assistant. Discover opportunities. Continue on NvoidAI.</p></div>
      <a href="https://nvoidai.com/en-in/jobs">Explore jobs <span aria-hidden="true">↗</span></a>
    </section>
  </main>

  <footer class="site-footer">
    <div class="shell footer-inner">
      <a class="footer-brand" href="https://nvoidai.com/"><img src="${logo}" alt=""><span>NvoidAI Connect</span></a>
      <span class="footer-meta">© ${new Date().getFullYear()} NvoidAI</span>
      <nav class="footer-links" aria-label="Footer navigation"><a href="https://nvoidai.com/">NvoidAI home</a><a href="https://nvoidai.com/en-in/jobs">Browse jobs</a><a href="https://nvoidai.com/mcp/info">MCP information</a></nav>
    </div>
  </footer>
  <script>
    (function(){
      function copyText(value,button,status,success,fallback){
        function copied(){button.textContent=success;status.textContent=success;window.setTimeout(function(){button.textContent=fallback;},1700);}
        if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(value).then(copied).catch(function(){status.textContent="Clipboard access is unavailable. Select and copy the text manually.";});return;}
        var area=document.createElement("textarea");area.value=value;area.setAttribute("readonly","");area.style.position="fixed";area.style.opacity="0";area.style.pointerEvents="none";document.body.appendChild(area);area.select();
        try{if(document.execCommand("copy"))copied();else status.textContent="Select and copy the text manually.";}catch(error){status.textContent="Select and copy the text manually.";}
        document.body.removeChild(area);
      }
      var endpoint=document.getElementById("endpoint"),copyButton=document.getElementById("copy-url"),copyStatus=document.getElementById("copy-status");
      if(endpoint&&copyButton&&copyStatus)copyButton.addEventListener("click",function(){copyText(endpoint.textContent||"",copyButton,copyStatus,"Endpoint copied","Copy endpoint");});
      var prompt=document.getElementById("sample-prompt"),promptButton=document.getElementById("copy-prompt"),promptStatus=document.getElementById("prompt-status");
      if(prompt&&promptButton&&promptStatus)promptButton.addEventListener("click",function(){copyText(prompt.textContent||"",promptButton,promptStatus,"Prompt copied","Copy example prompt");});
    })();
  </script>
</body>
</html>`;
}
