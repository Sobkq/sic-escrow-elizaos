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
const TRANSCRIPT_PATH = path.join(PACKAGE_ROOT, "demo-transcript.log");
const SVG_PATH = path.join(PACKAGE_ROOT, "docs", "demo.svg");

const PORT = process.env.SIC_DEMO_PORT ?? "18545";
const RPC_URL = `http://127.0.0.1:${PORT}`;
const MCP_PACKAGE = "sic-escrow-mcp@0.1.0";

const USDC_DECIMALS = 6;
const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
const TASK_AMOUNT = 1n * ONE_USDC; // 1.000000 USDC
const FEE = 5_000n; // 0.50% of 1 USDC = 0.005000 USDC
const WORKER_NET = TASK_AMOUNT - FEE; // 0.995000 USDC
const POSTER_MINT = 10_000n * ONE_USDC;

const SPEC = "Demo task: summarise the SIC escrow settlement in one sentence.";
const RESULT = "SIC locks the poster's USDC and pays the worker on acceptance, minus the protocol fee.";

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
  const ok = "ALL ASSERTIONS PASSED";
  // A failed run must never overwrite the committed passing transcript or SVG.
  const lines = outcome === ok ? [...transcript, `outcome: ${outcome}`] : transcript;
  const written = publishArtifacts(outcome, ok, [
    { path: TRANSCRIPT_PATH, content: `${lines.join("\n")}\n` },
    { path: SVG_PATH, content: transcriptToSvg(lines, { title: "npm run demo - SIC two-agent Anvil demo" }) },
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

async function main(): Promise<void> {
  for (const tool of ["anvil", "forge", "cast", "npx"]) await requireTool(tool);

  const nodeVersion = `node ${process.version}`;
  const anvilVersion = await versionOf("anvil");
  const forgeVersion = await versionOf("forge");
  log("SIC two-agent Anvil demo");
  log(`date: ${new Date().toISOString()}`);
  log(`${nodeVersion}; ${anvilVersion}; ${forgeVersion}; ${MCP_PACKAGE} (pinned)`);

  if (await portInUse(Number(PORT))) throw new Error(`Port ${PORT} is already in use. Set SIC_DEMO_PORT to a free port.`);
  if (!existsSync(UPSTREAM_ROOT)) throw new Error(`Missing upstream checkout at ${UPSTREAM_ROOT}.`);

  let anvil: ChildProcess | undefined;
  let poster: McpToolCaller | undefined;
  let worker: McpToolCaller | undefined;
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
    if (accounts.length < 5 || !accounts[0] || !accounts[1] || !accounts[3] || !accounts[4]) {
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
    log(`treasury ${actors.treasury} (anvil #1)`);

    const mcpEnv = {
      SIC_RPC_URL: RPC_URL,
      SIC_ESCROW_ADDRESS: escrow,
      SIC_USDC_ADDRESS: usdc,
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_MCP_MAX_TASK_USDC: "5",
    };
    const signerEnv = (privateKey: string) => ({ ...mcpEnv, ["SIC_PRIVATE_KEY"]: privateKey });
    log(`starting two ${MCP_PACKAGE} servers over stdio (separate signer keys)`);
    poster = await createStdioMcpCaller({ args: ["-y", MCP_PACKAGE], env: signerEnv(actors.poster.privateKey) });
    worker = await createStdioMcpCaller({ args: ["-y", MCP_PACKAGE], env: signerEnv(actors.worker.privateKey) });

    // Guard: the whole demo relies on public Anvil keys, so it must never run on a real chain.
    const chain = expectOk("sic_config", await callTool(poster, "sic_config", {}));
    log(`chain ${String(chain.chainId)} signer poster ${String(chain.signer)} writesEnabled ${String(chain.writesEnabled)}`);
    if (String(chain.chainId) !== "31337") throw new Error(`Refusing to run on chain ${String(chain.chainId)}: public Anvil keys only.`);
    if (chain.writesEnabled !== true) throw new Error("The MCP server reports writesEnabled=false.");

    const start = await balances(usdc, escrow, actors);
    showBalances("balances start", start);
    expectExact("poster mint", start.poster, POSTER_MINT);
    expectExact("worker start", start.worker, 0n);
    expectExact("treasury start", start.treasury, 0n);
    expectExact("escrow start", start.escrow, 0n);

    log("step post: poster -> sic_post_task (open task, 1 USDC, worker claims next)");
    const posted = expectOk(
      "sic_post_task",
      await callTool(poster, "sic_post_task", { amountUsdc: "1", inSeconds: "86400", spec: SPEC }),
    );
    const taskId = String(posted.taskId);
    log(`  taskId ${taskId} tx ${String(posted.tx)} fee ${String(posted.fee)} workerNet ${String(posted.workerNet)}`);
    if (!taskId || taskId === "undefined") throw new Error("sic_post_task returned no taskId.");

    log("negative: poster claims own task (open task, poster is the signer -> PosterCannotWork)");
    expectRevert("claim own task", await callTool(poster, "sic_claim", { taskId }), "claimTask", "PosterCannotWork");

    log("step claim: worker -> sic_claim");
    const claimed = expectOk("sic_claim", await callTool(worker, "sic_claim", { taskId }));
    log(`  tx ${String(claimed.tx)} status ${String(claimed.status)}`);

    log("negative: accept before submit (assigned task, poster is the signer -> InvalidStatus)");
    expectRevert("accept before submit", await callTool(poster, "sic_accept", { taskId }), "acceptTask", "InvalidStatus");

    log("step submit: worker -> sic_submit");
    const submitted = expectOk("sic_submit", await callTool(worker, "sic_submit", { taskId, result: RESULT }));
    log(`  tx ${String(submitted.tx)} status ${String(submitted.status)}`);

    log("step accept: poster -> sic_accept");
    const accepted = expectOk("sic_accept", await callTool(poster, "sic_accept", { taskId }));
    log(`  tx ${String(accepted.tx)} status ${String(accepted.status)}`);

    const end = await balances(usdc, escrow, actors);
    showBalances("balances end", end);

    expectExact("poster delta", end.poster - start.poster, -TASK_AMOUNT);
    expectExact("worker delta", end.worker - start.worker, WORKER_NET);
    expectExact("treasury delta", end.treasury - start.treasury, FEE);
    expectExact("escrow delta", end.escrow - start.escrow, 0n);
    expectExact("conservation", end.poster + end.worker + end.treasury + end.escrow, start.poster);

    const task = expectOk("sic_read_task", await callTool(poster, "sic_read_task", { taskId }));
    expectTrue(`task status accepted (got ${String(task.statusName)})`, task.statusName === "Accepted");
    const feeSnapshot = BigInt(String(task.feeBpsSnapshot));
    if (feeSnapshot !== 50n) failures.push("task fee snapshot");
    log(`assert task fee snapshot: expected 50 bps got ${feeSnapshot} bps ${feeSnapshot === 50n ? "OK" : "FAIL"}`);

    if (failures.length > 0) throw new Error(`Assertions failed: ${failures.join(", ")}`);
    log("ALL ASSERTIONS PASSED");
  } finally {
    await poster?.close().catch(() => {});
    await worker?.close().catch(() => {});
    if (anvil?.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(anvil.pid), "/T", "/F"], { stdio: "ignore" });
      else anvil.kill("SIGTERM");
    }
  }
}

let outcome = "FAILED";
try {
  await main();
  outcome = "ALL ASSERTIONS PASSED";
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  outcome = `FAILED: ${firstLine(error instanceof Error ? error.message : String(error))}`;
} finally {
  flushTranscript(outcome);
}
process.exitCode = outcome === "ALL ASSERTIONS PASSED" ? 0 : 1;
