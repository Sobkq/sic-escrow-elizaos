// Client-side defense in depth for the SIC MCP tools. The MCP server enforces
// the same rules again (spend cap, mainnet opt-in, key handling); this layer
// makes sure a compromised or misconfigured server cannot talk the plugin into
// an unsafe call, and that nothing secret leaves it in a message.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { McpToolCaller, McpToolResult } from "./mcp.js";

export const USDC_DECIMALS = 6;
export const DEFAULT_MAX_TASK_USDC = "5";
export const DEFAULT_MAX_TOTAL_USDC = "10";
export const BASE_MAINNET_CHAIN_ID = 8453;

/** Every tool the published sic-escrow-mcp server exposes (upstream sdk/src/mcp.ts). */
export const SIC_TOOL_NAMES = [
  "sic_config",
  "sic_quote",
  "sic_read_task",
  "sic_preview_resolve",
  "sic_list_tasks",
  "sic_post_task",
  "sic_assign_worker",
  "sic_resolve",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_dispute",
  "sic_refund",
  "sic_cancel",
  "sic_finalize",
] as const;

const KNOWN_TOOLS = new Set<string>(SIC_TOOL_NAMES);

/** Tools that can move USDC or change task state; the Base mainnet gate covers exactly these. */
export const SIC_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "sic_post_task",
  "sic_assign_worker",
  "sic_resolve",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_dispute",
  "sic_refund",
  "sic_cancel",
  "sic_finalize",
]);

export type ChainIdProbe = () => Promise<number>;

export type GuardOptions = {
  /** Environment the guards read (defaults to process.env); the service passes the merged MCP env. */
  env?: NodeJS.ProcessEnv;
  /** Chain id source for the mainnet gate (defaults to eth_chainId over SIC_RPC_URL). */
  chainId?: ChainIdProbe;
  /** Running total of real sic_post_task spend (defaults to no tracking when omitted). */
  spend?: SpendTracker;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** Decimal USDC string ("5", "0.5") to base units; null when malformed or too precise. */
export function parseUsdc(value: string): bigint | null {
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > USDC_DECIMALS) return null;
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fraction.padEnd(USDC_DECIMALS, "0") || "0");
}

export function formatUsdc(units: bigint): string {
  const scale = 10n ** BigInt(USDC_DECIMALS);
  return `${units / scale}.${(units % scale).toString().padStart(USDC_DECIMALS, "0")}`;
}

/** SIC_MCP_MAX_TASK_USDC (default 5 USDC) in base units; a malformed limit refuses every spend. */
export function spendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIC_MCP_MAX_TASK_USDC?.trim() || DEFAULT_MAX_TASK_USDC;
  const parsed = parseUsdc(raw);
  if (parsed === null) {
    throw new Error(`SIC_MCP_MAX_TASK_USDC must be a decimal USDC amount such as "5", got "${raw}". Refusing to spend.`);
  }
  return parsed;
}

/** SIC_MCP_MAX_TOTAL_USDC (default 10 USDC) in base units; a malformed limit refuses every spend. */
export function totalSpendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIC_MCP_MAX_TOTAL_USDC?.trim() || DEFAULT_MAX_TOTAL_USDC;
  const parsed = parseUsdc(raw);
  if (parsed === null) {
    throw new Error(`SIC_MCP_MAX_TOTAL_USDC must be a decimal USDC amount such as "10", got "${raw}". Refusing to spend.`);
  }
  return parsed;
}

const LEDGER_AMOUNT = /^(?:0|[1-9]\d*)$/;

/**
 * Cumulative sic_post_task spend for one process. With SIC_SPEND_LEDGER set,
 * every real post is appended to a JSONL ledger (write + fsync) and the total
 * is re-read on start, so a restart cannot forget what was already spent. A
 * ledger that exists but cannot be parsed refuses to spend (fail closed): an
 * unreadable total is treated as exhausted, never as zero.
 */
export class SpendTracker {
  private spent: bigint;
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.spent = this.readLedger();
  }

  get total(): bigint {
    return this.spent;
  }

  get ledgerPath(): string | undefined {
    return this.env.SIC_SPEND_LEDGER?.trim() || undefined;
  }

  private readLedger(): bigint {
    const file = this.ledgerPath;
    if (!file || !existsSync(file)) return 0n;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER ${file} cannot be read (${errorMessage(error)}). Total spend is unknown.`);
    }
    let total = 0n;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (line.trim() === "") continue;
      let amount: unknown;
      try {
        amount = (JSON.parse(line) as { amount?: unknown }).amount;
      } catch {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} is not JSON. Total spend is unknown.`);
      }
      if (typeof amount !== "string" || !LEDGER_AMOUNT.test(amount)) {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} has no valid amount. Total spend is unknown.`);
      }
      total += BigInt(amount);
    }
    return total;
  }

  /** Refuses when this call would push the running total over the cap. */
  assertWithin(amount: bigint, env: NodeJS.ProcessEnv = this.env): void {
    const cap = totalSpendCapBaseUnits(env);
    if (this.spent + amount > cap) {
      throw new Error(
        `Refusing to post a task of ${formatUsdc(amount)} USDC: total spend ${formatUsdc(this.spent)} + ${formatUsdc(amount)} ` +
          `would exceed SIC_MCP_MAX_TOTAL_USDC ${formatUsdc(cap)} USDC.`,
      );
    }
  }

  /** Records one successful, non-dry-run post; the ledger entry is durable before the total moves. */
  record(amount: bigint): void {
    const file = this.ledgerPath;
    if (file) {
      const line = `${JSON.stringify({ ts: new Date().toISOString(), tool: "sic_post_task", amount: amount.toString() })}\n`;
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        const fd = openSync(file, "a");
        try {
          writeSync(fd, line);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        throw new Error(
          `Refusing to continue: the SIC_SPEND_LEDGER ${file} could not be written (${errorMessage(error)}). Total spend would be under-counted.`,
        );
      }
    }
    this.spent += amount;
  }
}

export function assertKnownTool(name: string): void {
  if (!KNOWN_TOOLS.has(name)) {
    throw new Error(`Unknown SIC tool "${name}". This plugin only calls the ${SIC_TOOL_NAMES.length} sic-escrow-mcp tools it knows.`);
  }
}

/** Parsed amount fields of a sic_post_task call; throws on a present but malformed value. */
function requestedAmounts(args: Record<string, unknown>): bigint[] {
  const requested: bigint[] = [];
  for (const field of ["amount", "amountUsdc"] as const) {
    const value = args[field];
    if (value === undefined) continue;
    const text = typeof value === "string" ? value.trim() : "";
    const parsed =
      text === "" ? null : field === "amount" ? (/^(?:0|[1-9]\d*)$/.test(text) ? BigInt(text) : null) : parseUsdc(text);
    if (parsed === null) {
      const hint =
        field === "amount" ? "Use integer base units (1 USDC = 1000000)." : 'Use a decimal USDC string such as "1" or "0.5".';
      // The value itself is never echoed: a mis-wired caller could pass a key here.
      const shown = typeof value === "string" ? `a ${value.length}-character string` : typeof value;
      throw new Error(`Refusing to post a task: ${field} is not a valid USDC amount (${shown}). ${hint}`);
    }
    requested.push(parsed);
  }
  return requested;
}

/**
 * Spend cap for fund-locking calls: sic_post_task is the only tool that takes an
 * amount (sic_assign_worker moves no USDC). Both amount forms are checked, so a
 * call that passes both still cannot exceed the cap in either unit. An amount that
 * is present but cannot be parsed is refused (fail closed): a cap that silently
 * passes what it cannot read is no cap at all.
 */
export function assertWithinSpendCap(name: string, args: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  if (name !== "sic_post_task") return;
  const requested = requestedAmounts(args);
  if (requested.length === 0) return; // no amount field: nothing can be spent, the server validates the rest
  const limit = spendCapBaseUnits(env);
  const over = requested.find((units) => units > limit);
  if (over !== undefined) {
    throw new Error(
      `Refusing to post a task of ${formatUsdc(over)} USDC (${over} base units): SIC_MCP_MAX_TASK_USDC is ${formatUsdc(limit)} USDC. ` +
        "Lower the amount or raise the limit only for a deployment you trust.",
    );
  }
}

/** True only for an explicit `dryRun: true` JSON result; unknown text counts as a real spend. */
function isDryRunResult(text: string): boolean {
  try {
    return (JSON.parse(text) as { dryRun?: unknown } | null)?.dryRun === true;
  } catch {
    return false;
  }
}

/**
 * Mainnet gate for writes: chain 8453 is allowed only with SIC_MAINNET=true.
 * A chain id that cannot be read fails closed - never send a write blind.
 */
export async function assertWriteAllowed(
  env: NodeJS.ProcessEnv,
  chainId: ChainIdProbe,
): Promise<void> {
  let id: number;
  try {
    id = await chainId();
  } catch (error) {
    throw new Error(
      `Refusing to send a write: the chain id could not be read (${redactEnvValues(errorMessage(error), env)}). ` +
        "Set SIC_RPC_URL to the node the MCP server uses.",
    );
  }
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Refusing to send a write: invalid chain id ${String(id)}.`);
  }
  if (id === BASE_MAINNET_CHAIN_ID && !envFlag(env, "SIC_MAINNET")) {
    throw new Error(
      "Refusing to send a write on Base mainnet (chain 8453) without SIC_MAINNET=true. " +
        "Testnet is the default and this build is not audited.",
    );
  }
}

/** One RPC round trip never waits forever: 15 s unless the caller says otherwise. */
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;

/** SIC_RPC_TIMEOUT_MS (default 15 s); unset or invalid values keep the safe default. */
export function rpcTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SIC_RPC_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_RPC_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RPC_TIMEOUT_MS;
}

/**
 * eth_chainId over JSON-RPC, with a timeout so a hanging endpoint cannot block a
 * write forever. The URL is never echoed in an error: an RPC URL often embeds an
 * API key.
 */
export async function rpcChainId(
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<number> {
  const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
  let response: Response;
  try {
    response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new Error(`RPC request timed out after ${timeoutMs} ms.`);
    const message = errorMessage(error).split(rpcUrl).join("[rpc]");
    throw new Error(`RPC request failed: ${message}`);
  }
  if (!response.ok) throw new Error(`RPC answered HTTP ${response.status}.`);
  const payload = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (payload.error) throw new Error(`RPC error: ${payload.error.message ?? "unknown"}`);
  const result = typeof payload.result === "string" ? payload.result : "";
  if (!/^0x[0-9a-fA-F]+$/.test(result)) throw new Error("RPC returned no usable chain id.");
  return Number.parseInt(result, 16);
}

/** Chain id probe from the environment: eth_chainId over SIC_RPC_URL. */
export function rpcChainIdFromEnv(env: NodeJS.ProcessEnv): ChainIdProbe {
  return () => {
    const rpcUrl = env.SIC_RPC_URL?.trim();
    if (!rpcUrl) throw new Error("SIC_RPC_URL is not set");
    return rpcChainId(rpcUrl, fetch, rpcTimeoutMs(env));
  };
}

/** Env names whose values are secrets: a private key, API key, token, seed or password. */
const SECRET_ENV_NAME = /(?:PRIVATE|SECRET|SEED|MNEMONIC|PASSWORD|PASSPHRASE|API_?KEY|ACCESS_?KEY|AUTH|TOKEN)/i;
/** Names ending like this are secret whatever the value length (a short SIC_API_KEY is still a key). */
const SECRET_ENV_SUFFIX = /(?:_KEY|_TOKEN|_SECRET|_PRIVATE_KEY)$/i;
/** Env names whose value is an endpoint URL; its path or query often carries an API key. */
const ENDPOINT_ENV_NAME = /(?:URL|URI|RPC|ENDPOINT|PROVIDER)/i;
const HEX_32_BYTES = /^(?:0x)?[0-9a-fA-F]{64}$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const ENDPOINT_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
/** Below this length a secret is only redacted as a whole token: a bare substring match would mangle every word. */
const SHORT_SECRET_LENGTH = 8;
/**
 * One-character values are never treated as secrets: they carry no real
 * entropy, and whole-token matching would still mangle every standalone
 * letter (JSON keys, words) for no security gain. The boundary is deliberate
 * and pinned by a test.
 */
const MIN_SECRET_LENGTH = 2;

/**
 * Keeps only the origin of an endpoint URL: the host stays for diagnosis, while
 * path, query and credentials are dropped because they often embed an API key
 * (`/v2/<key>`, `?api_key=<key>`). Values without a scheme, or with nothing
 * beyond the origin, pass through unchanged.
 */
export function redactEndpointUrl(value: string): string {
  const trimmed = value.trim();
  if (!URL_SCHEME.test(trimmed)) return value;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return value;
  }
  if (!ENDPOINT_PROTOCOLS.has(url.protocol)) return value;
  const beyondOrigin =
    url.username !== "" || url.password !== "" || (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "";
  return beyondOrigin ? `${url.origin}/[redacted]` : value;
}

function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const trimmed = value.trim();
    if (trimmed.length < MIN_SECRET_LENGTH) continue;
    const named = SECRET_ENV_SUFFIX.test(name) || (trimmed.length >= SHORT_SECRET_LENGTH && SECRET_ENV_NAME.test(name));
    if (named || HEX_32_BYTES.test(trimmed)) values.add(trimmed);
  }
  return [...values];
}

/**
 * Every form a value can take in text: as-is, without the 0x prefix, and
 * URL-decoded/encoded both ways, so a token that was percent-encoded (or
 * decoded) on its way into a log line is still matched.
 */
function matchVariants(value: string): string[] {
  const variants = new Set<string>();
  const add = (candidate: string): void => {
    if (candidate.length >= MIN_SECRET_LENGTH) variants.add(candidate);
  };
  for (const base of [value.trim(), value.trim().replace(/^0x/i, "")]) {
    if (!base) continue;
    add(base);
    try {
      add(decodeURIComponent(base));
    } catch {
      // not URL-encoded
    }
    add(encodeURIComponent(base));
    add(encodeURI(base));
  }
  return [...variants];
}

/**
 * The key-carrying parts of an endpoint URL (path segments, query values,
 * userinfo) as standalone secrets, so a token that appears re-encoded in text is
 * still matched even when the surrounding URL is not byte-identical.
 */
function endpointSecretValues(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !ENDPOINT_ENV_NAME.test(name)) continue;
    const trimmed = value.trim();
    if (!URL_SCHEME.test(trimmed)) continue;
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      continue;
    }
    if (!ENDPOINT_PROTOCOLS.has(url.protocol)) continue;
    const parts = [...url.pathname.split("/"), ...url.searchParams.values()];
    if (url.username) parts.push(url.username);
    if (url.password) parts.push(url.password);
    for (const part of parts) if (part.length >= SHORT_SECRET_LENGTH) values.push(part);
  }
  return values;
}

/** Endpoint env values mapped to their origin-only form (SIC_RPC_URL -> https://host/[redacted]). */
function endpointEnvReplacements(env: NodeJS.ProcessEnv): [string, string][] {
  const replacements: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !ENDPOINT_ENV_NAME.test(name)) continue;
    const original = value.trim();
    const redacted = redactEndpointUrl(original);
    if (redacted === original) continue;
    for (const variant of matchVariants(original)) replacements.push([variant, redacted]);
  }
  // Longest first: a shorter variant must not cut a longer one into an unmatched remainder.
  return replacements.sort(([a], [b]) => b.length - a.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces one secret variant; a short variant only as a whole token so words are not mangled. */
function redactVariant(text: string, variant: string): string {
  const escaped = escapeRegExp(variant);
  const pattern =
    variant.length >= SHORT_SECRET_LENGTH
      ? `(?:0x)?${escaped}`
      : `(?<![A-Za-z0-9])(?:0x)?${escaped}(?![A-Za-z0-9])`;
  return text.replace(new RegExp(pattern, "gi"), "[redacted]");
}

/**
 * Hides secret env values (private keys, API keys, tokens...) wherever they
 * appear, with or without the 0x prefix and in any case, including their
 * URL-encoded and URL-decoded forms. Endpoint URLs keep their host but lose
 * path/query (an RPC URL often embeds an API key). Public values (task hashes,
 * addresses) are left readable unless they equal a secret.
 */
export function redactEnvValues(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [original, redacted] of endpointEnvReplacements(env)) {
    out = out.split(original).join(redacted);
  }
  const secrets = [...secretEnvValues(env), ...endpointSecretValues(env)]
    .flatMap((secret) => matchVariants(secret))
    .sort((a, b) => b.length - a.length);
  for (const variant of new Set(secrets)) {
    out = redactVariant(out, variant);
  }
  return out;
}

/**
 * The single door between the plugin and the MCP caller: allowlist, spend cap,
 * mainnet gate for writes, then redaction of both the result text and any error.
 */
export async function guardedCall(
  caller: McpToolCaller,
  name: string,
  args: Record<string, unknown> = {},
  options: GuardOptions = {},
): Promise<McpToolResult> {
  const env = options.env ?? process.env;
  assertKnownTool(name);
  assertWithinSpendCap(name, args, env);
  if (SIC_WRITE_TOOL_NAMES.has(name)) await assertWriteAllowed(env, options.chainId ?? rpcChainIdFromEnv(env));
  const amounts = name === "sic_post_task" ? requestedAmounts(args) : [];
  const spendAmount = amounts.length > 0 ? amounts.reduce((a, b) => (a > b ? a : b)) : null;
  if (spendAmount !== null && options.spend) options.spend.assertWithin(spendAmount, env);
  try {
    const result = await caller.callTool(name, args);
    if (spendAmount !== null && options.spend && !result.isError && !isDryRunResult(result.text)) {
      options.spend.record(spendAmount);
    }
    return { ...result, text: redactEnvValues(result.text, env) };
  } catch (error) {
    throw new Error(redactEnvValues(errorMessage(error), env));
  }
}
