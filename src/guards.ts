// Client-side defense in depth for the SIC MCP tools. The MCP server enforces
// the same rules again (spend cap, mainnet opt-in, key handling); this layer
// makes sure a compromised or misconfigured server cannot talk the plugin into
// an unsafe call, and that nothing secret leaves it in a message.
//
// Shim: the implementation lives in guards/*; this file preserves the public API.
export { redactEndpointUrl, redactEnvValues } from "./guards/redact.js";
export { type ChainIdProbe, DEFAULT_RPC_TIMEOUT_MS, rpcChainId, rpcChainIdFromEnv, rpcTimeoutMs } from "./guards/rpc.js";
export {
  type GuardOptions,
  USDC_DECIMALS,
  DEFAULT_MAX_TASK_USDC,
  DEFAULT_MAX_TOTAL_USDC,
  BASE_MAINNET_CHAIN_ID,
  SIC_TOOL_NAMES,
  SIC_WRITE_TOOL_NAMES,
  envFlag,
  parseUsdc,
  formatUsdc,
  spendCapBaseUnits,
  totalSpendCapBaseUnits,
  assertKnownTool,
  assertWithinSpendCap,
  assertWriteAllowed,
  guardedCall,
} from "./guards/limits.js";
export { type SpendReservation, SpendTracker } from "./guards/spend.js";
