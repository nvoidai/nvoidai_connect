import type { Config } from "./config.js";

/** An error the model can act on (a bad filter value) versus one it cannot (the agent is down, the key is wrong). */
export class AgentError extends Error {
  constructor(public status: number, public code: string, message: string, public userFacing: boolean) { super(message); }
}

export interface Job {
  id: string; title: string; company: string | null;
  location: { raw: string; city: string | null; state: string | null; country: string | null; countryName: string | null };
  remote: boolean; workMode: string | null; jobType: string | null; level: string | null; experience: { min: number; max: number } | null; noticePeriodDays: number | null;
  salary: { label: string } | null; skills: string[]; summary: string; postedAt: string | null; firstSeen: string; validThrough: string | null;
  source: { id: string; name: string }; url: string; applyUrl: string;
}
export interface SearchResult { page: number; size: number; total: number; totalPages: number; hasNext: boolean; hasPrev: boolean; jobs: Job[]; meta?: { notes?: string[] } }
export interface Match { score: number; reasons: string[] }
export interface RecommendResult { page: number; size: number; total: number; totalPages: number; hasNext: boolean; jobs: (Job & { match: Match })[]; meta?: { notes?: string[] } }
export interface JobDetail extends Job { description?: string }
export interface Stats { countries?: { code: string; name: string; jobs: number }[] }

type Query = Record<string, string | number | undefined>;

/** The Nvoid agent API (GET /agent/crawl, /agent/crawl/jobs/{id}, /agent/recommend, /agent/stats), with the server-side key and a short in-memory cache. */
export class AgentClient {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(private cfg: Pick<Config, "agentBaseUrl" | "agentApiKey" | "cacheSeconds" | "requestTimeoutMs">, private fetchImpl: typeof fetch = fetch) {}

  private async get<T>(path: string, query: Query = {}, cacheSeconds = this.cfg.cacheSeconds): Promise<T> {
    const qs = new URLSearchParams(); for (const [key, v] of Object.entries(query)) if (v !== undefined && v !== "") qs.set(key, String(v));
    const url = `${this.cfg.agentBaseUrl}${path}${qs.size ? `?${qs}` : ""}`;
    const hit = this.cache.get(url);
    if (hit && Date.now() - hit.at < cacheSeconds * 1000) return hit.value as T;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { accept: "application/json", ...(this.cfg.agentApiKey ? { "x-api-key": this.cfg.agentApiKey } : {}) }, signal: AbortSignal.timeout(this.cfg.requestTimeoutMs) });
    } catch (e) { throw new AgentError(502, "agent_unreachable", `could not reach the agent API: ${(e as Error).message}`, false); }
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (!res.ok) {
      const code = body?.error?.code ?? `http_${res.status}`, msg = body?.error?.message ?? `the agent API answered ${res.status}`;
      // a 400 is the caller's mistake (unknown country, bad salary ...): say so. 401/429/5xx are ours to fix: keep the details in the log.
      throw new AgentError(res.status, code, msg, res.status === 400 || res.status === 404);
    }
    if (cacheSeconds > 0) { if (this.cache.size > 500) this.cache.clear(); this.cache.set(url, { at: Date.now(), value: body }); }
    return body as T;
  }
  search = (q: Query) => this.get<SearchResult>("/agent/crawl", q);
  job = (id: string) => this.get<JobDetail>(`/agent/crawl/jobs/${encodeURIComponent(id)}`, {}, 60);
  recommend = (q: Query) => this.get<RecommendResult>("/agent/recommend", q, 0);
  stats = () => this.get<Stats>("/agent/stats", {}, 300);
}
