// Shared test doubles: a mock MCP caller and a minimal runtime stub. No
// server, no chain, no keys - actions only see these interfaces.
import type { IAgentRuntime, Memory } from "@elizaos/core";
import type { GuardOptions } from "../src/guards.js";
import type { McpToolCaller, McpToolResult } from "../src/mcp.js";
import { SIC_MCP_SERVICE, SicMcpService } from "../src/service.js";

export type Call = { name: string; args?: Record<string, unknown> };

export type MockCaller = McpToolCaller & { calls: Call[]; closeCount: () => number };

export function mockCaller(result: McpToolResult | ((name: string, args?: Record<string, unknown>) => McpToolResult)): MockCaller {
  const calls: Call[] = [];
  let closed = 0;
  return {
    calls,
    closeCount: () => closed,
    async listTools() {
      return [
        "sic_config",
        "sic_quote",
        "sic_read_task",
        "sic_preview_resolve",
        "sic_list_tasks",
        "sic_post_task",
        "sic_assign_worker",
        "sic_resolve",
        "sic_claim",
        "sic_submit",
        "sic_accept",
        "sic_dispute",
        "sic_refund",
        "sic_cancel",
        "sic_finalize",
      ];
    },
    async callTool(name, args) {
      calls.push({ name, args });
      return typeof result === "function" ? result(name, args) : result;
    },
    async close() {
      closed += 1;
    },
  };
}

/**
 * Runtime double. `sic_mcp` always holds a real SicMcpService: getCaller
 * refuses anything else (a service-name collision must never bypass the
 * guards), so a plain mock caller is wrapped in the service with local-chain
 * guards. A SicMcpService (or null) is registered as-is.
 */
export function mockRuntime(caller: McpToolCaller | SicMcpService | null): IAgentRuntime {
  const service =
    caller === null || caller instanceof SicMcpService
      ? caller
      : new SicMcpService(undefined, caller, { env: {}, chainId: async () => 31337 });
  return {
    getService: (serviceType: string) => (serviceType === SIC_MCP_SERVICE ? service : null),
  } as unknown as IAgentRuntime;
}

/**
 * Runtime whose sic_mcp service is the real SicMcpService over a mock caller,
 * so an action handler exercises action -> service -> guards -> caller.
 */
export function mockServiceRuntime(caller: McpToolCaller, guards: GuardOptions = {}): IAgentRuntime {
  const service = new SicMcpService(mockRuntime(caller), caller, guards);
  return mockRuntime(service as unknown as McpToolCaller);
}

export const message = (text: string): Memory => ({ content: { text } }) as unknown as Memory;
