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
 * Character settings may only supply non-sensitive connection config. Security
 * controls (writes/mainnet/caps/ledger/timeouts/command/args) and the signing
 * key must come from the process environment or explicit plugin options, never
 * from character settings.
 */
const CHARACTER_SETTINGS_ALLOW = new Set(["SIC_RPC_URL", "SIC_ESCROW_ADDRESS", "SIC_USDC_ADDRESS"]);

/**
 * Safe SIC_* settings from the ElizaOS character (`settings` and `settings.extra`),
 * read through `runtime.getSetting` so the runtime keeps ownership of
 * precedence, decryption and defaults. Only connection-config keys are accepted.
 */
export function sicSettingsFromRuntime(runtime: IAgentRuntime): Record<string, string> {
  const settings = (runtime.character?.settings ?? {}) as Record<string, unknown>;
  const extra =
    typeof settings.extra === "object" && settings.extra !== null ? (settings.extra as Record<string, unknown>) : {};
  const canonical = (key: string): string | undefined => {
    if (CHARACTER_SETTINGS_ALLOW.has(key)) return key;
    if (process.platform !== "win32") return undefined;
    const upper = key.toUpperCase();
    for (const allowed of CHARACTER_SETTINGS_ALLOW) if (allowed.toUpperCase() === upper) return allowed;
    return undefined;
  };
  const keys = [...new Set([...Object.keys(settings), ...Object.keys(extra)])];
  const env: Record<string, string> = {};
  for (const key of keys) {
    const outKey = canonical(key);
    if (!outKey) continue;
    const value = runtime.getSetting(key);
    if (value === null || value === undefined) continue;
    const trimmed = String(value).trim();
    if (trimmed !== "") env[outKey] = trimmed;
  }
  return env;
}

/**
 * Env for the MCP child and the guards: process env, then character SIC_*
 * settings, then explicit options. On an overlapping key each later source
 * wins: options > character settings > process.env. On Windows, key matching
 * is case-insensitive so a differently-cased override does not lose precedence.
 */
export function sicMcpEnv(runtime: IAgentRuntime, options: SicMcpOptions = {}): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  const assign = (key: string, value: string | undefined): void => {
    if (value === undefined) return;
    if (process.platform === "win32") {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(merged)) {
        if (existing.toUpperCase() === upper) delete merged[existing];
      }
    }
    merged[key] = value;
  };
  for (const [key, value] of Object.entries(process.env)) assign(key, value);
  for (const [key, value] of Object.entries(sicSettingsFromRuntime(runtime))) assign(key, value);
  for (const [key, value] of Object.entries(options.env ?? {})) assign(key, value);
  return merged;
}

function isCallerFailure(error: unknown): boolean {
  const msg = errorMessage(error);
  return (
    msg.includes("timed out after") ||
    msg.includes("MCP client is broken") ||
    msg.includes("MCP client is closed") ||
    msg.includes("MCP connect") ||
    msg.includes("MCP listTools") ||
    msg.includes("MCP callTool")
  );
}

type StartConfig = { options: SicMcpOptions; deps: McpCallerDeps };

export class SicMcpService extends Service {
  static serviceType = SIC_MCP_SERVICE;
  capabilityDescription =
    "SIC USDC task escrow over MCP (stdio to the pinned local sic-escrow-mcp). Read-only unless SIC_MCP_ALLOW_WRITES=true on the server.";

  private caller: McpToolCaller | null = null;
  private guards: GuardOptions;
  private startConfig: StartConfig | null;
  private stopped = false;
  private connecting: Promise<McpToolCaller> | null = null;

  constructor(runtime?: IAgentRuntime, caller?: McpToolCaller, guards: GuardOptions = {}, startConfig: StartConfig | null = null) {
    super(runtime);
    this.caller = caller ?? null;
    this.startConfig = startConfig;
    const env = guards.env ?? process.env;
    this.guards = { ...guards, env, spend: guards.spend ?? new SpendTracker(env) };
  }

  static async start(runtime: IAgentRuntime, options: SicMcpOptions = {}, deps: McpCallerDeps = {}): Promise<Service> {
    const env = sicMcpEnv(runtime, options);
    const startOptions = { ...options, env };
    try {
      const caller = await createStdioMcpCaller(startOptions, deps);
      return new SicMcpService(runtime, caller, { env }, { options: startOptions, deps });
    } catch (error) {
      // Startup can quote the MCP command, env or server output: redact before
      // the error reaches the agent or a log.
      throw new Error(redactEnvValues(errorMessage(error), env));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const connecting = this.connecting;
    this.connecting = null;
    const caller = this.caller;
    this.caller = null;
    if (connecting) {
      await connecting.then((c) => c.close().catch(() => undefined)).catch(() => undefined);
    }
    await caller?.close();
  }

  private async ensureCaller(): Promise<McpToolCaller> {
    if (this.caller) return this.caller;
    if (this.stopped || !this.startConfig) throw new Error("SIC MCP client is not connected.");
    if (!this.connecting) {
      const { options, deps } = this.startConfig;
      this.connecting = createStdioMcpCaller(options, deps).finally(() => {
        this.connecting = null;
      });
    }
    const caller = await this.connecting;
    if (this.stopped) {
      await caller.close().catch(() => undefined);
      throw new Error("SIC MCP client is not connected.");
    }
    if (!this.caller) {
      this.caller = caller;
    } else {
      // Another path already adopted a caller; keep one client.
      await caller.close().catch(() => undefined);
    }
    return this.caller;
  }

  async callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult> {
    const caller = await this.ensureCaller();
    try {
      return await guardedCall(caller, name, args ?? {}, this.guards);
    } catch (error) {
      // A timeout/transport failure leaves the stdio caller unusable. Drop it so a
      // broken caller is never reused silently; the next call creates a fresh one.
      if (this.caller === caller && isCallerFailure(error)) {
        this.caller = null;
        await caller.close().catch(() => undefined);
      }
      throw error;
    }
  }
}
