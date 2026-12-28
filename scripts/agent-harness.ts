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
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStdioMcpCaller, SIC_MCP_PACKAGE, sicMcpEntry, type McpToolCaller } from "../src/mcp.js";
import { parseAnvilAccounts, type AnvilAccount } from "./anvil-accounts.js";
import { transcriptToSvg } from "./render-svg.js";
import { artifactsEnabled, publishArtifacts, writeFailedLog, type ArtifactFs } from "./transcript-store.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Finds the repository root by walking up from `start` to the nearest
 * checkout root (a directory with `.git`, file or directory - worktrees use a
 * file). A standalone clone of this package has the package at the repo root,
 * while the sic-escrow monorepo keeps it at local/integrations/elizaos, three
 * levels down. Falls back to `start` when no checkout marker exists (an
 * installed tarball has no .git).
 */
export function findRepoRoot(
  start: string,
  hasMarker: (dir: string) => boolean = (dir) => existsSync(path.join(dir, ".git")),
): string {
  const resolved = path.resolve(start);
  let dir = resolved;
  for (;;) {
    if (hasMarker(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return resolved;
    dir = parent;
  }
}

export const REPO_ROOT = findRepoRoot(PACKAGE_ROOT);
export const UPSTREAM_ROOT = path.join(REPO_ROOT, "work", "upstream", "sic-escrow");
export const UPSTREAM_REPO = "https://github.com/siccfo/sic-escrow";
/** Upstream commit the demos are tested against. */
export const UPSTREAM_REV = "748dba11d6abe08a79dd68070b35c719f764ca9f";

/** The missing-checkout error names the one command that fixes it, not just the path. */
export function missingUpstreamError(root: string = UPSTREAM_ROOT): Error {
  return new Error(`Missing upstream checkout at ${root}. Run \`npm run setup:demo\` to clone it and install its dependencies.`);
}

/** Version pinned in package.json - the one source, so a transcript never prints a stale one. */
function pinnedMcpVersion(): string {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const version = manifest.dependencies?.[SIC_MCP_PACKAGE];
  if (!version) throw new Error(`package.json does not pin ${SIC_MCP_PACKAGE}.`);
  return version;
}

export const MCP_PACKAGE = `${SIC_MCP_PACKAGE}@${pinnedMcpVersion()}`;

/**
 * Known repositories for foundry.lock entries (`lib/<name>`): the lock pins a
 * rev/tag, not a URL. An unknown dependency is reported, never guessed.
 */
export const FOUNDRY_DEP_REPOS: Record<string, string> = {
  "forge-std": "https://github.com/foundry-rs/forge-std",
  "openzeppelin-contracts": "https://github.com/OpenZeppelin/openzeppelin-contracts",
};

export type FoundryDep = { name: string; rev?: string; tag?: string };

/**
 * Parses the upstream foundry.lock into pinned dependencies. The lock maps
 * `lib/<name>` to `{ tag: { name, rev } }`, `{ rev }` or a plain string; every
 * shape is read tolerantly, an entry without a rev/tag is kept unpinned.
 */
export function parseFoundryLock(json: unknown): FoundryDep[] {
  if (!json || typeof json !== "object" || Array.isArray(json)) return [];
  const deps: FoundryDep[] = [];
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    const name = path.basename(key.replace(/\\/g, "/"));
    if (!name) continue;
    const dep: FoundryDep = { name };
    const visit = (node: unknown): void => {
      if (typeof node === "string") {
        if (/^[0-9a-f]{40}$/i.test(node)) dep.rev ??= node;
        else if (/^v?\d+\.\d+\.\d+/.test(node)) dep.tag ??= node;
      } else if (node && typeof node === "object") {
        for (const [field, child] of Object.entries(node as Record<string, unknown>)) {
          if (field === "rev" && typeof child === "string") dep.rev ??= child;
          else if (field === "name" && typeof child === "string") dep.tag ??= child;
          else visit(child);
        }
      }
    };
    visit(value);
    deps.push(dep);
  }
  // Explicit locale: the default follows the OS (Windows en-US vs Ubuntu
  // C.UTF-8), and a dependency order that differs per machine is not a pin.
  return deps.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * True only for a real dependency checkout: a `lib/<name>` with working-tree
 * content. An empty directory or one holding just `.git` is an interrupted
 * install, not an installed dependency.
 */
export function isInstalledDir(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).some((entry) => entry !== ".git");
}

/**
 * Dependencies that still need installing: a `lib/<name>` that is missing,
 * empty or has only `.git`. A partially populated lib/ (one dep present,
 * another missing) is completed instead of skipped as a whole.
 */
export function missingDeps(libDir: string, deps: FoundryDep[]): FoundryDep[] {
  return deps.filter((dep) => !isInstalledDir(path.join(libDir, dep.name)));
}

/** Fails when a checkout does not match foundry.lock: a tag name alone is not the pin. */
export function assertPinned(dep: FoundryDep, actualRev: string): void {
  if (!dep.rev) return;
  const actual = actualRev.trim();
  if (actual.toLowerCase() !== dep.rev.toLowerCase()) {
    throw new Error(`Foundry dependency ${dep.name} is checked out at ${actual}, but foundry.lock pins ${dep.rev}.`);
  }
}

/** Fails early on an unsupported Node.js: package.json declares engines >= 24. */
export function requireNode(minMajor = 24): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < minMajor) {
    throw new Error(`Node.js >= ${minMajor} is required (running ${process.version}).`);
  }
}

export const USDC_DECIMALS = 6;
export const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
export const TASK_AMOUNT = 1n * ONE_USDC; // 1.000000 USDC
/** Fee the escrow takes from a gross amount at `bps`: mirrors the contract's bps math. */
export const feeOf = (gross: bigint, bps: bigint): bigint => (gross * bps) / 10_000n;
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
export type RunOutput = RunResult & {
  code: number;
  /** Set when the child was killed by a signal (the timeout kill included). */
  signal?: NodeJS.Signals | null;
  /** Set when this run hit its timeout: the child was killed, not crashed. */
  timedOut?: boolean;
  /** Set when the child could not be spawned or killed: the platform error text. */
  spawnError?: string;
};
export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stage?: string };

/** How long a child gets to exit after the timeout kill before it is force-killed. */
const KILL_GRACE_MS = 5_000;

function runLabel(command: string, args: readonly string[], stage?: string): string {
  const invocation = `${command} ${args.join(" ")}`.trim();
  return stage ? `${stage} (${invocation})` : invocation;
}

/**
 * One failing run as one message: the stage, why it ended (timeout, spawn
 * failure, signal or exit code) and the output tail collected so far - never
 * just "exited with -1". Kept pure so every ending is pinned by a test.
 */
export function describeRunFailure(label: string, result: RunOutput, timeoutMs?: number): string {
  const tail = (result.stderr || result.stdout).split(/\r?\n/).slice(-30).join("\n");
  const reason = result.timedOut
    ? `timed out after ${timeoutMs ?? 0} ms`
    : result.spawnError
      ? `failed to run: ${result.spawnError}`
      : result.signal
        ? `was killed by ${result.signal}`
        : `exited with ${result.code}`;
  return `${label} ${reason}${tail.trim() ? `\n${tail}` : ""}`;
}

/** Runs a command once and resolves with its output and exit code, whatever the code is. */
function runChild(command: string, args: string[], options: RunOptions = {}): Promise<RunOutput> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs;
    const controller = timeoutMs ? new AbortController() : undefined;
    const label = runLabel(command, args, options.stage);
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, {
      cwd: options.cwd ?? PACKAGE_ROOT,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal: controller?.signal,
    });
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    if (controller && timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        // A child that ignores SIGTERM must not defeat the timeout: escalate once.
        killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref();
      }, timeoutMs);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      if (timedOut) {
        // AbortError from our own timeout: keep the SIGKILL escalation alive and
        // let the "close" handler resolve with timedOut=true.
        return;
      }
      cleanup();
      // A spawn/kill error is final, but the output collected so far is kept.
      reject(new Error(describeRunFailure(label, { code: -1, stdout, stderr, timedOut, spawnError: error.message }, timeoutMs)));
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolve({ code: code ?? -1, stdout, stderr, signal, timedOut });
    });
  });
}

/**
 * Runs a command and resolves with its output; rejects with the stage, the
 * cause (timeout, spawn failure, signal or exit code) and the output tail.
 */
export async function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const result = await runChild(command, args, options);
  if (result.code === 0 && !result.spawnError) return { stdout: result.stdout, stderr: result.stderr };
  throw new Error(describeRunFailure(runLabel(command, args, options.stage), result, options.timeoutMs));
}

/** Runs a command that may legitimately fail (a probe for an expected revert) and keeps its output. */
export function runAllowFailure(command: string, args: string[], options: RunOptions = {}): Promise<RunOutput> {
  return runChild(command, args, options);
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
      await run("cast", ["chain-id", "--rpc-url", rpcUrl], { timeoutMs: 5_000, stage: "wait for anvil" });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`Anvil did not answer on ${rpcUrl} within 20s.`);
}

/** Reads the escrow's feeBps straight from the contract - the demo must not trust a constant. */
export async function readFeeBps(escrow: string, rpcUrl: string): Promise<bigint> {
  const { stdout } = await run("cast", ["call", escrow, "feeBps()(uint256)", "--rpc-url", rpcUrl], {
    timeoutMs: 30_000,
    stage: "read feeBps",
  });
  const match = stdout.trim().match(/^(\d+)/);
  if (!match) throw new Error(`Unexpected cast output for feeBps(): ${stdout}`);
  return BigInt(match[1]);
}

export async function usdcBalance(usdc: string, account: string, rpcUrl: string): Promise<bigint> {
  const { stdout } = await run("cast", ["call", usdc, "balanceOf(address)(uint256)", account, "--rpc-url", rpcUrl], {
    timeoutMs: 30_000,
    stage: "read balanceOf",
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

/** Matches a decoded revert reason: the exact name, or a custom error with arguments ("InvalidStatus(2)"). */
export function reasonMatches(actual: string, expected: string): boolean {
  return actual === expected || actual.startsWith(`${expected}(`);
}

export type RevertProbe = {
  /** Address the MCP call was signed by. */
  from: string;
  /** Canonical signature, e.g. "claimTask(uint256)". */
  signature: string;
  /** Arguments: numbers as bigint, fixed bytes as 0x-hex. */
  args?: readonly (bigint | string)[];
};

/** One 32-byte ABI word: a number left-padded, or fixed bytes right-padded. */
export function encodeWord(arg: bigint | string): string {
  if (typeof arg === "bigint") {
    if (arg < 0n) throw new Error(`Cannot encode a negative argument: ${arg}`);
    return arg.toString(16).padStart(64, "0");
  }
  if (!arg.startsWith("0x")) throw new Error(`Fixed bytes must be 0x-hex (use bigint for numbers): ${arg}`);
  const hex = arg.slice(2);
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length > 64) throw new Error(`Cannot encode ${arg} as a 32-byte word.`);
  return hex.padEnd(64, "0");
}

/** Escrow errors the demos expect, for Foundry builds that print only the selector. */
const CAST_SELECTOR_ERRORS = [
  "PosterCannotWork()",
  "InvalidStatus(uint8)",
  "NotRefundable(uint8)",
  "NotArbiter()",
  "NotPoster()",
  "DeadlineNotReached()",
  "ReviewWindowElapsed()",
  "ReviewWindowNotElapsed()",
];

/**
 * Reproduces a reverting call with cast and returns the decoded reason
 * (e.g. "InvalidStatus(2)"), or undefined when the call does not revert. The
 * MCP returns only viem's shortMessage ("The contract function ... reverted."),
 * so this probe is the independent on-chain proof of the revert cause.
 */
export async function revertReason(probe: RevertProbe, escrow: string, rpcUrl: string): Promise<string | undefined> {
  const selector = firstLine((await run("cast", ["sig", probe.signature], { timeoutMs: 30_000 })).stdout);
  if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) throw new Error(`cast sig ${probe.signature} returned ${selector}`);
  const data = selector + (probe.args ?? []).map(encodeWord).join("");
  const result = await runAllowFailure("cast", ["call", escrow, data, "--from", probe.from, "--rpc-url", rpcUrl, "--json"], {
    timeoutMs: 30_000,
  });
  if (result.code === 0) return undefined;
  // Some Foundry versions (e.g. 1.7.1) print only the custom error selector, on stderr.
  const selectorHit = `${result.stderr}${result.stdout}`.match(/data: \\?"(0x[0-9a-fA-F]{8})/)?.[1];
  if (selectorHit) {
    for (const signature of CAST_SELECTOR_ERRORS) {
      const selector = firstLine((await run("cast", ["sig", signature], { timeoutMs: 30_000 })).stdout);
      if (selector.toLowerCase() !== selectorHit.toLowerCase()) continue;
      const name = signature.slice(0, signature.indexOf("("));
      const arg = `${result.stderr}${result.stdout}`.match(/data: \\?"0x[0-9a-fA-F]{8}([0-9a-fA-F]{64})/)?.[1];
      return arg ? `${name}(${BigInt(`0x${arg}`)})` : name;
    }
  }
  try {
    const json = JSON.parse(result.stdout) as {
      errors?: Array<{ message?: string; details?: { reason?: string; message?: string } }>;
      error?: { message?: string; reason?: string } | string;
      reason?: string;
      revertReason?: string;
    };
    return (
      json.errors?.[0]?.details?.reason ??
      json.errors?.[0]?.details?.message ??
      json.errors?.[0]?.message ??
      (typeof json.error === "string" ? json.error : json.error?.reason ?? json.error?.message) ??
      json.reason ??
      json.revertReason
    );
  } catch {
    return undefined;
  }
}

/**
 * Requires that the call reverted in `expectedFunction` for `expectedReason`.
 * The MCP text is used when it carries a reason; otherwise `verifiedReason`
 * (from a revertReason probe) must confirm the cause. No reason at all throws:
 * an unproven cause is never logged as a passing negative path.
 */
export function expectRevert(
  transcript: Transcript,
  label: string,
  result: ToolResult,
  expectedFunction: string,
  expectedReason: string,
  verifiedReason?: string,
): void {
  if (!result.isError) throw new Error(`${label}: expected a revert, but the call succeeded.`);
  const text = result.text;
  if (!firstLine(text).includes(expectedFunction)) throw new Error(`${label}: revert does not mention ${expectedFunction}: ${firstLine(text)}`);
  const reason = text.match(REVERT_REASON)?.[1] ?? verifiedReason;
  if (reason === undefined) {
    throw new Error(`${label}: no revert reason available (MCP text: ${JSON.stringify(firstLine(text))}); pass an on-chain probe.`);
  }
  if (!reasonMatches(reason, expectedReason)) throw new Error(`${label}: reverted with ${reason}, expected ${expectedReason}.`);
  transcript.log(`negative ${label}: reverted in ${expectedFunction} with ${reason}`);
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
      if (outcome !== options.okOutcome) {
        // A failed run leaves durable evidence beside the untouched artifacts.
        try {
          writeFailedLog(options.transcriptPath, `${[...content, `outcome: ${outcome}`].join("\n")}\n`, options.fs);
        } catch (error) {
          console.error(`failed-run log not written: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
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
 * Sink for MCP child stderr: every line becomes a transcript line, so it is
 * flushed into the transcript file (or the failed-run log) instead of dying
 * with the console scrollback.
 */
export function transcriptStderrSink(transcript: Transcript): (text: string) => void {
  return (text) => {
    for (const line of text.split(/\r?\n/)) if (line.trim()) transcript.log(line);
  };
}

/**
 * Runs a demo body and records the outcome: a failure prints its first line,
 * every run flushes the transcript, and the exit code reflects the outcome.
 */
export async function runDemo(transcript: Transcript, body: () => Promise<void>): Promise<void> {
  let outcome = "FAILED";
  let failed = false;
  try {
    await body();
    outcome = transcript.okOutcome;
  } catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.message : String(error));
    outcome = `FAILED: ${firstLine(error instanceof Error ? error.message : String(error))}`;
  }
  try {
    transcript.flush(outcome);
  } catch (flushError) {
    // A failing publish must never hide why the run failed in the first place.
    if (!failed) throw flushError;
    console.error(`transcript flush failed: ${flushError instanceof Error ? flushError.message : String(flushError)}`);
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
  requireNode();
  for (const tool of ["anvil", "forge", "cast"]) await requireTool(tool);
  sicMcpEntry(); // the pinned local server must be installed (npm ci)

  const port = (process.env[options.portEnv] ?? options.defaultPort).trim();
  const portNum = Number(port);
  if (!/^\d+$/.test(port) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`${options.portEnv} must be an integer port (1-65535), got: ${port || "(empty)"}`);
  }
  const rpcUrl = `http://127.0.0.1:${port}`;
  log(options.title);
  log(`date: ${new Date().toISOString()}`);
  log(`node ${process.version}; ${await versionOf("anvil")}; ${await versionOf("forge")}; ${MCP_PACKAGE} (pinned)`);

  if (await portInUse(portNum)) throw new Error(`Port ${port} is already in use. Set ${options.portEnv} to a free port.`);
  if (!existsSync(UPSTREAM_ROOT)) throw missingUpstreamError();

  let anvil: ChildProcess | undefined;
  let poster: McpToolCaller | undefined;
  let worker: McpToolCaller | undefined;
  let arbiter: McpToolCaller | undefined;
  const stop = async (): Promise<void> => {
    await poster?.close().catch(() => {});
    await worker?.close().catch(() => {});
    await arbiter?.close().catch(() => {});
    const proc = anvil;
    if (proc?.pid) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        const exited = new Promise<void>((resolve) => proc.once("close", () => resolve()));
        try {
          proc.kill("SIGTERM");
        } catch {
          // already gone
        }
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already gone
          }
          await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
        }
      }
    }
  };

  try {
    log(`starting fresh anvil on ${rpcUrl} (chain 31337)`);
    const node = spawn("anvil", ["--host", "127.0.0.1", "--port", port, "--chain-id", "31337"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    anvil = node;
    let spawnError: Error | undefined;
    node.once("error", (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
    });
    // Anvil prints its development accounts and keys on startup. Keep only enough
    // output to parse them, and never log this buffer.
    let anvilOut = "";
    let anvilErr = "";
    node.stdout?.on("data", (chunk: Buffer) => {
      if (anvilOut.length < 64_000) anvilOut += chunk.toString();
    });
    node.stderr?.on("data", (chunk: Buffer) => {
      if (anvilErr.length < 64_000) anvilErr += chunk.toString();
    });
    try {
      await waitForRpc(rpcUrl);
    } catch (error) {
      if (spawnError) throw new Error(`Failed to start anvil: ${spawnError.message}`);
      throw new Error(`${error instanceof Error ? error.message : String(error)} anvil: ${firstLine(anvilErr) || "(no output)"}`);
    }

    // RPC can answer before anvil flushes the account block to stdout; wait for it.
    const accountsDeadline = Date.now() + 10_000;
    let accounts = parseAnvilAccounts(anvilOut);
    while (accounts.length < 5 && Date.now() < accountsDeadline) {
      if (spawnError) throw new Error(`Failed to start anvil: ${spawnError.message}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      accounts = parseAnvilAccounts(anvilOut);
    }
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
      stage: "forge deploy",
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
    const mcpStderr = transcriptStderrSink(transcript);
    poster = await createStdioMcpCaller({ env: signerEnv(actors.poster.privateKey), label: "poster", stderr: mcpStderr });
    worker = await createStdioMcpCaller({ env: signerEnv(actors.worker.privateKey), label: "worker", stderr: mcpStderr });
    if (needsArbiter) {
      arbiter = await createStdioMcpCaller({ env: signerEnv(accounts[2].privateKey), label: "arbiter", stderr: mcpStderr });
    }

    // Guard: the whole demo relies on public Anvil keys, so it must never run on a real chain.
    const chain = expectOk("sic_config", await callTool(poster, "sic_config", {}));
    log(`chain ${String(chain.chainId)} signer poster ${String(chain.signer)} writesEnabled ${String(chain.writesEnabled)}`);
    if (String(chain.chainId) !== "31337") throw new Error(`Refusing to run on chain ${String(chain.chainId)}: public Anvil keys only.`);
    if (chain.writesEnabled !== true) throw new Error("The MCP server reports writesEnabled=false.");

    // The fee comes from the contract, not from a constant or the MCP's own report:
    // a server that hardcodes a fee must fail here instead of being believed.
    const feeBps = await readFeeBps(escrow, rpcUrl);
    const mcpFeeBps = chain.feeBps === undefined ? undefined : BigInt(String(chain.feeBps));
    log(`feeBps on-chain ${feeBps}${mcpFeeBps === undefined ? "" : ` (sic_config reports ${mcpFeeBps})`}`);
    if (mcpFeeBps !== undefined && mcpFeeBps !== feeBps) {
      throw new Error(`sic_config reports feeBps ${mcpFeeBps}, but the escrow contract has ${feeBps}.`);
    }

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
      feeBps,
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
