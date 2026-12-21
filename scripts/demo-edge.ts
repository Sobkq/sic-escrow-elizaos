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
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStdioMcpCaller, type McpToolCaller } from "../src/mcp.js";
import { parseAnvilAccounts, type AnvilAccount } from "./anvil-accounts.js";
import { transcriptToSvg } from "./render-svg.js";
import { artifactsEnabled, publishArtifacts } from "./transcript-store.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../../..");
const UPSTREAM_ROOT = path.join(REPO_ROOT, "work", "upstream", "sic-escrow");
const TRANSCRIPT_PATH = path.join(PACKAGE_ROOT, "demo-edge-transcript.log");
const SVG_PATH = path.join(PACKAGE_ROOT, "docs", "demo-edge.svg");

const PORT = process.env.SIC_DEMO_EDGE_PORT ?? "18546";
const RPC_URL = `http://127.0.0.1:${PORT}`;
const MCP_PACKAGE = "sic-escrow-mcp@0.1.0";

const USDC_DECIMALS = 6;
const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
const TASK_AMOUNT = 1n * ONE_USDC; // 1.000000 USDC
const FEE_BPS = 50n; // 0.50%, snapshotted by DeployLocal.s.sol
const feeOf = (gross: bigint) => (gross * FEE_BPS) / 10_000n;
const FEE = feeOf(TASK_AMOUNT); // 0.005000 USDC
const WORKER_NET = TASK_AMOUNT - FEE; // 0.995000 USDC
const POSTER_MINT = 10_000n * ONE_USDC;

// Dispute resolved at 60% to the worker: mirrors SICEscrow.resolveDispute math.
const DISPUTE_SHARE_BPS = 6000n;
const DISPUTE_WORKER_GROSS = (TASK_AMOUNT * DISPUTE_SHARE_BPS) / 10_000n; // 0.600000
const DISPUTE_FEE = feeOf(DISPUTE_WORKER_GROSS); // 0.003000
const DISPUTE_WORKER_NET = DISPUTE_WORKER_GROSS - DISPUTE_FEE; // 0.597000
const DISPUTE_POSTER_REFUND = TASK_AMOUNT - DISPUTE_WORKER_GROSS; // 0.400000

const EDGE_OK = "ALL EDGE SCENARIOS PASSED";

const transcript: string[] = [];
const failures: string[] = [];

function log(line: string): void {
  transcript.push(line);
  console.log(line);
}

function flushTranscript(outcome: string): void {
  if (!artifactsEnabled()) {
    console.error(`--no-write: transcript and SVG not written (${outcome})`);
    return;
  }
  // A failed run must never overwrite the committed passing transcript or SVG.
  const lines = outcome === EDGE_OK ? [...transcript, `outcome: ${outcome}`] : transcript;
  const written = publishArtifacts(outcome, EDGE_OK, [
    { path: TRANSCRIPT_PATH, content: `${lines.join("\n")}\n` },
    { path: SVG_PATH, content: transcriptToSvg(lines, { title: "npm run demo:edge - SIC lifecycle edge scenarios" }) },
  ]);
  if (!written) console.error(`transcript not written (${outcome})`);
}

function fmt(units: bigint): string {
  const sign = units < 0n ? "-" : "";
  const abs = units < 0n ? -units : units;
  const frac = (abs % ONE_USDC).toString().padStart(USDC_DECIMALS, "0");
  return `${sign}${abs / ONE_USDC}.${frac}`;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? "";
}

type RunResult = { stdout: string; stderr: string };

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? PACKAGE_ROOT,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => reject(new Error(`${command}: ${error.message}`)));
    child.once("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const tail = (stderr || stdout).split(/\r?\n/).slice(-30).join("\n");
        reject(new Error(`${command} ${args.join(" ")} exited with ${code}\n${tail}`));
      }
    });
  });
}

async function versionOf(command: string): Promise<string> {
  try {
    const { stdout } = await run(command, ["--version"], { timeoutMs: 20_000 });
    return firstLine(stdout) || "unknown";
  } catch {
    return "not found";
  }
}

function missingToolError(command: string): Error {
  return new Error(
    `\`${command}\` was not found in PATH. Install Foundry (https://book.getfoundry.sh) and add its bin directory to PATH, ` +
      `e.g. on Windows: $env:PATH = "$env:USERPROFILE\\.foundry\\bin;$env:PATH"`,
  );
}

async function requireTool(command: string): Promise<void> {
  try {
    if (command === "npx" && process.platform === "win32") await run("cmd", ["/c", "npx", "--version"], { timeoutMs: 20_000 });
    else await run(command, ["--version"], { timeoutMs: 20_000 });
  } catch {
    throw missingToolError(command);
  }
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForRpc(): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      await run("cast", ["chain-id", "--rpc-url", RPC_URL], { timeoutMs: 5_000 });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`Anvil did not answer on ${RPC_URL} within 20s.`);
}

async function usdcBalance(usdc: string, account: string): Promise<bigint> {
  const { stdout } = await run("cast", ["call", usdc, "balanceOf(address)(uint256)", account, "--rpc-url", RPC_URL], {
    timeoutMs: 30_000,
  });
  const match = stdout.trim().match(/^(\d+)/);
  if (!match) throw new Error(`Unexpected cast output for balanceOf(${account}): ${stdout}`);
  return BigInt(match[1]);
}

type Balances = { poster: bigint; worker: bigint; treasury: bigint; escrow: bigint };

type Actors = { poster: AnvilAccount; worker: AnvilAccount; treasury: string };

async function balances(usdc: string, escrow: string, actors: Actors): Promise<Balances> {
  return {
    poster: await usdcBalance(usdc, actors.poster.address),
    worker: await usdcBalance(usdc, actors.worker.address),
    treasury: await usdcBalance(usdc, actors.treasury),
    escrow: await usdcBalance(usdc, escrow),
  };
}

function showBalances(label: string, value: Balances): void {
  log(
    `${label}: poster ${fmt(value.poster)} worker ${fmt(value.worker)} treasury ${fmt(value.treasury)} escrow ${fmt(value.escrow)}`,
  );
}

/** Reads the latest block timestamp (Anvil may be time-travelled ahead of the wall clock). */
async function chainTimestamp(): Promise<bigint> {
  const { stdout } = await run("cast", ["block", "latest", "--field", "timestamp", "--rpc-url", RPC_URL], {
    timeoutMs: 15_000,
  });
  const match = stdout.trim().match(/^(0x[0-9a-fA-F]+|\d+)/);
  if (!match) throw new Error(`Unexpected cast block output: ${stdout}`);
  return BigInt(match[1]);
}

/** Moves Anvil time forward and mines one block, so the next call sees the new timestamp. */
async function increaseTime(seconds: bigint): Promise<void> {
  await run("cast", ["rpc", "evm_increaseTime", seconds.toString(), "--rpc-url", RPC_URL], { timeoutMs: 15_000 });
  await run("cast", ["rpc", "evm_mine", "--rpc-url", RPC_URL], { timeoutMs: 15_000 });
  log(`  chain time +${seconds}s (evm_increaseTime + evm_mine)`);
}

type ToolResult = { text: string; isError: boolean; json: Record<string, unknown> | null };

async function callTool(caller: McpToolCaller, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await caller.callTool(name, args);
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(result.text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { ...result, json };
}

function expectOk(label: string, result: ToolResult): Record<string, unknown> {
  if (result.isError) throw new Error(`${label} failed: ${result.text}`);
  if (!result.json) throw new Error(`${label} returned non-JSON output: ${result.text}`);
  return result.json;
}

/** viem shortMessage normally keeps only the function name; a decoded reason is checked when present. */
const REVERT_REASON = /(?:reverted with (?:the following )?reason:?\s*|custom error '?|Error: )([A-Za-z_][A-Za-z0-9_]*)/;

function expectRevert(label: string, result: ToolResult, expectedFunction: string, expectedReason: string): void {
  if (!result.isError) throw new Error(`${label}: expected a revert, but the call succeeded.`);
  const text = result.text;
  if (!firstLine(text).includes(expectedFunction)) throw new Error(`${label}: revert does not mention ${expectedFunction}: ${firstLine(text)}`);
  const reason = text.match(REVERT_REASON)?.[1];
  if (reason !== undefined) {
    if (reason !== expectedReason) throw new Error(`${label}: reverted with ${reason}, expected ${expectedReason}.`);
    log(`negative ${label}: reverted in ${expectedFunction} with ${reason}`);
    return;
  }
  // The MCP server returns viem's shortMessage, which drops custom-error args. The call is
  // ordered so the named function is the only possible failure; the expected cause is logged.
  log(`negative ${label}: reverted in ${expectedFunction} (MCP exposes no reason; contract cause: ${expectedReason})`);
}

function expectExact(label: string, actual: bigint, expected: bigint): void {
  const ok = actual === expected;
  if (!ok) failures.push(label);
  log(`assert ${label}: expected ${fmt(expected)} got ${fmt(actual)} ${ok ? "OK" : "FAIL"}`);
}

function expectTrue(label: string, condition: boolean): void {
  if (!condition) failures.push(label);
  log(`assert ${label}: ${condition ? "OK" : "FAIL"}`);
}

type BroadcastTx = { transactionType?: string; contractName?: string; contractAddress?: string | null };

function readDeployedAddresses(): { usdc: string; escrow: string } {
  const file = path.join(UPSTREAM_ROOT, "broadcast", "DeployLocal.s.sol", "31337", "run-latest.json");
  if (!existsSync(file)) throw new Error(`No deploy broadcast at ${file}.`);
  const json = JSON.parse(readFileSync(file, "utf8")) as { transactions?: BroadcastTx[] };
  const creates = (json.transactions ?? []).filter((tx) => tx.transactionType === "CREATE");
  const usdc = creates.find((tx) => tx.contractName === "MockUSDC")?.contractAddress;
  const escrow = creates.find((tx) => tx.contractName === "SICEscrow")?.contractAddress;
  if (!usdc || !escrow) throw new Error(`Broadcast ${file} is missing MockUSDC or SICEscrow.`);
  return { usdc, escrow };
}

type Callers = { poster: McpToolCaller; worker: McpToolCaller; arbiter: McpToolCaller };

type DemoContext = {
  usdc: string;
  escrow: string;
  actors: Actors;
  callers: Callers;
  reviewWindow: bigint;
};

async function readTask(caller: McpToolCaller, taskId: string): Promise<Record<string, unknown>> {
  return expectOk("sic_read_task", await callTool(caller, "sic_read_task", { taskId }));
}

async function expectStatus(caller: McpToolCaller, taskId: string, expected: string): Promise<void> {
  const task = await readTask(caller, taskId);
  expectTrue(`task ${taskId} status ${expected} (got ${String(task.statusName)})`, task.statusName === expected);
}

/** Posts a 1 USDC task with a deadline relative to chain time (Anvil may be time-travelled). */
async function postTask(caller: McpToolCaller, spec: string, ttlSeconds: bigint): Promise<string> {
  const deadline = (await chainTimestamp()) + ttlSeconds;
  const posted = expectOk(
    "sic_post_task",
    await callTool(caller, "sic_post_task", { amountUsdc: "1", deadline: deadline.toString(), spec }),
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

type Deltas = { poster: bigint; worker: bigint; treasury: bigint; escrow: bigint };

/**
 * Runs one isolated scenario (its own task ids) and asserts the exact balance deltas
 * from start to end, sign included, plus USDC conservation.
 */
async function scenario(ctx: DemoContext, name: string, expected: Deltas, steps: (start: Balances) => Promise<void>): Promise<void> {
  log(`\n=== scenario ${name} ===`);
  const before = failures.length;
  const start = await balances(ctx.usdc, ctx.escrow, ctx.actors);
  showBalances("balances start", start);
  await steps(start);
  const end = await balances(ctx.usdc, ctx.escrow, ctx.actors);
  showBalances("balances end", end);
  expectExact("poster delta", end.poster - start.poster, expected.poster);
  expectExact("worker delta", end.worker - start.worker, expected.worker);
  expectExact("treasury delta", end.treasury - start.treasury, expected.treasury);
  expectExact("escrow delta", end.escrow - start.escrow, expected.escrow);
  expectExact(
    "conservation",
    end.poster + end.worker + end.treasury + end.escrow,
    start.poster + start.worker + start.treasury + start.escrow,
  );
  log(`scenario ${name}: ${failures.length === before ? "PASSED" : "FAILED"}`);
}

async function scenarioDisputeResolve(ctx: DemoContext): Promise<void> {
  await scenario(
    ctx,
    "dispute -> arbiter resolve at 60%",
    { poster: -TASK_AMOUNT + DISPUTE_POSTER_REFUND, worker: DISPUTE_WORKER_NET, treasury: DISPUTE_FEE, escrow: 0n },
    async () => {
      const taskId = await postTask(ctx.callers.poster, "Edge task D: disputed deliverable", 3600n);
      await claimTask(ctx.callers.worker, taskId);
      await submitResult(ctx.callers.worker, taskId, "First attempt, disputed by the worker.");

      expectRevert(
        "resolve before dispute",
        await callTool(ctx.callers.arbiter, "sic_resolve", { taskId, workerShareBps: Number(DISPUTE_SHARE_BPS) }),
        "resolveDispute",
        "InvalidStatus",
      );

      const disputed = expectOk(
        "sic_dispute",
        await callTool(ctx.callers.worker, "sic_dispute", { taskId, reason: "Result does not match the spec." }),
      );
      log(`  dispute taskId ${taskId} tx ${String(disputed.tx)} status ${String(disputed.status)}`);

      expectRevert(
        "resolve by non-arbiter",
        await callTool(ctx.callers.poster, "sic_resolve", { taskId, workerShareBps: Number(DISPUTE_SHARE_BPS) }),
        "resolveDispute",
        "NotArbiter",
      );

      const preview = expectOk(
        "sic_preview_resolve",
        await callTool(ctx.callers.poster, "sic_preview_resolve", { taskId, workerBps: DISPUTE_SHARE_BPS.toString() }),
      );
      log(
        `  preview ${DISPUTE_SHARE_BPS} bps: workerGross ${String(preview.workerGross)} fee ${String(preview.fee)} workerNet ${String(preview.workerNet)} posterRefund ${String(preview.posterRefund)}`,
      );
      expectExact("preview workerGross", BigInt(String(preview.workerGross)), DISPUTE_WORKER_GROSS);
      expectExact("preview fee", BigInt(String(preview.fee)), DISPUTE_FEE);
      expectExact("preview workerNet", BigInt(String(preview.workerNet)), DISPUTE_WORKER_NET);
      expectExact("preview posterRefund", BigInt(String(preview.posterRefund)), DISPUTE_POSTER_REFUND);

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
  await scenario(
    ctx,
    "finalize after review window (poster never accepts)",
    { poster: -TASK_AMOUNT, worker: WORKER_NET, treasury: FEE, escrow: 0n },
    async () => {
      const taskId = await postTask(ctx.callers.poster, "Edge task F: silent poster", 3600n);
      await claimTask(ctx.callers.worker, taskId);
      await submitResult(ctx.callers.worker, taskId, "Delivered; the poster goes silent.");

      expectRevert(
        "finalize before review window",
        await callTool(ctx.callers.poster, "sic_finalize", { taskId }),
        "finalizeTask",
        "ReviewWindowNotElapsed",
      );
      expectRevert(
        "refund while submitted",
        await callTool(ctx.callers.poster, "sic_refund", { taskId }),
        "refundTask",
        "NotRefundable",
      );

      await increaseTime(ctx.reviewWindow + 1n);

      expectRevert(
        "dispute after review window",
        await callTool(ctx.callers.poster, "sic_dispute", { taskId, reason: "Too late to dispute." }),
        "disputeTask",
        "ReviewWindowElapsed",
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
      const taskId = await postTask(ctx.callers.poster, "Edge task R: nobody claims", 60n);
      expectExact("escrow after post", await usdcBalance(ctx.usdc, ctx.escrow), start.escrow + TASK_AMOUNT);
      expectRevert(
        "refund before deadline",
        await callTool(ctx.callers.poster, "sic_refund", { taskId }),
        "refundTask",
        "DeadlineNotReached",
      );
      await increaseTime(61n);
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
      const taskId = await postTask(ctx.callers.poster, "Edge task C: cancelled before claim", 3600n);
      expectExact("escrow after post", await usdcBalance(ctx.usdc, ctx.escrow), start.escrow + TASK_AMOUNT);
      expectRevert(
        "cancel by non-poster",
        await callTool(ctx.callers.worker, "sic_cancel", { taskId }),
        "cancelTask",
        "NotPoster",
      );
      const cancelled = expectOk("sic_cancel", await callTool(ctx.callers.poster, "sic_cancel", { taskId }));
      log(`  cancel taskId ${taskId} tx ${String(cancelled.tx)} status ${String(cancelled.status)}`);
      await expectStatus(ctx.callers.poster, taskId, "Cancelled");
    },
  );
}

async function main(): Promise<void> {
  for (const tool of ["anvil", "forge", "cast", "npx"]) await requireTool(tool);

  const nodeVersion = `node ${process.version}`;
  const anvilVersion = await versionOf("anvil");
  const forgeVersion = await versionOf("forge");
  log("SIC escrow edge-scenario demo");
  log(`date: ${new Date().toISOString()}`);
  log(`${nodeVersion}; ${anvilVersion}; ${forgeVersion}; ${MCP_PACKAGE} (pinned)`);

  if (await portInUse(Number(PORT))) throw new Error(`Port ${PORT} is already in use. Set SIC_DEMO_EDGE_PORT to a free port.`);
  if (!existsSync(UPSTREAM_ROOT)) throw new Error(`Missing upstream checkout at ${UPSTREAM_ROOT}.`);

  let anvil: ChildProcess | undefined;
  let poster: McpToolCaller | undefined;
  let worker: McpToolCaller | undefined;
  let arbiter: McpToolCaller | undefined;
  try {
    log(`starting fresh anvil on ${RPC_URL} (chain 31337)`);
    anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", PORT, "--chain-id", "31337"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    anvil.once("error", () => {});
    // Anvil prints its development accounts and keys on startup. Keep only enough
    // output to parse them, and never log this buffer.
    let anvilOut = "";
    let anvilErr = "";
    anvil.stdout?.on("data", (chunk: Buffer) => {
      if (anvilOut.length < 64_000) anvilOut += chunk.toString();
    });
    anvil.stderr?.on("data", (chunk: Buffer) => {
      anvilErr += chunk.toString();
    });
    try {
      await waitForRpc();
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)} anvil: ${firstLine(anvilErr) || "(no output)"}`);
    }

    const accounts = parseAnvilAccounts(anvilOut);
    if (accounts.length < 5 || !accounts[0] || !accounts[1] || !accounts[2] || !accounts[3] || !accounts[4]) {
      throw new Error("Could not read the Anvil development accounts from its startup output.");
    }
    const deployer = accounts[0];
    const actors: Actors = { treasury: accounts[1].address, poster: accounts[3], worker: accounts[4] };

    const broadcast = path.join(UPSTREAM_ROOT, "broadcast", "DeployLocal.s.sol", "31337", "run-latest.json");
    rmSync(broadcast, { force: true });
    log("deploying upstream script/DeployLocal.s.sol (unmodified)");
    await run("forge", ["script", "script/DeployLocal.s.sol:DeployLocal", "--rpc-url", RPC_URL, "--broadcast", "--non-interactive"], {
      cwd: UPSTREAM_ROOT,
      env: { ...process.env, ["PRIVATE_KEY"]: deployer.privateKey },
      timeoutMs: 600_000,
    });
    const { usdc, escrow } = readDeployedAddresses();
    log(`deployed usdc ${usdc} escrow ${escrow}`);
    log(`poster ${actors.poster.address} (anvil #3, funded by the deploy script)`);
    log(`worker ${actors.worker.address} (anvil #4)`);
    log(`arbiter ${accounts[2].address} (anvil #2, immutable dispute arbiter)`);
    log(`treasury ${actors.treasury} (anvil #1)`);

    const mcpEnv = {
      SIC_RPC_URL: RPC_URL,
      SIC_ESCROW_ADDRESS: escrow,
      SIC_USDC_ADDRESS: usdc,
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_MCP_MAX_TASK_USDC: "5",
    };
    const signerEnv = (privateKey: string) => ({ ...mcpEnv, ["SIC_PRIVATE_KEY"]: privateKey });
    log(`starting three ${MCP_PACKAGE} servers over stdio (poster, worker, arbiter keys)`);
    poster = await createStdioMcpCaller({ args: ["-y", MCP_PACKAGE], env: signerEnv(actors.poster.privateKey) });
    worker = await createStdioMcpCaller({ args: ["-y", MCP_PACKAGE], env: signerEnv(actors.worker.privateKey) });
    arbiter = await createStdioMcpCaller({ args: ["-y", MCP_PACKAGE], env: signerEnv(accounts[2].privateKey) });

    // Guard: the whole demo relies on public Anvil keys, so it must never run on a real chain.
    const chain = expectOk("sic_config", await callTool(poster, "sic_config", {}));
    log(`chain ${String(chain.chainId)} signer poster ${String(chain.signer)} writesEnabled ${String(chain.writesEnabled)}`);
    if (String(chain.chainId) !== "31337") throw new Error(`Refusing to run on chain ${String(chain.chainId)}: public Anvil keys only.`);
    if (chain.writesEnabled !== true) throw new Error("The MCP server reports writesEnabled=false.");
    const reviewWindow = BigInt(String(chain.reviewWindow));
    log(`review window ${reviewWindow}s fee ${String(chain.feeBps)} bps arbiter ${String(chain.arbiter)}`);

    const ctx: DemoContext = {
      usdc,
      escrow,
      actors,
      callers: { poster, worker, arbiter },
      reviewWindow,
    };

    const start = await balances(usdc, escrow, actors);
    showBalances("balances start", start);
    expectExact("poster mint", start.poster, POSTER_MINT);
    expectExact("worker start", start.worker, 0n);
    expectExact("treasury start", start.treasury, 0n);
    expectExact("escrow start", start.escrow, 0n);

    await scenarioDisputeResolve(ctx);
    await scenarioFinalize(ctx);
    await scenarioRefund(ctx);
    await scenarioCancel(ctx);

    if (failures.length > 0) throw new Error(`Assertions failed: ${failures.join(", ")}`);
    log(`\n${EDGE_OK}`);
  } finally {
    await poster?.close().catch(() => {});
    await worker?.close().catch(() => {});
    await arbiter?.close().catch(() => {});
    if (anvil?.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(anvil.pid), "/T", "/F"], { stdio: "ignore" });
      else anvil.kill("SIGTERM");
    }
  }
}

let outcome = "FAILED";
try {
  await main();
  outcome = EDGE_OK;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  outcome = `FAILED: ${firstLine(error instanceof Error ? error.message : String(error))}`;
} finally {
  flushTranscript(outcome);
}
process.exitCode = outcome === EDGE_OK ? 0 : 1;
