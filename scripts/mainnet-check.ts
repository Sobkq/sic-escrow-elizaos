/**
 * Read-only Base mainnet check: proves the plugin can inspect the live SIC
 * deployment with no key at all. It refuses to run when SIC_PRIVATE_KEY or
 * SIC_MCP_ALLOW_WRITES is set, calls only read tools (never one from the write
 * set) and sends no transaction.
 *
 *   SIC_RPC_URL=https://mainnet.base.org \
 *   SIC_ESCROW_ADDRESS=0x6a156bb17046cb941b79ac7691b242163f98a472 \
 *   SIC_USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
 *   npm run mainnet:check
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStdioMcpCaller, SIC_MCP_PACKAGE, type McpToolCaller, type SicMcpOptions } from "../src/mcp.js";
import { BASE_MAINNET_CHAIN_ID, rpcChainId, SIC_WRITE_TOOL_NAMES } from "../src/guards.js";
import { envValue } from "../src/guards/limits.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const READ_TOOLS = ["sic_config", "sic_list_tasks", "sic_read_task"] as const;
const TASK_SAMPLE = 5;

/**
 * The npx spec of the MCP server, from the one source that pins it:
 * `dependencies["sic-escrow-mcp"]` in package.json (never a second hardcode).
 */
export function pinnedMcpSpec(): string {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const version = manifest.dependencies?.[SIC_MCP_PACKAGE];
  if (!version) throw new Error(`package.json does not pin ${SIC_MCP_PACKAGE}.`);
  return `${SIC_MCP_PACKAGE}@${version}`;
}

/**
 * Options for the read-only MCP caller. The command must be npx: the caller
 * defaults `command` to process.execPath, and `node -y <pkg>` is not a command
 * that runs anything - the -y/package flags belong to npx.
 */
export function mainnetCallerOptions(env: NodeJS.ProcessEnv = process.env): SicMcpOptions {
  // On Windows the npx shim is npx.cmd; spawn() without a shell cannot execute it as "npx".
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", args: ["-y", pinnedMcpSpec()], env };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? "";
}

async function main(): Promise<void> {
  for (const name of ["SIC_PRIVATE_KEY", "SIC_MCP_ALLOW_WRITES"] as const) {
    if (envValue(process.env, name)) fail(`${name} is set. This check is read-only: unset it and run again.`);
  }
  const rpcUrl = envValue(process.env, "SIC_RPC_URL");
  const escrow = envValue(process.env, "SIC_ESCROW_ADDRESS");
  const usdc = envValue(process.env, "SIC_USDC_ADDRESS");
  if (!rpcUrl || !escrow || !usdc) {
    fail("Set SIC_RPC_URL, SIC_ESCROW_ADDRESS and SIC_USDC_ADDRESS (public values only; no key is needed or accepted).");
  }

  const chainId = await rpcChainId(rpcUrl);
  console.log(`rpc chain id: ${chainId}`);
  if (chainId !== BASE_MAINNET_CHAIN_ID) {
    fail(`SIC_RPC_URL points to chain ${chainId}, not Base mainnet (${BASE_MAINNET_CHAIN_ID}). This script is a read-only Base mainnet check.`);
  }
  const env: Record<string, string> = { ...process.env, SIC_RPC_URL: rpcUrl, SIC_ESCROW_ADDRESS: escrow, SIC_USDC_ADDRESS: usdc, SIC_MAINNET: "true" } as Record<string, string>;
  // The MCP server requires the mainnet opt-in even for reads. It is a flag, not a key.
  console.log(`chain ${BASE_MAINNET_CHAIN_ID}: SIC_MAINNET=true set for the read-only child process`);

  const caller: McpToolCaller = await createStdioMcpCaller(mainnetCallerOptions(env));

  /** The only door: read tools from the fixed list, never a write tool. */
  const call = async (name: (typeof READ_TOOLS)[number], args: Record<string, unknown> = {}): Promise<string> => {
    if (SIC_WRITE_TOOL_NAMES.has(name) || !READ_TOOLS.includes(name)) throw new Error(`refusing ${name}: this check is read-only`);
    const result = await caller.callTool(name, args);
    if (result.isError) throw new Error(`${name} failed: ${firstLine(result.text)}`);
    return result.text;
  };

  try {
    console.log("sic_config:");
    console.log(await call("sic_config"));

    const listed = JSON.parse(await call("sic_list_tasks")) as { id: string; status: string; amountUsdc?: string }[];
    console.log(`sic_list_tasks: ${listed.length} task(s)${listed.length > 0 ? ` - ids ${listed.map((task) => task.id).join(", ")}` : ""}`);

    for (const task of listed.slice(0, TASK_SAMPLE)) {
      const taskJson = JSON.parse(await call("sic_read_task", { taskId: task.id })) as Record<string, unknown>;
      console.log(
        `sic_read_task ${task.id}: status ${String(taskJson.statusName)} amount ${String(taskJson.amountUsdc)} USDC poster ${String(taskJson.poster)}`,
      );
    }
    if (listed.length > TASK_SAMPLE) console.log(`(${listed.length - TASK_SAMPLE} more task(s) not read)`);
    console.log("READ-ONLY MAINNET CHECK OK: no key was used and no transaction was sent.");
  } finally {
    await caller.close();
  }
}

// Only run as a CLI: tests import the pure option builders above.
const invokedAsScript = (): boolean => {
  if (!process.argv[1]) return false;
  const argvHref = pathToFileURL(path.resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? argvHref.toLowerCase() === import.meta.url.toLowerCase()
    : argvHref === import.meta.url;
};
if (invokedAsScript()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
