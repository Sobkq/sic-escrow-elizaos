// Minimal MCP caller abstraction: the ElizaOS action talks to this interface,
// so the handler can be unit-tested on a mock without spawning a server.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  env?: NodeJS.ProcessEnv;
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
  /** Connects a client; defaults to a stdio client for the pinned local sic-escrow-mcp. */
  connect?: () => Promise<McpClientLike>;
};

export const SIC_MCP_PACKAGE = "sic-escrow-mcp";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Entry point of the pinned `sic-escrow-mcp` installed in this package's
 * node_modules (the bin from its manifest), so the plugin never fetches a
 * floating latest version from the network at call time.
 */
export function sicMcpEntry(): string {
  const manifestPath = path.join(PACKAGE_ROOT, "node_modules", SIC_MCP_PACKAGE, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`${SIC_MCP_PACKAGE} is not installed. Run npm ci in ${PACKAGE_ROOT}.`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: string | Record<string, string> };
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[SIC_MCP_PACKAGE];
  if (!bin) throw new Error(`${SIC_MCP_PACKAGE} declares no "${SIC_MCP_PACKAGE}" bin.`);
  const entry = path.resolve(path.dirname(manifestPath), bin);
  if (!existsSync(entry)) throw new Error(`${SIC_MCP_PACKAGE} entry ${entry} is missing. Run npm ci.`);
  return entry;
}

/**
 * Env names a child process needs to start at all (Windows system vars, POSIX
 * home/temp/locale). Everything else is dropped: the MCP server gets SIC_*
 * configuration plus this allowlist, never the agent's whole environment.
 */
const CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "OS",
  "LANG",
  "LC_ALL",
  "SHELL",
  "USER",
  "LOGNAME",
  "TZ",
]);

/** Only allowed env reaches the MCP child: SIC_* plus the system allowlist. */
export function mcpChildEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name.startsWith("SIC_") || CHILD_ENV_ALLOWLIST.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}

/** stdio params for the pinned local sic-escrow-mcp over node; only allowed env is forwarded. */
export function sicMcpServerParams(options: SicMcpOptions = {}): StdioServerParameters {
  return {
    command: options.command ?? process.execPath,
    args: options.args ?? [sicMcpEntry()],
    env: mcpChildEnv({ ...process.env, ...options.env }),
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
