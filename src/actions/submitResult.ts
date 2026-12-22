// SIC_SUBMIT_RESULT: submits a result for a claimed SIC escrow task.
import type { Action, ActionResult } from "@elizaos/core";
import { bytes32OrText, paramString, resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_SUBMIT_RESULT = "SIC_SUBMIT_RESULT";

export const sicSubmitResultAction: Action = {
  name: SIC_SUBMIT_RESULT,
  similes: ["SUBMIT_SIC_RESULT", "DELIVER_ESCROW_WORK", "SEND_TASK_RESULT"],
  description:
    "Submit a result for a SIC escrow task the MCP signer has claimed. result is UTF-8 text or a 0x-prefixed 32-byte hash. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [
    taskIdParameter,
    { name: "result", description: "Result text, or a 0x bytes32 hash.", required: true, schema: { type: "string" } },
  ],
  validate: async (_runtime, message, _state, options) => {
    const result = paramString(options, "result");
    return resolveTaskId(options) !== null && result !== undefined && bytes32OrText(result) !== null;
  },
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const result = paramString(options, "result");
    if (!result) return { success: false, text: "result is required: the work product text or a 0x bytes32 hash." };
    if (bytes32OrText(result) === null) return { success: false, text: "result looks like a hash but is not a 0x-prefixed 32-byte value." };
    return runTaskIdTool(runtime, message, options, "sic_submit", "SIC submit", { result });
  },
};
