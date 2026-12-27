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
 * number; unset, empty, invalid or oversized values fall back to the 60 s
 * default (a timeout is a safety net, so a typo must not disable it). The
 * oversized case matches `rpcTimeoutMs`: a value above MAX_TIMER_MS would fire
 * after 1 ms instead of waiting, so it is clamped to the safe default, never
 * passed to setTimeout and never turned into a startup error.
 *
 * On Windows env names are case-insensitive: `sic_mcp_timeout_ms` is read as
 * `SIC_MCP_TIMEOUT_MS`, the same way the guards and `mcpChildEnv` see it.
 */
export function mcpTimeoutMs(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): number {
  const read = (key: string): string | undefined => {
    const direct = env[key]?.trim();
    if (direct) return direct;
    if (platform !== "win32") return undefined;
    for (const [name, value] of Object.entries(env)) {
      if (name.toUpperCase() === key) {
        const trimmed = value?.trim();
        if (trimmed) return trimmed;
      }
    }
    return undefined;
  };
  const raw = read("SIC_MCP_TIMEOUT_MS");
  if (!raw) return DEFAULT_MCP_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMER_MS) return DEFAULT_MCP_TIMEOUT_MS;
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

/**
 * Only allowed env reaches the MCP child: the explicit SIC_* list plus the
 * system/proxy allowlist. On Windows env names are case-insensitive: a
 * `sic_rpc_url` set by the user is read by the guards (which access
 * `env.SIC_RPC_URL`) but would be dropped by an exact-name match. There the
 * name is matched case-insensitively and forwarded under its canonical
 * uppercase spelling, so the child sees exactly what the guards saw. On POSIX
 * names are case-sensitive and the spelling is preserved. `platform` is a
 * parameter only so both behaviours are testable from one OS.
 */
export function mcpChildEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const caseInsensitive = platform === "win32";
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "") continue;
    const upper = name.toUpperCase();
    if (caseInsensitive && SIC_CHILD_ENV.has(upper)) {
      if (out[upper] === undefined) out[upper] = trimmed;
    } else if (SIC_CHILD_ENV.has(name)) {
      if (out[name] === undefined) out[name] = trimmed;
    } else if (CHILD_ENV_ALLOWLIST.has(upper)) {
      const existing = Object.keys(out).find((k) => k.toUpperCase() === upper);
      if (!existing) out[name] = trimmed;
    }
  }
  return out;
}

function mergeEnv(...sources: Array<NodeJS.ProcessEnv | Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (process.platform === "win32") {
        const upper = key.toUpperCase();
        for (const existing of Object.keys(merged)) {
          if (existing.toUpperCase() === upper) delete merged[existing];
        }
      }
      merged[key] = value;
    }
  }
  return merged;
}

/** stdio params for the pinned local sic-escrow-mcp over node; only allowed env is forwarded. */
export function sicMcpServerParams(options: SicMcpOptions = {}): StdioServerParameters {
  const args = options.args?.filter((a) => a.trim().length > 0) ?? [];
  return {
    command: options.command?.trim() || process.execPath,
    args: args.length > 0 ? args : [sicMcpEntry()],
    env: mcpChildEnv(mergeEnv(process.env, options.env ?? {})),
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
 *
 * A single logical line may arrive split across several chunks: the prefix is
 * added only when a new line starts, never repeated for a continuation chunk.
 */
export function labeledStderr(
  env: NodeJS.ProcessEnv,
  label: string,
  sink: (text: string) => void = (text) => process.stderr.write(text),
): (chunk: Buffer | string) => void {
  const prefix = `[mcp ${label}] `;
  let atLineStart = true;
  return (chunk) => {
    const text = redactEnvValues(String(chunk), env);
    if (text === "") return;
    const parts = text.split(/(\r?\n)/);
    let out = "";
    for (const part of parts) {
      if (part === "") continue;
      if (part === "\n" || part === "\r\n") {
        if (atLineStart) out += prefix;
        out += part;
        atLineStart = true;
      } else {
        if (atLineStart) {
          out += prefix;
          atLineStart = false;
        }
        out += part;
      }
    }
    if (out) sink(out);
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

async function connectStdio(
  options: SicMcpOptions,
  timeoutMs: number,
): Promise<{ client: McpClientLike; transport: StdioClientTransport }> {
  const env = mergeEnv(process.env, options.env ?? {});
  const transport = new StdioClientTransport({ ...sicMcpServerParams(options), stderr: "pipe" });
  transport.stderr?.on("data", labeledStderr(env, options.label ?? "server", options.stderr));
  const client = new Client({ name: "sic-elizaos-plugin", version: pluginVersion() });
  try {
    await withTimeout(client.connect(transport), timeoutMs, "MCP connect", () => {
      void transport.close().catch(() => undefined);
    });
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
  return { client, transport };
}

export async function createStdioMcpCaller(options: SicMcpOptions = {}, deps: McpCallerDeps = {}): Promise<McpToolCaller> {
  const env = mergeEnv(process.env, options.env ?? {});
  const timeout = mcpTimeoutMs(env);
  let client: McpClientLike;
  let transport: { close(): Promise<void> } | undefined;
  let closed = false;
  let brokenMessage: string | null = null;
  try {
    if (deps.connect) {
      let timedOut = false;
      const connectPromise = Promise.resolve(deps.connect()).then((c) => {
        if (timedOut) void c.close().catch(() => undefined);
        return c;
      });
      try {
        client = await withTimeout(connectPromise, timeout, "MCP connect", () => {
          timedOut = true;
        });
      } catch (error) {
        timedOut = true;
        throw error;
      }
    } else {
      const connected = await connectStdio(options, timeout);
      client = connected.client;
      transport = connected.transport;
    }
  } catch (error) {
    // A startup error can quote the command, the env or server output: it is
    // redacted here, before it reaches the agent or a log.
    throw new Error(redactEnvValues(errorMessage(error), env));
  }

  let closePromise: Promise<void> | null = null;
  const awaitClose = async (): Promise<void> => {
    if (closePromise) {
      await closePromise;
      return;
    }
    closePromise = Promise.allSettled([client.close(), transport?.close()]).then(() => undefined);
    await closePromise;
  };

  const markBroken = (message: string): void => {
    if (brokenMessage) return;
    brokenMessage = message;
    closed = true;
    void awaitClose();
  };
  const assertOpen = (): void => {
    if (brokenMessage) throw new Error(brokenMessage);
    if (closed) throw new Error("MCP client is closed.");
  };

  return {
    async listTools(): Promise<string[]> {
      assertOpen();
      try {
        const { tools } = await withTimeout(client.listTools(), timeout, "MCP listTools", () => {
          markBroken("MCP client is broken after listTools timeout.");
        });
        return tools.map((tool) => tool.name);
      } catch (error) {
        if (!brokenMessage && !closed) markBroken(`MCP client is broken after listTools error: ${errorMessage(error)}`);
        throw error;
      }
    },
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
      assertOpen();
      try {
        const result = await withTimeout(
          client.callTool({ name, arguments: args }, undefined, { timeout }),
          timeout,
          "MCP callTool",
          () => {
            markBroken("MCP client is broken after callTool timeout.");
          },
        );
        const raw = (result && typeof result === "object" ? (result as { content?: unknown; isError?: unknown }).content : undefined);
        const content = Array.isArray(raw) ? (raw as { type: string; text?: string }[]) : [];
        const text = content.map((item) => item?.text ?? "").join("\n");
        const isError = Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError);
        return { text, isError };
      } catch (error) {
        if (!brokenMessage && !closed) markBroken(`MCP client is broken after callTool error: ${errorMessage(error)}`);
        throw error;
      }
    },
    async close(): Promise<void> {
      if (closed) {
        await closePromise;
        return;
      }
      closed = true;
      await awaitClose();
    },
  };
}
