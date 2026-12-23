// Minimal MCP caller abstraction: the ElizaOS action talks to this interface,
// so the handler can be unit-tested on a mock without spawning a server.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { redactEnvValues } from "./guards.js";
import { errorMessage } from "./guards/redact.js";

export type McpToolResult = { text: string; isError: boolean };

export interface McpToolCaller {
  listTools(): Promise<string[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
  /** Closes the underlying client/transport so the stdio child process does not leak. */
  close(): Promise<void>;
}

export type SicMcpOptions = {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** Signer name for this server (poster, worker, arbiter...), prefixed to its stderr. */
  label?: string;
  /** Where the redacted, labeled child stderr goes; process.stderr by default. */
  stderr?: (text: string) => void;
};

/** One MCP call never waits forever: 60 s unless SIC_MCP_TIMEOUT_MS says otherwise. */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;

/**
 * setTimeout stores its delay in a signed 32-bit int: a larger value fires
 * after 1 ms instead, which would silently disable every timeout.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Timeout for one MCP call in ms. `SIC_MCP_TIMEOUT_MS` must be a positive
 * number; unset, empty or invalid values fall back to the 60 s default (a
 * timeout is a safety net, so a typo must not disable it). A value above
 * MAX_TIMER_MS is refused with an error instead: it would disable the timer.
 */
export function mcpTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SIC_MCP_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_MCP_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MCP_TIMEOUT_MS;
  if (parsed > MAX_TIMER_MS) {
    throw new Error(
      `SIC_MCP_TIMEOUT_MS=${raw} is too large: the maximum is ${MAX_TIMER_MS} ms (2^31-1); setTimeout would fire after 1 ms and disable the timeout.`,
    );
  }
  return parsed;
}

/**
 * Raw MCP call result: the SDK returns a union (text content or a tool result),
 * and only the text content and the error flag are read here.
 */
export type McpRawResult = {
  content?: unknown;
  isError?: boolean;
  [key: string]: unknown;
};

/** The slice of the MCP client the caller uses; a test can supply it without a server. */
export type McpClientLike = {
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { timeout?: number },
  ): Promise<McpRawResult>;
  close(): Promise<void>;
};

export type McpCallerDeps = {
  /** Connects a client; defaults to a stdio client for the pinned local sic-escrow-mcp. */
  connect?: () => Promise<McpClientLike>;
};

export const SIC_MCP_PACKAGE = "sic-escrow-mcp";

const requireFromHere = createRequire(import.meta.url);

/**
 * Directory of the installed `sic-escrow-mcp`, resolved with Node's own module
 * lookup from this file. The package is a normal dependency and npm may hoist
 * it to the consumer's root `node_modules` (or nest it deeper), so a fixed
 * `<plugin>/node_modules` path only works inside this repo.
 */
function sicMcpPackageDir(): string {
  try {
    return path.dirname(requireFromHere.resolve(`${SIC_MCP_PACKAGE}/package.json`));
  } catch {
    // Older versions may not export ./package.json: resolve the main entry and
    // walk up to the directory that owns it.
    let dir = path.dirname(requireFromHere.resolve(SIC_MCP_PACKAGE));
    for (;;) {
      if (existsSync(path.join(dir, "package.json"))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) throw new Error(`${SIC_MCP_PACKAGE} package root not found from ${dir}.`);
      dir = parent;
    }
  }
}

/**
 * Entry point of the pinned `sic-escrow-mcp` dependency (the bin from its
 * manifest), so the plugin never fetches a floating latest version from the
 * network at call time. Resolution follows the same module lookup as the
 * plugin's own imports, so it works for any install layout.
 */
export function sicMcpEntry(): string {
  let packageDir: string;
  try {
    packageDir = sicMcpPackageDir();
  } catch {
    throw new Error(`${SIC_MCP_PACKAGE} is not installed. Run npm install ${SIC_MCP_PACKAGE}.`);
  }
  const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
    bin?: string | Record<string, string>;
  };
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[SIC_MCP_PACKAGE];
  if (!bin) throw new Error(`${SIC_MCP_PACKAGE} declares no "${SIC_MCP_PACKAGE}" bin.`);
  const entry = path.resolve(packageDir, bin);
  if (!existsSync(entry)) throw new Error(`${SIC_MCP_PACKAGE} entry ${entry} is missing. Run npm install.`);
  return entry;
}

/**
 * Env names a child process needs to start at all (Windows system vars, POSIX
 * home/temp/locale) plus the proxy/TLS settings a network call may need.
 * Everything else is dropped: the MCP server gets SIC_* configuration from the
 * explicit list below plus this allowlist, never the agent's whole environment.
 */
const CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "OS",
  "LANG",
  "LC_ALL",
  "SHELL",
  "USER",
  "LOGNAME",
  "TZ",
  // Outbound proxy and extra CA trust: needed when the RPC goes through a proxy
  // or a private CA, and harmless to the server. NODE_TLS_REJECT_UNAUTHORIZED is
  // deliberately absent: disabling TLS verification is never forwarded.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

/**
 * The exact SIC_* configuration the MCP server may see. An allowlist, not a
 * prefix: `SIC_GITHUB_TOKEN` or any future SIC_* secret must not leak to the
 * child just because it happens to start with SIC_.
 */
export const SIC_CHILD_ENV: ReadonlySet<string> = new Set([
  "SIC_RPC_URL",
  "SIC_PRIVATE_KEY",
  "SIC_MAINNET",
  "SIC_MCP_ALLOW_WRITES",
  "SIC_MCP_MAX_TASK_USDC",
  "SIC_MCP_MAX_TOTAL_USDC",
  "SIC_MCP_TIMEOUT_MS",
  "SIC_RPC_TIMEOUT_MS",
  "SIC_SPEND_LEDGER",
  "SIC_ESCROW_ADDRESS",
  "SIC_USDC_ADDRESS",
]);

/** Only allowed env reaches the MCP child: the explicit SIC_* list plus the system/proxy allowlist. */
export function mcpChildEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SIC_CHILD_ENV.has(name) || CHILD_ENV_ALLOWLIST.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}

/** stdio params for the pinned local sic-escrow-mcp over node; only allowed env is forwarded. */
export function sicMcpServerParams(options: SicMcpOptions = {}): StdioServerParameters {
  return {
    command: options.command ?? process.execPath,
    args: options.args ?? [sicMcpEntry()],
    env: mcpChildEnv({ ...process.env, ...options.env }),
  };
}

/**
 * Races a promise against a timer, so connect/listTools cannot hang the service
 * either. The losing promise is marked handled so a late rejection is not
 * unhandled.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, onTimeout?: () => void): Promise<T> {
  void promise.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out after ${timeoutMs} ms.`));
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Forwards one chunk of the child's stderr with secret env values redacted: a
 * server crash trace must never print a private key or API token.
 */
export function redactedStderr(
  env: NodeJS.ProcessEnv,
  sink: (text: string) => void = (text) => process.stderr.write(text),
): (chunk: Buffer | string) => void {
  return (chunk) => sink(redactEnvValues(String(chunk), env));
}

/**
 * Stderr of one MCP child, redacted and labeled with its signer: three server
 * processes in one demo must stay distinguishable in the log, and a crash
 * trace must never print a private key or proxy password.
 */
export function labeledStderr(
  env: NodeJS.ProcessEnv,
  label: string,
  sink: (text: string) => void = (text) => process.stderr.write(text),
): (chunk: Buffer | string) => void {
  const prefix = `[mcp ${label}] `;
  return (chunk) => {
    const text = redactEnvValues(String(chunk), env);
    const lines = text.split(/\r?\n/);
    const trailing = lines.pop() ?? "";
    const labeled = lines.map((line) => `${prefix}${line}\n`).join("");
    const tail = trailing === "" ? "" : `${prefix}${trailing}`;
    if (labeled || tail) sink(labeled + tail);
  };
}

/**
 * The plugin's own version, read from the manifest next to the running module
 * (`src/` in tests, `dist/` when built - both one level below the package
 * root): the MCP client handshake must never drift from the published package.
 * A manifest that cannot be read falls back to "0.0.0" - the version is
 * informational and must not stop the client.
 */
export function pluginVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    if (typeof manifest.version === "string" && manifest.version !== "") return manifest.version;
  } catch {
    // fall through to the neutral value
  }
  return "0.0.0";
}

async function connectStdio(options: SicMcpOptions, timeoutMs: number): Promise<McpClientLike> {
  const env = { ...process.env, ...options.env };
  const transport = new StdioClientTransport({ ...sicMcpServerParams(options), stderr: "pipe" });
  transport.stderr?.on("data", labeledStderr(env, options.label ?? "server", options.stderr));
  const client = new Client({ name: "sic-elizaos-plugin", version: pluginVersion() });
  await withTimeout(client.connect(transport), timeoutMs, "MCP connect", () => {
    void transport.close();
  });
  return client;
}

export async function createStdioMcpCaller(options: SicMcpOptions = {}, deps: McpCallerDeps = {}): Promise<McpToolCaller> {
  const env = { ...process.env, ...options.env };
  const timeout = mcpTimeoutMs(env);
  let client: McpClientLike;
  try {
    client = deps.connect ? await withTimeout(deps.connect(), timeout, "MCP connect") : await connectStdio(options, timeout);
  } catch (error) {
    // A startup error can quote the command, the env or server output: it is
    // redacted here, before it reaches the agent or a log.
    throw new Error(redactEnvValues(errorMessage(error), env));
  }
  return {
    async listTools(): Promise<string[]> {
      const { tools } = await withTimeout(client.listTools(), timeout, "MCP listTools");
      return tools.map((tool) => tool.name);
    },
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
      const content = (result.content ?? []) as { type: string; text?: string }[];
      const text = content.map((item) => item.text ?? "").join("\n");
      return { text, isError: Boolean(result.isError) };
    },
    async close(): Promise<void> {
      await client.close();
    },
  };
}
