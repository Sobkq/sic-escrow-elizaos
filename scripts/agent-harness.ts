/**
 * Shared harness for the demo scripts (scripts/demo.ts, scripts/demo-edge.ts).
 *
 * Both demos boot a fresh local Anvil, deploy the unmodified upstream
 * DeployLocal.s.sol, open MCP signer clients and assert exact USDC balance
 * deltas. That setup, the assertion helpers and the transactional transcript
 * publishing live here once, so a fix lands in both demos and their output stays
 * comparable.
 *
 * Every key is the public Foundry development account that the local Anvil
 * prints at startup; nothing is hardcoded. They hold no value and are only used
 * after the chain id is confirmed to be a local Anvil.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStdioMcpCaller, sicMcpEntry, type McpToolCaller } from "../src/mcp.js";
import { parseAnvilAccounts, type AnvilAccount } from "./anvil-accounts.js";
import { transcriptToSvg } from "./render-svg.js";
import { artifactsEnabled, publishArtifacts, type ArtifactFs } from "./transcript-store.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../../..");
export const UPSTREAM_ROOT = path.join(REPO_ROOT, "work", "upstream", "sic-escrow");
export const UPSTREAM_REPO = "https://github.com/siccfo/sic-escrow";
export const MCP_PACKAGE = "sic-escrow-mcp@0.1.0";

/** Bootstrap steps for the demo prerequisites: clone the upstream checkout, install its Foundry deps. */
export type SetupStep = "clone" | "forge-install";
export function setupSteps(upstreamExists: boolean, libEntries: number): SetupStep[] {
  const steps: SetupStep[] = [];
  if (!upstreamExists) steps.push("clone");
  if (libEntries === 0) steps.push("forge-install");
  return steps;
}

export const USDC_DECIMALS = 6;
export const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
export const TASK_AMOUNT = 1n * ONE_USDC; // 1.000000 USDC
export const FEE_BPS = 50n; // 0.50%, snapshotted by DeployLocal.s.sol
/** Fee the escrow takes from a gross amount: mirrors the contract's bps math. */
export const feeOf = (gross: bigint): bigint => (gross * FEE_BPS) / 10_000n;
export const FEE = feeOf(TASK_AMOUNT); // 0.005000 USDC
export const WORKER_NET = TASK_AMOUNT - FEE; // 0.995000 USDC
export const POSTER_MINT = 10_000n * ONE_USDC;

export type LogFn = (line: string) => void;

/** Formats base units (6 decimals) as a signed USDC amount. */
export function fmt(units: bigint): string {
  const sign = units < 0n ? "-" : "";
  const abs = units < 0n ? -units : units;
  const frac = (abs % ONE_USDC).toString().padStart(USDC_DECIMALS, "0");
  return `${sign}${abs / ONE_USDC}.${frac}`;
}

export function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? "";
}

export type RunResult = { stdout: string; stderr: string };
export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number };

/** Runs a command and resolves with its output; rejects with the exit code and the stderr tail. */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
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

export async function versionOf(command: string): Promise<string> {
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

export async function requireTool(command: string): Promise<void> {
  try {
    await run(command, ["--version"], { timeoutMs: 20_000 });
  } catch {
    throw missingToolError(command);
  }
}

export function portInUse(port: number): Promise<boolean> {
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForRpc(rpcUrl: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      await run("cast", ["chain-id", "--rpc-url", rpcUrl], { timeoutMs: 5_000 });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`Anvil did not answer on ${rpcUrl} within 20s.`);
}

export async function usdcBalance(usdc: string, account: string, rpcUrl: string): Promise<bigint> {
  const { stdout } = await run("cast", ["call", usdc, "balanceOf(address)(uint256)", account, "--rpc-url", rpcUrl], {
    timeoutMs: 30_000,
  });
  const match = stdout.trim().match(/^(\d+)/);
  if (!match) throw new Error(`Unexpected cast output for balanceOf(${account}): ${stdout}`);
  return BigInt(match[1]);
}

export type Balances = { poster: bigint; worker: bigint; treasury: bigint; escrow: bigint };
export type Deltas = Balances;
export type Actors = { poster: AnvilAccount; worker: AnvilAccount; treasury: string };

export async function balances(usdc: string, escrow: string, actors: Actors, rpcUrl: string): Promise<Balances> {
  return {
    poster: await usdcBalance(usdc, actors.poster.address, rpcUrl),
    worker: await usdcBalance(usdc, actors.worker.address, rpcUrl),
    treasury: await usdcBalance(usdc, actors.treasury, rpcUrl),
    escrow: await usdcBalance(usdc, escrow, rpcUrl),
  };
}

export function showBalances(log: LogFn, label: string, value: Balances): void {
  log(
    `${label}: poster ${fmt(value.poster)} worker ${fmt(value.worker)} treasury ${fmt(value.treasury)} escrow ${fmt(value.escrow)}`,
  );
}

export type ToolResult = { text: string; isError: boolean; json: Record<string, unknown> | null };

export async function callTool(caller: McpToolCaller, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await caller.callTool(name, args);
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(result.text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { ...result, json };
}

export function expectOk(label: string, result: ToolResult): Record<string, unknown> {
  if (result.isError) throw new Error(`${label} failed: ${result.text}`);
  if (!result.json) throw new Error(`${label} returned non-JSON output: ${result.text}`);
  return result.json;
}

/** viem shortMessage normally keeps only the function name; a decoded reason is checked when present. */
const REVERT_REASON = /(?:reverted with (?:the following )?reason:?\s*|custom error '?|Error: )([A-Za-z_][A-Za-z0-9_]*)/;

export function expectRevert(
  transcript: Transcript,
  label: string,
  result: ToolResult,
  expectedFunction: string,
  expectedReason: string,
): void {
  if (!result.isError) throw new Error(`${label}: expected a revert, but the call succeeded.`);
  const text = result.text;
  if (!firstLine(text).includes(expectedFunction)) throw new Error(`${label}: revert does not mention ${expectedFunction}: ${firstLine(text)}`);
  const reason = text.match(REVERT_REASON)?.[1];
  if (reason !== undefined) {
    if (reason !== expectedReason) throw new Error(`${label}: reverted with ${reason}, expected ${expectedReason}.`);
    transcript.log(`negative ${label}: reverted in ${expectedFunction} with ${reason}`);
    return;
  }
  // The MCP server returns viem's shortMessage, which drops custom-error args. The call is
  // ordered so the named function is the only possible failure; the expected cause is logged.
  transcript.log(`negative ${label}: reverted in ${expectedFunction} (MCP exposes no reason; contract cause: ${expectedReason})`);
}

export function expectExact(transcript: Transcript, label: string, actual: bigint, expected: bigint): void {
  const ok = actual === expected;
  if (!ok) transcript.failures.push(label);
  transcript.log(`assert ${label}: expected ${fmt(expected)} got ${fmt(actual)} ${ok ? "OK" : "FAIL"}`);
}

export function expectTrue(transcript: Transcript, label: string, condition: boolean): void {
  if (!condition) transcript.failures.push(label);
  transcript.log(`assert ${label}: ${condition ? "OK" : "FAIL"}`);
}

/** Asserts the exact balance deltas (sign included) and that total USDC is conserved. */
export function assertDeltas(transcript: Transcript, start: Balances, end: Balances, expected: Deltas): void {
  expectExact(transcript, "poster delta", end.poster - start.poster, expected.poster);
  expectExact(transcript, "worker delta", end.worker - start.worker, expected.worker);
  expectExact(transcript, "treasury delta", end.treasury - start.treasury, expected.treasury);
  expectExact(transcript, "escrow delta", end.escrow - start.escrow, expected.escrow);
  expectExact(
    transcript,
    "conservation",
    end.poster + end.worker + end.treasury + end.escrow,
    start.poster + start.worker + start.treasury + start.escrow,
  );
}

export function assertNoFailures(transcript: Transcript): void {
  if (transcript.failures.length > 0) throw new Error(`Assertions failed: ${transcript.failures.join(", ")}`);
}

export type FlushOptions = {
  /** The outcome that counts as a passing run and gets published. */
  okOutcome: string;
  transcriptPath: string;
  svgPath: string;
  svgTitle: string;
  /** Filesystem seam for tests; the real filesystem by default (see transcript-store). */
  fs?: ArtifactFs;
};

export type Transcript = {
  lines: string[];
  failures: string[];
  okOutcome: string;
  log: LogFn;
  flush(outcome: string): void;
};

/**
 * Collects the demo output and publishes it only after a passing run: a failed
 * run must never overwrite the committed transcript or SVG.
 */
export function createTranscript(options: FlushOptions, argv: readonly string[] = process.argv): Transcript {
  const lines: string[] = [];
  const failures: string[] = [];
  const log: LogFn = (line) => {
    lines.push(line);
    console.log(line);
  };
  return {
    lines,
    failures,
    okOutcome: options.okOutcome,
    log,
    flush(outcome) {
      if (!artifactsEnabled(argv)) {
        console.error(`--no-write: transcript and SVG not written (${outcome})`);
        return;
      }
      const content = outcome === options.okOutcome ? [...lines, `outcome: ${outcome}`] : lines;
      const written = publishArtifacts(
        outcome,
        options.okOutcome,
        [
          { path: options.transcriptPath, content: `${content.join("\n")}\n` },
          { path: options.svgPath, content: transcriptToSvg(content, { title: options.svgTitle }) },
        ],
        options.fs,
      );
      if (!written) console.error(`transcript not written (${outcome})`);
    },
  };
}

/**
 * Runs a demo body and records the outcome: a failure prints its first line,
 * every run flushes the transcript, and the exit code reflects the outcome.
 */
export async function runDemo(transcript: Transcript, body: () => Promise<void>): Promise<void> {
  let outcome = "FAILED";
  try {
    await body();
    outcome = transcript.okOutcome;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    outcome = `FAILED: ${firstLine(error instanceof Error ? error.message : String(error))}`;
  } finally {
    transcript.flush(outcome);
  }
  process.exitCode = outcome === transcript.okOutcome ? 0 : 1;
}

export type BroadcastTx = { transactionType?: string; contractName?: string; contractAddress?: string | null };

/** Reads the MockUSDC and SICEscrow addresses from the upstream deploy broadcast. */
export function readDeployedAddresses(upstreamRoot: string = UPSTREAM_ROOT): { usdc: string; escrow: string } {
  const file = path.join(upstreamRoot, "broadcast", "DeployLocal.s.sol", "31337", "run-latest.json");
  if (!existsSync(file)) throw new Error(`No deploy broadcast at ${file}.`);
  const json = JSON.parse(readFileSync(file, "utf8")) as { transactions?: BroadcastTx[] };
  const creates = (json.transactions ?? []).filter((tx) => tx.transactionType === "CREATE");
  const usdc = creates.find((tx) => tx.contractName === "MockUSDC")?.contractAddress;
  const escrow = creates.find((tx) => tx.contractName === "SICEscrow")?.contractAddress;
  if (!usdc || !escrow) throw new Error(`Broadcast ${file} is missing MockUSDC or SICEscrow.`);
  return { usdc, escrow };
}

export type DemoCallers = { poster: McpToolCaller; worker: McpToolCaller; arbiter?: McpToolCaller };

export type DemoSession = {
  transcript: Transcript;
  log: LogFn;
  rpcUrl: string;
  port: string;
  usdc: string;
  escrow: string;
  actors: Actors;
  callers: DemoCallers;
  reviewWindow: bigint;
  feeBps: bigint;
  arbiter: string;
  /** Reads the four start balances, logs them and asserts the fresh-chain invariants. */
  startBalances(): Promise<Balances>;
  /** Reads the four balances again (post-scenario). */
  readBalances(): Promise<Balances>;
  /** Closes every MCP client and kills Anvil. */
  close(): Promise<void>;
};

export type DemoSessionWithArbiter = Omit<DemoSession, "callers"> & { callers: DemoCallers & { arbiter: McpToolCaller } };

export type StartOptions = {
  /** First transcript line, e.g. "SIC two-agent Anvil demo". */
  title: string;
  /** Env var that overrides the Anvil port (e.g. SIC_DEMO_PORT). */
  portEnv: string;
  defaultPort: string;
  /** Also start an arbiter signer (anvil #2) and log it. */
  arbiter?: boolean;
};

/**
 * Boots the demo: checks the tools, starts a fresh Anvil, deploys the upstream
 * script, opens the MCP signer clients and refuses any chain but 31337.
 */
export function startDemo(transcript: Transcript, options: StartOptions & { arbiter: true }): Promise<DemoSessionWithArbiter>;
export function startDemo(transcript: Transcript, options: StartOptions): Promise<DemoSession>;
export async function startDemo(transcript: Transcript, options: StartOptions): Promise<DemoSession> {
  const log = transcript.log;
  for (const tool of ["anvil", "forge", "cast"]) await requireTool(tool);
  sicMcpEntry(); // the pinned local server must be installed (npm ci)

  const port = process.env[options.portEnv] ?? options.defaultPort;
  const rpcUrl = `http://127.0.0.1:${port}`;
  log(options.title);
  log(`date: ${new Date().toISOString()}`);
  log(`node ${process.version}; ${await versionOf("anvil")}; ${await versionOf("forge")}; ${MCP_PACKAGE} (pinned)`);

  if (await portInUse(Number(port))) throw new Error(`Port ${port} is already in use. Set ${options.portEnv} to a free port.`);
  if (!existsSync(UPSTREAM_ROOT)) throw new Error(`Missing upstream checkout at ${UPSTREAM_ROOT}.`);

  let anvil: ChildProcess | undefined;
  let poster: McpToolCaller | undefined;
  let worker: McpToolCaller | undefined;
  let arbiter: McpToolCaller | undefined;
  const stop = async (): Promise<void> => {
    await poster?.close().catch(() => {});
    await worker?.close().catch(() => {});
    await arbiter?.close().catch(() => {});
    if (anvil?.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(anvil.pid), "/T", "/F"], { stdio: "ignore" });
      else anvil.kill("SIGTERM");
    }
  };

  try {
    log(`starting fresh anvil on ${rpcUrl} (chain 31337)`);
    const node = spawn("anvil", ["--host", "127.0.0.1", "--port", port, "--chain-id", "31337"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    anvil = node;
    node.once("error", () => {});
    // Anvil prints its development accounts and keys on startup. Keep only enough
    // output to parse them, and never log this buffer.
    let anvilOut = "";
    let anvilErr = "";
    node.stdout?.on("data", (chunk: Buffer) => {
      if (anvilOut.length < 64_000) anvilOut += chunk.toString();
    });
    node.stderr?.on("data", (chunk: Buffer) => {
      anvilErr += chunk.toString();
    });
    try {
      await waitForRpc(rpcUrl);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)} anvil: ${firstLine(anvilErr) || "(no output)"}`);
    }

    const accounts = parseAnvilAccounts(anvilOut);
    const needsArbiter = options.arbiter === true;
    if (accounts.length < 5 || !accounts[0] || !accounts[1] || !accounts[3] || !accounts[4] || (needsArbiter && !accounts[2])) {
      throw new Error("Could not read the Anvil development accounts from its startup output.");
    }
    const deployer = accounts[0];
    const actors: Actors = { treasury: accounts[1].address, poster: accounts[3], worker: accounts[4] };

    const broadcast = path.join(UPSTREAM_ROOT, "broadcast", "DeployLocal.s.sol", "31337", "run-latest.json");
    rmSync(broadcast, { force: true });
    log("deploying upstream script/DeployLocal.s.sol (unmodified)");
    await run("forge", ["script", "script/DeployLocal.s.sol:DeployLocal", "--rpc-url", rpcUrl, "--broadcast", "--non-interactive"], {
      cwd: UPSTREAM_ROOT,
      env: { ...process.env, ["PRIVATE_KEY"]: deployer.privateKey },
      timeoutMs: 600_000,
    });
    const { usdc, escrow } = readDeployedAddresses();
    log(`deployed usdc ${usdc} escrow ${escrow}`);
    log(`poster ${actors.poster.address} (anvil #3, funded by the deploy script)`);
    log(`worker ${actors.worker.address} (anvil #4)`);
    if (needsArbiter) log(`arbiter ${accounts[2].address} (anvil #2, immutable dispute arbiter)`);
    log(`treasury ${actors.treasury} (anvil #1)`);

    const mcpEnv = {
      SIC_RPC_URL: rpcUrl,
      SIC_ESCROW_ADDRESS: escrow,
      SIC_USDC_ADDRESS: usdc,
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_MCP_MAX_TASK_USDC: "5",
    };
    const signerEnv = (privateKey: string) => ({ ...mcpEnv, ["SIC_PRIVATE_KEY"]: privateKey });
    log(
      needsArbiter
        ? `starting three ${MCP_PACKAGE} servers over stdio (poster, worker, arbiter keys)`
        : `starting two ${MCP_PACKAGE} servers over stdio (separate signer keys)`,
    );
    poster = await createStdioMcpCaller({ env: signerEnv(actors.poster.privateKey) });
    worker = await createStdioMcpCaller({ env: signerEnv(actors.worker.privateKey) });
    if (needsArbiter) arbiter = await createStdioMcpCaller({ env: signerEnv(accounts[2].privateKey) });

    // Guard: the whole demo relies on public Anvil keys, so it must never run on a real chain.
    const chain = expectOk("sic_config", await callTool(poster, "sic_config", {}));
    log(`chain ${String(chain.chainId)} signer poster ${String(chain.signer)} writesEnabled ${String(chain.writesEnabled)}`);
    if (String(chain.chainId) !== "31337") throw new Error(`Refusing to run on chain ${String(chain.chainId)}: public Anvil keys only.`);
    if (chain.writesEnabled !== true) throw new Error("The MCP server reports writesEnabled=false.");

    const session: DemoSession = {
      transcript,
      log,
      rpcUrl,
      port,
      usdc,
      escrow,
      actors,
      callers: { poster, worker, ...(arbiter ? { arbiter } : {}) },
      reviewWindow: BigInt(String(chain.reviewWindow)),
      feeBps: BigInt(String(chain.feeBps)),
      arbiter: String(chain.arbiter),
      async startBalances() {
        const start = await balances(usdc, escrow, actors, rpcUrl);
        showBalances(log, "balances start", start);
        expectExact(transcript, "poster mint", start.poster, POSTER_MINT);
        expectExact(transcript, "worker start", start.worker, 0n);
        expectExact(transcript, "treasury start", start.treasury, 0n);
        expectExact(transcript, "escrow start", start.escrow, 0n);
        return start;
      },
      readBalances() {
        return balances(usdc, escrow, actors, rpcUrl);
      },
      close: stop,
    };
    return session;
  } catch (error) {
    await stop();
    throw error;
  }
}
