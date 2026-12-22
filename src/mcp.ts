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

/** One MCP call never waits forever: 60 s unless SIC_MCP_TIMEOUT_MS says otherwise. */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;

/**
 * Timeout for one MCP call in ms. `SIC_MCP_TIMEOUT_MS` must be a positive
 * number; unset, empty or invalid values fall back to the 60 s default (a
 * timeout is a safety net, so a typo must not disable it).
 */
export function mcpTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SIC_MCP_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_MCP_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MCP_TIMEOUT_MS;
}

/**
 * Raw MCP call result: the SDK returns a union (text content or a tool result),
 * and only the text content and the error flag are read here.
 */
export type McpRawResult = {
  content?: unknown;
  isError?: boolean;
  [key: string]: unknown;
};

/** The slice of the MCP client the caller uses; a test can supply it without a server. */
export type McpClientLike = {
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { timeout?: number },
  ): Promise<McpRawResult>;
  close(): Promise<void>;
};

export type McpCallerDeps = {
  /** Connects a client; defaults to a stdio client for `npx -y sic-escrow-mcp`. */
  connect?: () => Promise<McpClientLike>;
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

async function connectStdio(options: SicMcpOptions): Promise<McpClientLike> {
  const transport = new StdioClientTransport(sicMcpServerParams(options));
  const client = new Client({ name: "sic-elizaos-plugin", version: "0.0.1" });
  await client.connect(transport);
  return client;
}

export async function createStdioMcpCaller(options: SicMcpOptions = {}, deps: McpCallerDeps = {}): Promise<McpToolCaller> {
  const timeout = mcpTimeoutMs({ ...process.env, ...options.env });
  const client = deps.connect ? await deps.connect() : await connectStdio(options);
  return {
    async listTools(): Promise<string[]> {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    },
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
      const content = (result.content ?? []) as { type: string; text?: string }[];
      const text = content.map((item) => item.text ?? "").join("\n");
      return { text, isError: Boolean(result.isError) };
    },
    async close(): Promise<void> {
      await client.close();
    },
  };
}
