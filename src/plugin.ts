// ElizaOS plugin entry point for SIC escrow over MCP. Every action is a thin
// wrapper over one sic-escrow-mcp tool; the MCP server keeps the dry-run
// default, the caps and the key handling.
import type { Plugin } from "@elizaos/core";
import { sicAcceptTaskAction } from "./actions/acceptTask.js";
import { sicAssignWorkerAction } from "./actions/assignWorker.js";
import { sicCancelTaskAction } from "./actions/cancelTask.js";
import { sicClaimTaskAction } from "./actions/claimTask.js";
import { sicConfigAction } from "./actions/config.js";
import { sicDisputeTaskAction } from "./actions/disputeTask.js";
import { sicFinalizeTaskAction } from "./actions/finalizeTask.js";
import { sicListTasksAction } from "./actions/listTasks.js";
import { sicPostTaskAction } from "./actions/postTask.js";
import { sicPreviewResolveAction } from "./actions/previewResolve.js";
import { sicQuoteAction } from "./actions/quote.js";
import { sicReadTaskAction } from "./actions/readTask.js";
import { sicRefundTaskAction } from "./actions/refundTask.js";
import { sicResolveDisputeAction } from "./actions/resolveDispute.js";
import { sicSubmitResultAction } from "./actions/submitResult.js";
import { SicMcpService } from "./service.js";

export const sicPlugin: Plugin = {
  name: "sic-escrow",
  description:
    "SIC USDC task escrow over MCP: all 15 sic-escrow-mcp tools as actions - read tasks/config/quotes and (opt-in) post, assign, claim, submit, accept, dispute, refund, cancel, finalize and resolve on Base or a local Anvil. Read-only/dry-run by default: writes need SIC_MCP_ALLOW_WRITES=true and a signing key on the MCP server. Client-side guards: known sic_* tools only, SIC_MCP_MAX_TASK_USDC spend cap, SIC_MAINNET gate for writes, secret redaction.",
  actions: [
    sicReadTaskAction,
    sicListTasksAction,
    sicQuoteAction,
    sicConfigAction,
    sicPreviewResolveAction,
    sicPostTaskAction,
    sicAssignWorkerAction,
    sicClaimTaskAction,
    sicSubmitResultAction,
    sicAcceptTaskAction,
    sicDisputeTaskAction,
    sicRefundTaskAction,
    sicCancelTaskAction,
    sicFinalizeTaskAction,
    sicResolveDisputeAction,
  ],
  services: [SicMcpService],
};

export default sicPlugin;
