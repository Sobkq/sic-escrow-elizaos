/**
 * Two-agent SIC escrow demo on a fresh local Anvil.
 *
 * One command: starts Anvil, deploys the unmodified upstream DeployLocal.s.sol,
 * runs a poster agent and a worker agent (separate public Anvil keys) through
 * post -> claim -> submit -> accept over the published sic-escrow-mcp server,
 * shows two negative paths, and asserts exact USDC balance deltas.
 *
 * Every key is the public Foundry development account that the local Anvil
 * prints at startup; nothing is hardcoded here. They hold no value and are only
 * used after the chain id is confirmed to be a local Anvil.
 */
import path from "node:path";
import {
  FEE,
  FEE_BPS,
  PACKAGE_ROOT,
  TASK_AMOUNT,
  WORKER_NET,
  assertDeltas,
  assertNoFailures,
  callTool,
  createTranscript,
  expectOk,
  expectRevert,
  expectTrue,
  runDemo,
  showBalances,
  startDemo,
} from "./agent-harness.js";

const TRANSCRIPT_PATH = path.join(PACKAGE_ROOT, "logs", "demo-transcript.log");
const SVG_PATH = path.join(PACKAGE_ROOT, "docs", "demo.svg");

const SPEC = "Demo task: summarise the SIC escrow settlement in one sentence.";
const RESULT = "SIC locks the poster's USDC and pays the worker on acceptance, minus the protocol fee.";

const transcript = createTranscript({
  okOutcome: "ALL ASSERTIONS PASSED",
  transcriptPath: TRANSCRIPT_PATH,
  svgPath: SVG_PATH,
  svgTitle: "npm run demo - SIC two-agent Anvil demo",
});
const log = transcript.log;

await runDemo(transcript, async () => {
  const session = await startDemo(transcript, {
    title: "SIC two-agent Anvil demo",
    portEnv: "SIC_DEMO_PORT",
    defaultPort: "18545",
  });
  try {
    const { poster, worker } = session.callers;
    const start = await session.startBalances();

    log("step post: poster -> sic_post_task (open task, 1 USDC, worker claims next)");
    const posted = expectOk(
      "sic_post_task",
      await callTool(poster, "sic_post_task", { amountUsdc: "1", inSeconds: "86400", spec: SPEC }),
    );
    const taskId = String(posted.taskId);
    log(`  taskId ${taskId} tx ${String(posted.tx)} fee ${String(posted.fee)} workerNet ${String(posted.workerNet)}`);
    if (!taskId || taskId === "undefined") throw new Error("sic_post_task returned no taskId.");

    log("negative: poster claims own task (open task, poster is the signer -> PosterCannotWork)");
    expectRevert(transcript, "claim own task", await callTool(poster, "sic_claim", { taskId }), "claimTask", "PosterCannotWork");

    log("step claim: worker -> sic_claim");
    const claimed = expectOk("sic_claim", await callTool(worker, "sic_claim", { taskId }));
    log(`  tx ${String(claimed.tx)} status ${String(claimed.status)}`);

    log("negative: accept before submit (assigned task, poster is the signer -> InvalidStatus)");
    expectRevert(transcript, "accept before submit", await callTool(poster, "sic_accept", { taskId }), "acceptTask", "InvalidStatus");

    log("step submit: worker -> sic_submit");
    const submitted = expectOk("sic_submit", await callTool(worker, "sic_submit", { taskId, result: RESULT }));
    log(`  tx ${String(submitted.tx)} status ${String(submitted.status)}`);

    log("step accept: poster -> sic_accept");
    const accepted = expectOk("sic_accept", await callTool(poster, "sic_accept", { taskId }));
    log(`  tx ${String(accepted.tx)} status ${String(accepted.status)}`);

    const end = await session.readBalances();
    showBalances(log, "balances end", end);
    assertDeltas(transcript, start, end, { poster: -TASK_AMOUNT, worker: WORKER_NET, treasury: FEE, escrow: 0n });

    const task = expectOk("sic_read_task", await callTool(poster, "sic_read_task", { taskId }));
    expectTrue(transcript, `task status accepted (got ${String(task.statusName)})`, task.statusName === "Accepted");
    const feeSnapshot = BigInt(String(task.feeBpsSnapshot));
    if (feeSnapshot !== FEE_BPS) transcript.failures.push("task fee snapshot");
    log(`assert task fee snapshot: expected ${FEE_BPS} bps got ${feeSnapshot} bps ${feeSnapshot === FEE_BPS ? "OK" : "FAIL"}`);

    assertNoFailures(transcript);
    log(transcript.okOutcome);
  } finally {
    await session.close();
  }
});
