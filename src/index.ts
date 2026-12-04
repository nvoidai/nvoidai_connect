import { config } from "./config.js";
import { createApp } from "./http.js";

if (!config.agentApiKey) console.warn("warning: AGENT_API_KEY is empty. The agent API will refuse every request unless it runs without keys (development only).");
const server = createApp(config).listen(config.port, config.host, () => console.log(`nvoid connect (MCP) on :${config.port}  ->  ${config.agentBaseUrl}  (${config.mcpKeys.length ? "private, keys required" : "public, no key needed"})`));
const stop = (sig: string) => { console.log(`${sig}: shutting down`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); };
process.on("SIGINT", () => stop("SIGINT")); process.on("SIGTERM", () => stop("SIGTERM"));
process.on("unhandledRejection", (e) => console.error("unhandled:", e));
