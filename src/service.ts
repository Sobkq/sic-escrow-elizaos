// ElizaOS service owning the SIC MCP stdio client. The action reads it from
// the runtime, so a real agent and a unit test share the same code path.
import { Service, type IAgentRuntime } from "@elizaos/core";
import { createStdioMcpCaller, type McpToolCaller, type McpToolResult, type SicMcpOptions } from "./mcp.js";

export const SIC_MCP_SERVICE = "sic_mcp";

export class SicMcpService extends Service {
  static serviceType = SIC_MCP_SERVICE;
  capabilityDescription =
    "SIC USDC task escrow over MCP (stdio to `npx -y sic-escrow-mcp`). Read-only unless SIC_MCP_ALLOW_WRITES=true on the server.";

  private caller: McpToolCaller | null = null;

  constructor(runtime?: IAgentRuntime, caller?: McpToolCaller) {
    super(runtime);
    this.caller = caller ?? null;
  }

  static async start(runtime: IAgentRuntime, options: SicMcpOptions = {}): Promise<Service> {
    const caller = await createStdioMcpCaller(options);
    return new SicMcpService(runtime, caller);
  }

  async stop(): Promise<void> {
    const caller = this.caller;
    this.caller = null;
    await caller?.close();
  }

  async callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.caller) throw new Error("SIC MCP client is not connected.");
    return this.caller.callTool(name, args);
  }
}
