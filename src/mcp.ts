// Minimal MCP caller abstraction: the ElizaOS action talks to this interface,
// so the handler can be unit-tested on a mock without spawning a server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";

export type McpToolResult = { text: string; isError: boolean };

export interface McpToolCaller {
  listTools(): Promise<string[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
  /** Closes the underlying client/transport so the stdio child process does not leak. */
  close(): Promise<void>;
}

export type SicMcpOptions = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

/** stdio params for `npx -y sic-escrow-mcp`; env is inherited so SIC_RPC_URL etc. reach the server. */
export function sicMcpServerParams(options: SicMcpOptions = {}): StdioServerParameters {
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...options.env }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    command: options.command ?? "npx",
    args: options.args ?? ["-y", "sic-escrow-mcp"],
    env,
  };
}

export async function createStdioMcpCaller(options: SicMcpOptions = {}): Promise<McpToolCaller> {
  const transport = new StdioClientTransport(sicMcpServerParams(options));
  const client = new Client({ name: "sic-elizaos-plugin", version: "0.0.1" });
  await client.connect(transport);
  return {
    async listTools(): Promise<string[]> {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    },
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
      const result = await client.callTool({ name, arguments: args });
      const content = (result.content ?? []) as { type: string; text?: string }[];
      const text = content.map((item) => item.text ?? "").join("\n");
      return { text, isError: Boolean(result.isError) };
    },
    async close(): Promise<void> {
      await client.close();
    },
  };
}
