import { envValue } from "./limits.js";
import { errorMessage } from "./redact.js";

export type ChainIdProbe = () => Promise<number>;

/** One RPC round trip never waits forever: 15 s unless the caller says otherwise. */
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;

/**
 * Largest delay a Node timer can represent (2^31 - 1 ms). A bigger value does
 * not wait longer: setTimeout warns and fires after 1 ms, which would abort
 * every RPC call immediately and quietly disable the timeout net.
 */
const MAX_RPC_TIMEOUT_MS = 2_147_483_647;

/**
 * SIC_RPC_TIMEOUT_MS (default 15 s); unset, non-numeric, non-positive or
 * oversized values keep the safe default.
 */
export function rpcTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = envValue(env, "SIC_RPC_TIMEOUT_MS");
  if (!raw) return DEFAULT_RPC_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_RPC_TIMEOUT_MS ? parsed : DEFAULT_RPC_TIMEOUT_MS;
}

/**
 * eth_chainId over JSON-RPC, with a timeout so a hanging endpoint cannot block a
 * write forever. The URL is never echoed in an error: an RPC URL often embeds an
 * API key.
 */
export async function rpcChainId(
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<number> {
  // The same bound as the env parser: a delay Node cannot represent would
  // fire after 1 ms (or throw), quietly disabling the timeout net.
  const delay = Number.isFinite(timeoutMs) ? Math.min(Math.max(1, timeoutMs), MAX_RPC_TIMEOUT_MS) : DEFAULT_RPC_TIMEOUT_MS;
  const signal = AbortSignal.timeout(delay);
  let response: Response;
  try {
    response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new Error(`RPC request timed out after ${delay} ms.`);
    const message = errorMessage(error).split(rpcUrl).join("[rpc]");
    throw new Error(`RPC request failed: ${message}`);
  }
  if (!response.ok) throw new Error(`RPC answered HTTP ${response.status}.`);
  let payload: { result?: unknown; error?: { message?: string } };
  try {
    const raw = (await response.json()) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("RPC response was not a JSON object.");
    }
    payload = raw as typeof payload;
  } catch (error) {
    // The body can hang after the headers arrived: the same timeout signal
    // aborts the read, and the caller gets a timeout, not a raw AbortError.
    if (signal.aborted) throw new Error(`RPC request timed out after ${delay} ms.`);
    const message = errorMessage(error).split(rpcUrl).join("[rpc]");
    throw new Error(`RPC response could not be read: ${message}`);
  }
  if (payload.error) throw new Error(`RPC error: ${payload.error.message ?? "unknown"}`);
  const result = typeof payload.result === "string" ? payload.result : "";
  if (!/^0x[0-9a-fA-F]+$/.test(result)) throw new Error("RPC returned no usable chain id.");
  return Number.parseInt(result, 16);
}

/** Chain id probe from the environment: eth_chainId over SIC_RPC_URL. */
export function rpcChainIdFromEnv(env: NodeJS.ProcessEnv): ChainIdProbe {
  return () => {
    const rpcUrl = envValue(env, "SIC_RPC_URL");
    if (!rpcUrl) throw new Error("SIC_RPC_URL is not set");
    return rpcChainId(rpcUrl, fetch, rpcTimeoutMs(env));
  };
}
