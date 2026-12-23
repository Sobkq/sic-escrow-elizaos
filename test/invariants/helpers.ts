// Shared plumbing for the invariant probes (I1-I10): temp ledgers, a post
// helper and the I1 predicate the negative control checks against a buggy fake.
// No server, no chain, no keys - the real-runtime probe lives in its own file.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardedCall } from "../../src/guards.js";
import { SpendTracker } from "../../src/guards/spend.js";
import type { McpToolCaller, McpToolResult } from "../../src/mcp.js";

export const USDC = 1_000_000n;
export const LOCAL_CHAIN = async () => 31337;

/** A successful post: no dry run, a transaction hash. */
export const REAL: McpToolResult = { text: '{"dryRun":false,"tx":"0x1"}', isError: false };
/** A dry run: the one outcome that proves nothing was sent. */
export const DRY: McpToolResult = { text: '{"dryRun":true,"tx":null}', isError: false };
/** The ambiguous outcome: the server reports an error, but the transaction may already be sent. */
export const SENT_THEN_ISERROR: McpToolResult = {
  text: "receipt timeout: the transaction was sent but no TaskPosted event arrived",
  isError: true,
};

export function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sic-invariant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function post(
  caller: McpToolCaller,
  spend: SpendTracker,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
): Promise<McpToolResult> {
  return guardedCall(caller, "sic_post_task", args, { env, chainId: LOCAL_CHAIN, spend });
}

/** I1 as a predicate: after an isError the 5 USDC reservation must still be counted. */
export const isErrorKeepsReservation = (total: bigint): boolean => total === 5n * USDC;

/** Applies one outcome policy ("what the bookkeeping does after the call") to a real reservation. */
export async function totalAfterOutcome(
  outcomeOf: (result: McpToolResult) => "settle" | "release" | "unknown",
  result: McpToolResult,
): Promise<bigint> {
  const spend = new SpendTracker({});
  const reservation = await spend.reserve(5n * USDC);
  await reservation[outcomeOf(result)]();
  return spend.total;
}
