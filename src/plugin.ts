// ElizaOS plugin entry point for SIC escrow over MCP. Every action is a thin
// wrapper over one sic-escrow-mcp tool; the MCP server keeps the dry-run
// default, the caps and the key handling.
import type { Action, Plugin } from "@elizaos/core";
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

/**
 * Role presets. Every role keeps the five read actions; each write action is
 * assigned to at least one role so a narrow agent cannot reach another role's
 * tools. `dispute` is shared by poster and worker because the contract lets
 * either party open a dispute. `all` is the historical full plugin (15 actions).
 */
export type SicPluginRole = "read-only" | "poster" | "worker" | "arbiter" | "all";

const READ_ONLY_ACTIONS: Action[] = [
  sicReadTaskAction,
  sicListTasksAction,
  sicQuoteAction,
  sicConfigAction,
  sicPreviewResolveAction,
];

const ROLE_ACTIONS: Record<SicPluginRole, Action[]> = {
  "read-only": READ_ONLY_ACTIONS,
  poster: [
    ...READ_ONLY_ACTIONS,
    sicPostTaskAction,
    sicAssignWorkerAction,
    sicAcceptTaskAction,
    sicDisputeTaskAction,
    sicRefundTaskAction,
    sicCancelTaskAction,
    sicFinalizeTaskAction,
  ],
  worker: [...READ_ONLY_ACTIONS, sicClaimTaskAction, sicSubmitResultAction, sicDisputeTaskAction],
  arbiter: [...READ_ONLY_ACTIONS, sicResolveDisputeAction],
  all: [
    ...READ_ONLY_ACTIONS,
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
};

const DESCRIPTION =
  "SIC USDC task escrow over MCP: all 15 sic-escrow-mcp tools as actions - read tasks/config/quotes and (opt-in) post, assign, claim, submit, accept, dispute, refund, cancel, finalize and resolve on Base or a local Anvil. Read-only/dry-run by default: writes need SIC_MCP_ALLOW_WRITES=true and a signing key on the MCP server. Client-side guards: known sic_* tools only, SIC_MCP_MAX_TASK_USDC/SIC_MCP_MAX_TOTAL_USDC spend caps, SIC_MAINNET gate for writes, secret redaction.";

const ROLE_HINT: Record<Exclude<SicPluginRole, "all">, string> = {
  "read-only": "no write action",
  poster: "task lifecycle on the poster side (post, assign, accept, dispute, refund, cancel, finalize)",
  worker: "claim, submit and dispute",
  arbiter: "resolve a disputed task",
};

function describe(role: SicPluginRole, count: number): string {
  if (role === "all") return DESCRIPTION;
  return `SIC USDC task escrow over MCP, role "${role}" (${count} of 15 sic-escrow-mcp tools as actions): read tools plus ${ROLE_HINT[role]}. Read-only/dry-run by default: writes need SIC_MCP_ALLOW_WRITES=true and a signing key on the MCP server. Client-side guards: known sic_* tools only, SIC_MCP_MAX_TASK_USDC/SIC_MCP_MAX_TOTAL_USDC spend caps, SIC_MAINNET gate for writes, secret redaction.`;
}

export type SicPluginOptions = {
  /** Action preset; defaults to `all` (the full 15-action plugin). */
  role?: SicPluginRole;
};

/** Builds the plugin for one role. Unknown roles throw instead of silently exposing every tool. */
export function createSicPlugin(options: SicPluginOptions = {}): Plugin {
  const role = options.role ?? "all";
  if (!Object.hasOwn(ROLE_ACTIONS, role)) {
    throw new Error(`Unknown SIC plugin role "${role}". Use one of: ${Object.keys(ROLE_ACTIONS).join(", ")}.`);
  }
  const actions = ROLE_ACTIONS[role];
  return {
    name: "sic-escrow",
    description: describe(role, actions.length),
    actions: [...actions],
    services: [SicMcpService],
  };
}

export const sicPlugin: Plugin = createSicPlugin();

export default sicPlugin;
