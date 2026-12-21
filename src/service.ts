// ElizaOS service owning the SIC MCP stdio client. The action reads it from
// the runtime, so a real agent and a unit test share the same code path.
// Every call goes through the client-side guards (allowlist, spend cap,
// mainnet gate, redaction) before it reaches the MCP caller.
import { Service, type IAgentRuntime } from "@elizaos/core";
import { guardedCall, type GuardOptions } from "./guards.js";
import { createStdioMcpCaller, type McpToolCaller, type McpToolResult, type SicMcpOptions } from "./mcp.js";

export const SIC_MCP_SERVICE = "sic_mcp";

export class SicMcpService extends Service {
  static serviceType = SIC_MCP_SERVICE;
  capabilityDescription =
    "SIC USDC task escrow over MCP (stdio to `npx -y sic-escrow-mcp`). Read-only unless SIC_MCP_ALLOW_WRITES=true on the server.";

  private caller: McpToolCaller | null = null;
  private guards: GuardOptions;

  constructor(runtime?: IAgentRuntime, caller?: McpToolCaller, guards: GuardOptions = {}) {
    super(runtime);
    this.caller = caller ?? null;
    this.guards = guards;
  }

  static async start(runtime: IAgentRuntime, options: SicMcpOptions = {}): Promise<Service> {
    const caller = await createStdioMcpCaller(options);
    return new SicMcpService(runtime, caller, { env: { ...process.env, ...options.env } });
  }

  async stop(): Promise<void> {
    const caller = this.caller;
    this.caller = null;
    await caller?.close();
  }

  async callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.caller) throw new Error("SIC MCP client is not connected.");
    return guardedCall(this.caller, name, args ?? {}, this.guards);
  }
}
