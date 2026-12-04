import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, type Config } from "../src/config.js";
import { createApp } from "../src/http.js";

// ---- a mock of the Nvoid agent API (shapes follow its README)
const KEY = "agent-secret-key-123";
const JOB_DETAIL_URL = "https://nvoidai.com/job/java-developer-1-at-acme-pvt-ltd-pune-a000000000000001?utm_source=nvoidai_mcp&utm_medium=referral&utm_campaign=ai_job_discovery&utm_content=a000000000000001";
const JOB_SEARCH_URL = "https://nvoidai.com/en-in/jobs?q=java+developer&location=Pune&company=acme&jobType=full-time&salary=10-20&utm_source=nvoidai_mcp&utm_medium=referral&utm_campaign=ai_job_discovery";
const job = (n: number, extra: object = {}) => ({
  id: `a${String(n).padStart(15, "0")}`, title: `Java Developer ${n}`, company: "Acme Pvt Ltd",
  location: { raw: "Pune, Maharashtra, India", city: "Pune", state: "Maharashtra", country: "IN", countryName: "India" },
  remote: false, workMode: "hybrid", jobType: "full-time", level: "mid", experience: { min: 3, max: 6 }, noticePeriodDays: 30,
  salary: { label: "₹12–18 LPA" }, skills: ["Java", "Spring Boot"], summary: "Build services with Java.", postedAt: new Date().toISOString(), firstSeen: new Date().toISOString(), validThrough: null,
  source: { id: "greenhouse", name: "greenhouse" }, url: `https://boards.example/acme/${n}`, applyUrl: `https://boards.example/acme/${n}/apply`, ...extra,
});
const seen: { path: string; query: URLSearchParams; key?: string }[] = [];
const agentErr = (res: http.ServerResponse, status: number, code: string, message: string) => { res.statusCode = status; res.end(JSON.stringify({ error: { code, message } })); };
const agent = http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://x"); res.setHeader("content-type", "application/json");
  seen.push({ path: u.pathname, query: u.searchParams, key: req.headers["x-api-key"] as string | undefined });
  if (req.headers["x-api-key"] !== KEY) return agentErr(res, 401, "unauthorized", "missing or wrong API key");
  if (u.pathname === "/agent/crawl") {
    if (u.searchParams.get("country") === "ZZ") return agentErr(res, 400, "invalid_country", 'country "ZZ" is not covered: use one of IN, US');
    const none = u.searchParams.get("jobTitle") === "underwater basket weaver";
    const jobs = none ? [] : [job(1), job(2)];
    return void res.end(JSON.stringify({ page: Number(u.searchParams.get("page") ?? 0), size: Number(u.searchParams.get("size") ?? 50), total: none ? 0 : 42, totalPages: none ? 0 : 21, hasNext: !none, hasPrev: false, jobs, meta: { notes: [] } }));
  }
  if (u.pathname === "/agent/crawl/jobs/a000000000000001") return void res.end(JSON.stringify({ ...job(1), description: "Full description: Java, Spring Boot, PostgreSQL." }));
  if (u.pathname.startsWith("/agent/crawl/jobs/")) return agentErr(res, 404, "not_found", "no such job: it may have been closed or removed");
  if (u.pathname === "/agent/recommend") return void res.end(JSON.stringify({ asOf: new Date().toISOString(), page: 0, size: 10, total: 1, totalPages: 1, hasNext: false, jobs: [{ ...job(3), match: { score: 91, reasons: ["Matches your job title", "In Pune"] } }], meta: { notes: [] } }));
  if (u.pathname === "/agent/stats") return void res.end(JSON.stringify({ countries: [{ code: "IN", name: "India", jobs: 1234 }, { code: "US", name: "United States", jobs: 99 }, { code: "SG", name: "Singapore", jobs: 0 }] }));
  agentErr(res, 404, "not_found", "unknown endpoint");
});

let agentUrl = "";
const servers: http.Server[] = [];
async function start(over: Record<string, string> = {}, agentBase = agentUrl): Promise<{ url: string; cfg: Config }> {
  const cfg = loadConfig({ AGENT_BASE_URL: agentBase, AGENT_API_KEY: KEY, CACHE_SECONDS: "0", RATE_PER_MINUTE: "1000", ...over } as NodeJS.ProcessEnv);
  const s = createApp(cfg).listen(0, "127.0.0.1"); servers.push(s); await new Promise((r) => s.once("listening", r));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, cfg };
}
async function connect(url: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers } }));
  return client;
}
const text = (r: any) => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

before(async () => { await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r)); agentUrl = `http://127.0.0.1:${(agent.address() as { port: number }).port}`; });
after(() => { agent.close(); for (const s of servers) s.close(); });

describe("public MCP server", () => {
  it("connects without any key and lists six read-only tools", async () => {
    const { url } = await start(); const c = await connect(url);
    const { tools } = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["coverage", "fetch", "get_job", "recommend_jobs", "search", "search_jobs"]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} must be read-only`);
    assert.match(c.getInstructions() ?? "", /apply link/);
    await c.close();
  });

  it("search_jobs passes the same filters to /agent/crawl with the server-side key and returns readable results", async () => {
    const { url } = await start(); const c = await connect(url); seen.length = 0;
    const r: any = await c.callTool({ name: "search_jobs", arguments: { jobTitle: "java developer", location: "Pune", country: "IN", jobType: "full-time", salary: "10-20", companyName: "acme", page: 0, size: 10 } });
    const call = seen.find((s) => s.path === "/agent/crawl")!;
    assert.equal(call.key, KEY);
    assert.deepEqual(Object.fromEntries(call.query), { jobTitle: "java developer", location: "Pune", country: "IN", jobType: "full-time", salary: "10-20", companyName: "acme", page: "0", size: "10" });
    assert.match(text(r), /42 jobs found \(page 1 of 21\)/); assert.match(text(r), /Java Developer 1 — Acme Pvt Ltd · Pune, Maharashtra, India · ₹12–18 LPA/);
    assert.ok(text(r).includes("apply on NvoidAI: " + JOB_DETAIL_URL)); assert.ok(text(r).includes("Browse matching jobs on NvoidAI: " + JOB_SEARCH_URL)); assert.match(text(r), /Source: NvoidAI/); assert.doesNotMatch(text(r), /greenhouse/); assert.equal(r.structuredContent.jobs[0].source, "NvoidAI"); assert.equal(r.structuredContent.jobs[0].provider, "NvoidAI"); assert.match(text(r), /call again with page=1/);
    assert.equal(r.structuredContent.total, 42); assert.equal(r.structuredContent.jobs.length, 2); assert.equal(r.structuredContent.jobs[0].applyUrl, "https://nvoidai.com/job/java-developer-1-at-acme-pvt-ltd-pune-a000000000000001"); assert.equal(r.structuredContent.jobs[0].url, "https://nvoidai.com/job/java-developer-1-at-acme-pvt-ltd-pune-a000000000000001");
    await c.close();
  });

  it("explains an empty result and a wrong filter so the model can correct itself", async () => {
    const { url } = await start(); const c = await connect(url);
    const none: any = await c.callTool({ name: "search_jobs", arguments: { jobTitle: "underwater basket weaver" } });
    assert.ok(!none.isError); assert.match(text(none), /No jobs found/);
    const bad: any = await c.callTool({ name: "search_jobs", arguments: { jobTitle: "java", country: "ZZ" } });
    assert.equal(bad.isError, true); assert.match(text(bad), /invalid_country/);
    await c.close();
  });

  it("caps page size and page number so the index cannot be downloaded through it", async () => {
    const { url } = await start({ MAX_SIZE: "25", MAX_PAGE: "40" }); const c = await connect(url); seen.length = 0;
    for (const args of [{ jobTitle: "java", size: 100 }, { jobTitle: "java", page: 41 }]) {
      const r: any = await c.callTool({ name: "search_jobs", arguments: args }).catch((e) => ({ isError: true, content: [{ type: "text", text: String(e) }] }));
      assert.equal(r.isError, true, JSON.stringify(args));
    }
    assert.equal(seen.filter((s) => s.path === "/agent/crawl").length, 0, "nothing may reach the agent");
    await c.close();
  });

  it("get_job returns the full description; an unknown id is a clear error", async () => {
    const { url } = await start(); const c = await connect(url);
    const r: any = await c.callTool({ name: "get_job", arguments: { id: "a000000000000001" } });
    assert.match(text(r), /Full description: Java, Spring Boot, PostgreSQL\./); assert.match(text(r), /Source: NvoidAI/); assert.ok(text(r).includes("Open on NvoidAI: " + JOB_DETAIL_URL)); assert.ok(text(r).includes("Browse jobs: https://nvoidai.com/en-in/jobs?q=Java+Developer+1&location=Pune&utm_source=nvoidai_mcp&utm_medium=referral&utm_campaign=ai_job_discovery")); assert.doesNotMatch(text(r), /boards\.example/); assert.equal(r.structuredContent.source, "NvoidAI"); assert.equal(r.structuredContent.provider, "NvoidAI"); assert.equal(r.structuredContent.applyUrl, JOB_DETAIL_URL); assert.match(r.structuredContent.searchUrl, /^https:\/\/nvoidai\.com\/en-in\/jobs\?/);
    const missing: any = await c.callTool({ name: "get_job", arguments: { id: "b000000000000009" } });
    assert.equal(missing.isError, true); assert.match(text(missing), /not_found/);
    const malformed: any = await c.callTool({ name: "get_job", arguments: { id: "nope" } }).catch((e) => ({ isError: true, content: [{ type: "text", text: String(e) }] }));
    assert.equal(malformed.isError, true);
    await c.close();
  });

  it("recommend_jobs shows the fit and the reasons; coverage lists only countries that hold jobs", async () => {
    const { url } = await start(); const c = await connect(url); seen.length = 0;
    const r: any = await c.callTool({ name: "recommend_jobs", arguments: { jobTitle: "java developer", location: "Pune", country: "IN", salary: "10-20", noticePeriod: "30 days" } });
    assert.match(text(r), /fit 91\/100: Matches your job title; In Pune/); assert.equal(r.structuredContent.jobs[0].match.score, 91); assert.match(r.structuredContent.searchUrl, /^https:\/\/nvoidai\.com\/en-in\/jobs\?/); assert.match(text(r), /Browse matching jobs on NvoidAI:/);
    assert.equal(seen.find((s) => s.path === "/agent/recommend")!.query.get("noticePeriod"), "30 days");
    const cov: any = await c.callTool({ name: "coverage", arguments: {} });
    assert.match(text(cov), /IN {2}India: 1234 jobs/); assert.doesNotMatch(text(cov), /Singapore/);
    await c.close();
  });

  it("requires at least one role, location or country before requesting recommendations", async () => {
    const { url } = await start(); const c = await connect(url); seen.length = 0;
    const r: any = await c.callTool({ name: "recommend_jobs", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /at least one of jobTitle, location, or country/);
    assert.equal(seen.some((s) => s.path === "/agent/recommend"), false);
    await c.close();
  });

  it("offers the search and fetch tools ChatGPT connectors expect (one JSON text item each)", async () => {
    const { url } = await start(); const c = await connect(url);
    const s: any = await c.callTool({ name: "search", arguments: { query: "java developer in pune" } });
    const parsed = JSON.parse(text(s)); assert.equal(parsed.results.length, 2); assert.deepEqual(Object.keys(parsed.results[0]).sort(), ["applyUrl", "id", "provider", "searchUrl", "source", "title", "url"]); assert.equal(parsed.results[0].source, "NvoidAI"); assert.equal(parsed.results[0].provider, "NvoidAI"); assert.equal(parsed.results[0].url, JOB_DETAIL_URL); assert.equal(parsed.results[0].applyUrl, parsed.results[0].url); assert.match(parsed.results[0].searchUrl, /^https:\/\/nvoidai\.com\/en-in\/jobs\?/);
    const f: any = await c.callTool({ name: "fetch", arguments: { id: parsed.results[0].id } });
    const doc = JSON.parse(text(f)); assert.equal(doc.id, "a000000000000001"); assert.match(doc.text, /Spring Boot/); assert.equal(doc.url, JOB_DETAIL_URL); assert.equal(doc.applyUrl, doc.url); assert.match(doc.searchUrl, /^https:\/\/nvoidai\.com\/en-in\/jobs\?/);
    await c.close();
  });

  it("never reveals the agent key or address, even when the agent is down or refuses the key", async () => {
    const wrongKey = await start({ AGENT_API_KEY: "wrong" }); const c1 = await connect(wrongKey.url);
    const r1: any = await c1.callTool({ name: "search_jobs", arguments: { jobTitle: "java" } });
    assert.equal(r1.isError, true); assert.doesNotMatch(text(r1), /unauthorized|wrong|agent-secret|127\.0\.0\.1/); assert.match(text(r1), /temporarily unavailable/);
    await c1.close();
    const down = await start({}, "http://127.0.0.1:1"); const c2 = await connect(down.url);
    const r2: any = await c2.callTool({ name: "search_jobs", arguments: { jobTitle: "java" } });
    assert.equal(r2.isError, true); assert.doesNotMatch(text(r2), /127\.0\.0\.1|ECONNREFUSED|agent-secret/);
    await c2.close();
  });

  it("serves the landing page and /health without a key, and nothing else leaks the key", async () => {
    const { url } = await start({ MCP_KEYS: "private-1", PUBLIC_BASE_URL: "https://connect.example.com/" });
    const page = await (await fetch(`${url}/mcp`, { headers: { accept: "text/html" } })).text();
    assert.match(page, /http:\/\/127\.0\.0\.1:/); assert.match(page, /NvoidAI Connect — Job discovery for your AI/); assert.match(page, /Copy endpoint/); assert.doesNotMatch(page, new RegExp(KEY));
    assert.match(page, /favicon\.ico\?v=4/); assert.match(page, /favicon-96x96\.png\?v=4/); assert.match(page, /apple-touch-icon\.png\?v=4/);
    assert.match(page, /Your AI assistant/); assert.match(page, /Six tools/); assert.match(page, /NvoidAI is the candidate destination/); assert.match(page, /Copy example prompt/); assert.match(page, /Security and boundaries/); assert.match(page, /max-width:900px/); assert.match(page, /max-width:620px/); assert.match(page, /max-width:360px/); assert.match(page, /min\\(calc\\(100% - 48px\\),700px\\)/);
    const slashPage = await fetch(`${url}/mcp/`, { headers: { accept: "text/html" }, redirect: "manual" }); assert.equal(slashPage.status, 200); assert.match(await slashPage.text(), /NvoidAI Connect — Job discovery for your AI/);
    assert.equal((await fetch(`${url}/health`)).status, 200);
    const logo = await fetch(`${url}/mcp/assets/logo.svg`); assert.equal(logo.status, 200); assert.match(await logo.text(), /<svg/);
    const manifest = await fetch(`${url}/mcp/assets/site.webmanifest`); assert.equal(manifest.status, 200); assert.match(await manifest.text(), /NvoidAI Connect/);
    const info = await (await fetch(`${url}/mcp/info`)).json(); assert.equal(info.authentication, "Authorization: Bearer <key>"); assert.equal(info.name, "nvoidai-connect"); assert.equal(info.title, "NvoidAI"); assert.equal(info.mcp, `${url}/mcp`); assert.equal(info.tools.length, 6);
    const sse = await fetch(`${url}/mcp`, { headers: { accept: "text/event-stream", authorization: "Bearer private-1" } }); assert.equal(sse.status, 405);
  });

  it("can be made private with MCP_KEYS", async () => {
    const { url } = await start({ MCP_KEYS: "private-1,private-2" });
    const post = (h: Record<string, string>) => fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal((await post({})).status, 401); assert.equal((await post({ authorization: "Bearer nope" })).status, 401);
    assert.equal((await post({ authorization: "Bearer private-2" })).status, 200);
    const c = await connect(url, { authorization: "Bearer private-1" }); assert.equal((await c.listTools()).tools.length, 6); await c.close();
  });

  it("rate-limits each client", async () => {
    const { url } = await start({ RATE_PER_MINUTE: "3" });
    const post = () => fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const codes: number[] = []; for (let i = 0; i < 5; i++) codes.push((await post()).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  });

  it("answers repeat searches from memory inside the cache window", async () => {
    const { url } = await start({ CACHE_SECONDS: "30" }); const c = await connect(url); seen.length = 0;
    for (let i = 0; i < 3; i++) await c.callTool({ name: "search_jobs", arguments: { jobTitle: "cached query" } });
    assert.equal(seen.filter((s) => s.path === "/agent/crawl").length, 1);
    await c.close();
  });
});



