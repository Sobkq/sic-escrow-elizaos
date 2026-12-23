// ElizaOS service owning the SIC MCP stdio client. The action reads it from
// the runtime, so a real agent and a unit test share the same code path.
// Every call goes through the client-side guards (allowlist, spend caps,
// mainnet gate, redaction) before it reaches the MCP caller.
import { Service, type IAgentRuntime } from "@elizaos/core";
import { guardedCall, redactEnvValues, SpendTracker, type GuardOptions } from "./guards.js";
import { errorMessage } from "./guards/redact.js";
import { createStdioMcpCaller, type McpCallerDeps, type McpToolCaller, type McpToolResult, type SicMcpOptions } from "./mcp.js";

export const SIC_MCP_SERVICE = "sic_mcp";

/**
 * Settings a character may never inject into the plugin's env. The signing key
 * belongs to the MCP server's own environment (docs/security.md), so a
 * `SIC_PRIVATE_KEY` in character settings is ignored instead of forwarded.
 */
const CHARACTER_SETTINGS_DENY = new Set(["SIC_PRIVATE_KEY"]);

/**
 * SIC_* settings from the ElizaOS character (`settings` and `settings.extra`),
 * read through `runtime.getSetting` so the runtime keeps ownership of
 * precedence, decryption and defaults. `SIC_PRIVATE_KEY` is never read here.
 */
export function sicSettingsFromRuntime(runtime: IAgentRuntime): Record<string, string> {
  const settings = (runtime.character?.settings ?? {}) as Record<string, unknown>;
  const extra =
    typeof settings.extra === "object" && settings.extra !== null ? (settings.extra as Record<string, unknown>) : {};
  const keys = [...new Set([...Object.keys(settings), ...Object.keys(extra)])].filter(
    (key) => key.startsWith("SIC_") && !CHARACTER_SETTINGS_DENY.has(key),
  );
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = runtime.getSetting(key);
    if (value !== null && value !== undefined && value !== "") env[key] = String(value);
  }
  return env;
}

/**
 * Env for the MCP child and the guards: process env, then character SIC_*
 * settings, then explicit options. On an overlapping key each later source
 * wins: options > character settings > process.env.
 */
export function sicMcpEnv(runtime: IAgentRuntime, options: SicMcpOptions = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...sicSettingsFromRuntime(runtime), ...options.env };
}

export class SicMcpService extends Service {
  static serviceType = SIC_MCP_SERVICE;
  capabilityDescription =
    "SIC USDC task escrow over MCP (stdio to the pinned local sic-escrow-mcp). Read-only unless SIC_MCP_ALLOW_WRITES=true on the server.";

  private caller: McpToolCaller | null = null;
  private guards: GuardOptions;

  constructor(runtime?: IAgentRuntime, caller?: McpToolCaller, guards: GuardOptions = {}) {
    super(runtime);
    this.caller = caller ?? null;
    const env = guards.env ?? process.env;
    this.guards = { ...guards, env, spend: guards.spend ?? new SpendTracker(env) };
  }

  static async start(runtime: IAgentRuntime, options: SicMcpOptions = {}, deps: McpCallerDeps = {}): Promise<Service> {
    const env = sicMcpEnv(runtime, options);
    try {
      const caller = await createStdioMcpCaller({ ...options, env }, deps);
      return new SicMcpService(runtime, caller, { env });
    } catch (error) {
      // Startup can quote the MCP command, env or server output: redact before
      // the error reaches the agent or a log.
      throw new Error(redactEnvValues(errorMessage(error), env));
    }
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
