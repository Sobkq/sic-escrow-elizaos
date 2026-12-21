// Read-only SIC escrow action: quotes the protocol fee and worker net for an
// amount through the SIC MCP service. Locks no funds, needs no key.
import type { Action, ActionResult } from "@elizaos/core";
import { amountParameter, amountUsdcParameter, callSicTool, compact, getCaller, resolveAmountArgs } from "./common.js";

export const SIC_QUOTE = "SIC_QUOTE";

export const sicQuoteAction: Action = {
  name: SIC_QUOTE,
  similes: ["QUOTE_SIC_TASK", "ESTIMATE_ESCROW_FEE", "FEE_PREVIEW"],
  description:
    "Quote the SIC protocol fee and worker net for a new task amount at the current fee rate. Pass amount (base units) or amountUsdc. Read-only: locks no funds.",
  parameters: [amountParameter, amountUsdcParameter],
  validate: async (_runtime, _message, _state, options) => resolveAmountArgs(options).args !== undefined,
  handler: async (runtime, _message, _state, options): Promise<ActionResult> => {
    const { args, problem } = resolveAmountArgs(options);
    if (!args) return { success: false, text: problem ?? "Invalid SIC quote parameters." };
    try {
      const caller = getCaller(runtime);
      return await callSicTool(caller, "sic_quote", compact(args), "SIC quote");
    } catch (error) {
      return { success: false, text: error instanceof Error ? error.message : String(error) };
    }
  },
};
