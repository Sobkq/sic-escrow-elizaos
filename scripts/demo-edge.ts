/**
 * Edge-path SIC escrow demo on a fresh local Anvil.
 *
 * Same harness as scripts/demo.ts (fresh Anvil, unmodified upstream DeployLocal.s.sol,
 * three MCP signers), but it exercises the lifecycle branches the happy path never
 * reaches: dispute -> arbiter resolve, permissionless finalize after the review window,
 * refund after the deadline, and poster cancel. Chain time is moved with
 * evm_increaseTime + evm_mine, and every scenario asserts exact USDC balance deltas
 * (sign included, zero tolerance).
 *
 * Every key is the public Foundry development account that the local Anvil prints at
 * startup; nothing is hardcoded. They hold no value and are only used after the chain id
 * is confirmed to be a local Anvil.
 */
import path from "node:path";
import type { McpToolCaller } from "../src/mcp.js";
import {
  PACKAGE_ROOT,
  TASK_AMOUNT,
  assertDeltas,
  assertNoFailures,
  balances,
  callTool,
  createTranscript,
  expectExact,
  expectOk,
  expectRevert,
  expectTrue,
  feeOf,
  revertReason,
  run,
  runDemo,
  showBalances,
  startDemo,
  usdcBalance,
  type Actors,
  type Balances,
  type Deltas,
  type RevertProbe,
  type ToolResult,
} from "./agent-harness.js";

const TRANSCRIPT_PATH = path.join(PACKAGE_ROOT, "logs", "demo-edge-transcript.log");
const SVG_PATH = path.join(PACKAGE_ROOT, "docs", "demo-edge.svg");

// Dispute resolved at 60% to the worker: mirrors SICEscrow.resolveDispute math.
// The fee bps is the on-chain value (ctx.feeBps), never a constant.
const DISPUTE_SHARE_BPS = 6000n;
const DISPUTE_WORKER_GROSS = (TASK_AMOUNT * DISPUTE_SHARE_BPS) / 10_000n; // 0.600000
const DISPUTE_POSTER_REFUND = TASK_AMOUNT - DISPUTE_WORKER_GROSS; // 0.400000

const EDGE_OK = "ALL EDGE SCENARIOS PASSED";

const transcript = createTranscript({
  okOutcome: EDGE_OK,
  transcriptPath: TRANSCRIPT_PATH,
  svgPath: SVG_PATH,
  svgTitle: "npm run demo:edge - SIC lifecycle edge scenarios",
});
const log = transcript.log;

/** Reads the latest block timestamp (Anvil may be time-travelled ahead of the wall clock). */
async function chainTimestamp(rpcUrl: string): Promise<bigint> {
  const { stdout } = await run("cast", ["block", "latest", "--field", "timestamp", "--rpc-url", rpcUrl], {
    timeoutMs: 15_000,
  });
  const match = stdout.trim().match(/^(0x[0-9a-fA-F]+|\d+)/);
  if (!match) throw new Error(`Unexpected cast block output: ${stdout}`);
  return BigInt(match[1]);
}

/** Moves Anvil time forward and mines one block, so the next call sees the new timestamp. */
async function increaseTime(rpcUrl: string, seconds: bigint): Promise<void> {
  await run("cast", ["rpc", "evm_increaseTime", seconds.toString(), "--rpc-url", rpcUrl], { timeoutMs: 15_000 });
  await run("cast", ["rpc", "evm_mine", "--rpc-url", rpcUrl], { timeoutMs: 15_000 });
  log(`  chain time +${seconds}s (evm_increaseTime + evm_mine)`);
}

type Callers = { poster: McpToolCaller; worker: McpToolCaller; arbiter: McpToolCaller };

type DemoContext = {
  usdc: string;
  escrow: string;
  actors: Actors;
  callers: Callers;
  reviewWindow: bigint;
  /** On-chain fee bps, read from the contract by the harness. */
  feeBps: bigint;
  /** Immutable dispute arbiter address, from sic_config. */
  arbiter: string;
  rpcUrl: string;
};

/**
 * Asserts the revert and its cause. The MCP only says "The contract function X
 * reverted.", so the cause is proven by reproducing the call with cast.
 */
async function expectRevertVerified(
  ctx: DemoContext,
  label: string,
  result: ToolResult,
  expectedFunction: string,
  expectedReason: string,
  probe: RevertProbe,
): Promise<void> {
  expectRevert(transcript, label, result, expectedFunction, expectedReason, await revertReason(probe, ctx.escrow, ctx.rpcUrl));
}

async function readTask(caller: McpToolCaller, taskId: string): Promise<Record<string, unknown>> {
  return expectOk("sic_read_task", await callTool(caller, "sic_read_task", { taskId }));
}

async function expectStatus(caller: McpToolCaller, taskId: string, expected: string): Promise<void> {
  const task = await readTask(caller, taskId);
  expectTrue(transcript, `task ${taskId} status ${expected} (got ${String(task.statusName)})`, task.statusName === expected);
}

/** Posts a 1 USDC task with a deadline relative to chain time (Anvil may be time-travelled). */
async function postTask(ctx: DemoContext, spec: string, ttlSeconds: bigint): Promise<string> {
  const deadline = (await chainTimestamp(ctx.rpcUrl)) + ttlSeconds;
  const posted = expectOk(
    "sic_post_task",
    await callTool(ctx.callers.poster, "sic_post_task", { amountUsdc: "1", deadline: deadline.toString(), spec }),
  );
  const taskId = String(posted.taskId);
  if (!taskId || taskId === "undefined") throw new Error("sic_post_task returned no taskId.");
  log(`  post "${spec}" taskId ${taskId} deadline ${deadline} tx ${String(posted.tx)} fee ${String(posted.fee)} workerNet ${String(posted.workerNet)}`);
  return taskId;
}

async function claimTask(caller: McpToolCaller, taskId: string): Promise<void> {
  const claimed = expectOk("sic_claim", await callTool(caller, "sic_claim", { taskId }));
  log(`  claim taskId ${taskId} tx ${String(claimed.tx)} status ${String(claimed.status)}`);
}

async function submitResult(caller: McpToolCaller, taskId: string, result: string): Promise<void> {
  const submitted = expectOk("sic_submit", await callTool(caller, "sic_submit", { taskId, result }));
  log(`  submit taskId ${taskId} tx ${String(submitted.tx)} status ${String(submitted.status)}`);
}

/**
 * Runs one isolated scenario (its own task ids) and asserts the exact balance deltas
 * from start to end, sign included, plus USDC conservation.
 */
async function scenario(ctx: DemoContext, name: string, expected: Deltas, steps: (start: Balances) => Promise<void>): Promise<void> {
  log(`\n=== scenario ${name} ===`);
  const before = transcript.failures.length;
  const start = await balances(ctx.usdc, ctx.escrow, ctx.actors, ctx.rpcUrl);
  showBalances(log, "balances start", start);
  await steps(start);
  const end = await balances(ctx.usdc, ctx.escrow, ctx.actors, ctx.rpcUrl);
  showBalances(log, "balances end", end);
  assertDeltas(transcript, start, end, expected);
  log(`scenario ${name}: ${transcript.failures.length === before ? "PASSED" : "FAILED"}`);
}

async function scenarioDisputeResolve(ctx: DemoContext): Promise<void> {
  const disputeFee = feeOf(DISPUTE_WORKER_GROSS, ctx.feeBps);
  const disputeWorkerNet = DISPUTE_WORKER_GROSS - disputeFee;
  await scenario(
    ctx,
    "dispute -> arbiter resolve at 60%",
    { poster: -TASK_AMOUNT + DISPUTE_POSTER_REFUND, worker: disputeWorkerNet, treasury: disputeFee, escrow: 0n },
    async () => {
      const taskId = await postTask(ctx, "Edge task D: disputed deliverable", 3600n);
      await claimTask(ctx.callers.worker, taskId);
      await submitResult(ctx.callers.worker, taskId, "First attempt, disputed by the worker.");

      await expectRevertVerified(
        ctx,
        "resolve before dispute",
        await callTool(ctx.callers.arbiter, "sic_resolve", { taskId, workerShareBps: Number(DISPUTE_SHARE_BPS) }),
        "resolveDispute",
        "InvalidStatus",
        { from: ctx.arbiter, signature: "resolveDispute(uint256,uint16)", args: [BigInt(taskId), DISPUTE_SHARE_BPS] },
      );

      const disputed = expectOk(
        "sic_dispute",
        await callTool(ctx.callers.worker, "sic_dispute", { taskId, reason: "Result does not match the spec." }),
      );
      log(`  dispute taskId ${taskId} tx ${String(disputed.tx)} status ${String(disputed.status)}`);

      await expectRevertVerified(
        ctx,
        "resolve by non-arbiter",
        await callTool(ctx.callers.poster, "sic_resolve", { taskId, workerShareBps: Number(DISPUTE_SHARE_BPS) }),
        "resolveDispute",
        "NotArbiter",
        { from: ctx.actors.poster.address, signature: "resolveDispute(uint256,uint16)", args: [BigInt(taskId), DISPUTE_SHARE_BPS] },
      );

      const preview = expectOk(
        "sic_preview_resolve",
        await callTool(ctx.callers.poster, "sic_preview_resolve", { taskId, workerBps: DISPUTE_SHARE_BPS.toString() }),
      );
      log(
        `  preview ${DISPUTE_SHARE_BPS} bps: workerGross ${String(preview.workerGross)} fee ${String(preview.fee)} workerNet ${String(preview.workerNet)} posterRefund ${String(preview.posterRefund)}`,
      );
      expectExact(transcript, "preview workerGross", BigInt(String(preview.workerGross)), DISPUTE_WORKER_GROSS);
      expectExact(transcript, "preview fee", BigInt(String(preview.fee)), disputeFee);
      expectExact(transcript, "preview workerNet", BigInt(String(preview.workerNet)), disputeWorkerNet);
      expectExact(transcript, "preview posterRefund", BigInt(String(preview.posterRefund)), DISPUTE_POSTER_REFUND);

      const resolved = expectOk(
        "sic_resolve",
        await callTool(ctx.callers.arbiter, "sic_resolve", { taskId, workerShareBps: Number(DISPUTE_SHARE_BPS) }),
      );
      log(`  resolve taskId ${taskId} tx ${String(resolved.tx)} status ${String(resolved.status)}`);
      await expectStatus(ctx.callers.poster, taskId, "Resolved");
    },
  );
}

async function scenarioFinalize(ctx: DemoContext): Promise<void> {
  const fee = feeOf(TASK_AMOUNT, ctx.feeBps);
  await scenario(
    ctx,
    "finalize after review window (poster never accepts)",
    { poster: -TASK_AMOUNT, worker: TASK_AMOUNT - fee, treasury: fee, escrow: 0n },
    async () => {
      const taskId = await postTask(ctx, "Edge task F: silent poster", 3600n);
      await claimTask(ctx.callers.worker, taskId);
      await submitResult(ctx.callers.worker, taskId, "Delivered; the poster goes silent.");

      await expectRevertVerified(
        ctx,
        "finalize before review window",
        await callTool(ctx.callers.poster, "sic_finalize", { taskId }),
        "finalizeTask",
        "ReviewWindowNotElapsed",
        { from: ctx.actors.poster.address, signature: "finalizeTask(uint256)", args: [BigInt(taskId)] },
      );
      await expectRevertVerified(
        ctx,
        "refund while submitted",
        await callTool(ctx.callers.poster, "sic_refund", { taskId }),
        "refundTask",
        "NotRefundable",
        { from: ctx.actors.poster.address, signature: "refundTask(uint256)", args: [BigInt(taskId)] },
      );

      await increaseTime(ctx.rpcUrl, ctx.reviewWindow + 1n);

      await expectRevertVerified(
        ctx,
        "dispute after review window",
        await callTool(ctx.callers.poster, "sic_dispute", { taskId, reason: "Too late to dispute." }),
        "disputeTask",
        "ReviewWindowElapsed",
        // Any non-zero bytes32 reason hash reaches the review-window check.
        { from: ctx.actors.poster.address, signature: "disputeTask(uint256,bytes32)", args: [BigInt(taskId), "0x01"] },
      );

      const finalized = expectOk("sic_finalize", await callTool(ctx.callers.poster, "sic_finalize", { taskId }));
      log(`  finalize taskId ${taskId} tx ${String(finalized.tx)} status ${String(finalized.status)}`);
      await expectStatus(ctx.callers.poster, taskId, "Accepted");
    },
  );
}

async function scenarioRefund(ctx: DemoContext): Promise<void> {
  await scenario(
    ctx,
    "refund after deadline (never claimed)",
    { poster: 0n, worker: 0n, treasury: 0n, escrow: 0n },
    async (start) => {
      const taskId = await postTask(ctx, "Edge task R: nobody claims", 60n);
      expectExact(transcript, "escrow after post", await usdcBalance(ctx.usdc, ctx.escrow, ctx.rpcUrl), start.escrow + TASK_AMOUNT);
      await expectRevertVerified(
        ctx,
        "refund before deadline",
        await callTool(ctx.callers.poster, "sic_refund", { taskId }),
        "refundTask",
        "DeadlineNotReached",
        { from: ctx.actors.poster.address, signature: "refundTask(uint256)", args: [BigInt(taskId)] },
      );
      await increaseTime(ctx.rpcUrl, 61n);
      const refunded = expectOk("sic_refund", await callTool(ctx.callers.poster, "sic_refund", { taskId }));
      log(`  refund taskId ${taskId} tx ${String(refunded.tx)} status ${String(refunded.status)}`);
      await expectStatus(ctx.callers.poster, taskId, "Refunded");
    },
  );
}

async function scenarioCancel(ctx: DemoContext): Promise<void> {
  await scenario(
    ctx,
    "cancel unclaimed task (poster)",
    { poster: 0n, worker: 0n, treasury: 0n, escrow: 0n },
    async (start) => {
      const taskId = await postTask(ctx, "Edge task C: cancelled before claim", 3600n);
      expectExact(transcript, "escrow after post", await usdcBalance(ctx.usdc, ctx.escrow, ctx.rpcUrl), start.escrow + TASK_AMOUNT);
      await expectRevertVerified(
        ctx,
        "cancel by non-poster",
        await callTool(ctx.callers.worker, "sic_cancel", { taskId }),
        "cancelTask",
        "NotPoster",
        { from: ctx.actors.worker.address, signature: "cancelTask(uint256)", args: [BigInt(taskId)] },
      );
      const cancelled = expectOk("sic_cancel", await callTool(ctx.callers.poster, "sic_cancel", { taskId }));
      log(`  cancel taskId ${taskId} tx ${String(cancelled.tx)} status ${String(cancelled.status)}`);
      await expectStatus(ctx.callers.poster, taskId, "Cancelled");
    },
  );
}

await runDemo(transcript, async () => {
  const session = await startDemo(transcript, {
    title: "SIC escrow edge-scenario demo",
    portEnv: "SIC_DEMO_EDGE_PORT",
    defaultPort: "18546",
    arbiter: true,
  });
  try {
    log(`review window ${session.reviewWindow}s fee ${session.feeBps} bps arbiter ${session.arbiter}`);
    const ctx: DemoContext = {
      usdc: session.usdc,
      escrow: session.escrow,
      actors: session.actors,
      callers: { poster: session.callers.poster, worker: session.callers.worker, arbiter: session.callers.arbiter },
      reviewWindow: session.reviewWindow,
      feeBps: session.feeBps,
      arbiter: session.arbiter,
      rpcUrl: session.rpcUrl,
    };

    await session.startBalances();
    await scenarioDisputeResolve(ctx);
    await scenarioFinalize(ctx);
    await scenarioRefund(ctx);
    await scenarioCancel(ctx);

    assertNoFailures(transcript);
    log(`\n${EDGE_OK}`);
  } finally {
    await session.close();
  }
});
