import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentClient } from "./agent.js";
import { config } from "./config.js";
import { buildServer } from "./tools.js";

// For clients that start the server themselves (Claude Desktop, Cursor ...). stdout carries the protocol, so every log goes to stderr.
console.log = (...a: unknown[]) => console.error(...a);
await buildServer(new AgentClient(config), config).connect(new StdioServerTransport());
console.error(`nvoid-jobs MCP server running on stdio  ->  ${config.agentBaseUrl}`);
