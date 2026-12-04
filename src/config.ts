try { process.loadEnvFile(".env"); } catch { /* no .env file: real environment variables are used */ }
const e = process.env;
const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export interface Config {
  port: number; host: string; publicBaseUrl: string; agentBaseUrl: string; agentApiKey: string; mcpKeys: string[];
  ratePerMinute: number; maxPage: number; maxSize: number; cacheSeconds: number; trustProxy: string; requestTimeoutMs: number;
}
export const loadConfig = (env: NodeJS.ProcessEnv = e): Config => ({
  port: num(env.PORT, 3200), host: env.HOST ?? "0.0.0.0",
  publicBaseUrl: (env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
  agentBaseUrl: (env.AGENT_BASE_URL ?? "https://agent.nvoidai.com").replace(/\/+$/, ""),
  agentApiKey: env.AGENT_API_KEY ?? "",
  mcpKeys: list(env.MCP_KEYS),
  ratePerMinute: num(env.RATE_PER_MINUTE, 60), maxPage: num(env.MAX_PAGE, 40), maxSize: num(env.MAX_SIZE, 25), cacheSeconds: num(env.CACHE_SECONDS, 30),
  trustProxy: env.TRUST_PROXY ?? "", requestTimeoutMs: num(env.REQUEST_TIMEOUT_MS, 15_000),
});
export const config = loadConfig();
