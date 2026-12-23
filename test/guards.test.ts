// Guard tests: the plugin's own client-side defense in depth. The MCP server
// enforces the same rules again, but a misconfigured or compromised server must
// not be able to make the plugin overspend, write to mainnet unopted, call an
// unknown tool or echo a secret. Mock caller and fake fetch only: no server,
// no chain, no keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { IAgentRuntime } from "@elizaos/core";
import { getCaller } from "../src/actions/common.js";
import {
  assertKnownTool,
  assertWithinSpendCap,
  assertWriteAllowed,
  envFlag,
  formatUsdc,
  guardedCall,
  parseUsdc,
  redactEnvValues,
  rpcChainId,
  SIC_TOOL_NAMES,
  SIC_WRITE_TOOL_NAMES,
  spendCapBaseUnits,
  SpendTracker,
} from "../src/guards.js";
import { createStdioMcpCaller, pluginVersion } from "../src/mcp.js";
import { SIC_MCP_SERVICE, SicMcpService } from "../src/service.js";
import { mockCaller, mockRuntime } from "./mock.js";

const KEY = `0x${"ab".repeat(32)}`;
const SECRET_ENV: NodeJS.ProcessEnv = { SIC_PRIVATE_KEY: KEY, SIC_RPC_URL: "https://rpc.example/v2/public" };
const LOCAL = async () => 31337;

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init)) as typeof fetch;
}

describe("tool allowlist", { concurrency: false }, () => {
  test("every tool the plugin knows passes through", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    for (const name of SIC_TOOL_NAMES) {
      await guardedCall(caller, name, {}, { env: {}, chainId: LOCAL });
    }
    assert.deepEqual(caller.calls.map((call) => call.name), [...SIC_TOOL_NAMES]);
  });

  test("an unknown tool is refused before the caller is touched", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await assert.rejects(() => guardedCall(caller, "sic_drain_wallet", {}, { env: {}, chainId: LOCAL }), /Unknown SIC tool/);
    assert.equal(caller.calls.length, 0);
  });

  test("the write set is exactly these ten names, and only they are mainnet-gated", async () => {
    // Exact names, not size or subset: swapping sic_resolve for
    // sic_preview_resolve (or any other rename) must turn this red.
    assert.deepEqual([...SIC_WRITE_TOOL_NAMES].sort(), [
      "sic_accept",
      "sic_assign_worker",
      "sic_cancel",
      "sic_claim",
      "sic_dispute",
      "sic_finalize",
      "sic_post_task",
      "sic_refund",
      "sic_resolve",
      "sic_submit",
    ]);
    for (const name of SIC_WRITE_TOOL_NAMES) assert.ok((SIC_TOOL_NAMES as readonly string[]).includes(name), name);

    // The set is not just a list: it is exactly what the mainnet gate covers.
    const MAINNET = async () => 8453;
    for (const name of SIC_TOOL_NAMES) {
      const caller = mockCaller({ text: "ok", isError: false });
      const call = guardedCall(caller, name, {}, { env: {}, chainId: MAINNET });
      if (SIC_WRITE_TOOL_NAMES.has(name)) {
        await assert.rejects(() => call, /SIC_MAINNET=true/, name);
        assert.equal(caller.calls.length, 0, name);
      } else {
        await call;
        assert.equal(caller.calls.length, 1, name);
      }
    }
  });
});

describe("spend cap (SIC_MCP_MAX_TASK_USDC, default 5)", { concurrency: false }, () => {
  const post = (args: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
    guardedCall(mockCaller({ text: "ok", isError: false }), "sic_post_task", args, { env, chainId: LOCAL });

  test("default: 6 USDC via amountUsdc is refused", async () => {
    await assert.rejects(() => post({ amountUsdc: "6" }), /SIC_MCP_MAX_TASK_USDC is 5\.000000 USDC/);
  });

  test("default: 6 USDC via amount (base units) is refused", async () => {
    await assert.rejects(() => post({ amount: "6000000" }), /6\.000000 USDC/);
  });

  test("default: exactly 5 USDC passes (both forms)", async () => {
    await post({ amountUsdc: "5" });
    await post({ amount: "5000000" });
  });

  test("default: 1 USDC passes", async () => {
    await post({ amountUsdc: "1" });
  });

  test("when both forms are passed, the call is refused before anything is reserved", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const spend = new SpendTracker({});
    await assert.rejects(
      () => guardedCall(caller, "sic_post_task", { amount: "1000000", amountUsdc: "6" }, { env: {}, chainId: LOCAL, spend }),
      /pass only one of amount .* or amountUsdc/,
    );
    assert.equal(caller.calls.length, 0, "the pair never reaches the server");
    assert.equal(spend.total, 0n, "nothing was reserved for a call the server would reject");
  });

  test("env override: SIC_MCP_MAX_TASK_USDC=2 refuses 2.5 and accepts 2", async () => {
    const env = { SIC_MCP_MAX_TASK_USDC: "2" };
    await assert.rejects(() => post({ amountUsdc: "2.5" }, env), /SIC_MCP_MAX_TASK_USDC is 2\.000000 USDC/);
    await post({ amountUsdc: "2" }, env);
  });

  test("a malformed limit fails closed instead of silently defaulting", async () => {
    await assert.rejects(() => post({ amountUsdc: "1" }, { SIC_MCP_MAX_TASK_USDC: "abc" }), /must be a decimal USDC amount/);
    assert.throws(() => spendCapBaseUnits({ SIC_MCP_MAX_TASK_USDC: "-5" }));
  });

  test("read-only tools are not capped: a 6 USDC quote still passes", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await guardedCall(caller, "sic_quote", { amountUsdc: "6" }, { env: {}, chainId: LOCAL });
    assert.equal(caller.calls.length, 1);
  });

  test("a malformed amount fails closed: unparsable amountUsdc and amount are refused", async () => {
    await assert.rejects(() => post({ amountUsdc: "six" }), /amountUsdc is not a valid USDC amount/);
    await assert.rejects(() => post({ amount: "1.5" }), /amount is not a valid USDC amount/);
    await assert.rejects(() => post({ amountUsdc: "6e6" }), /amountUsdc is not a valid USDC amount/);
  });

  test("a non-string amount fails closed instead of being skipped", async () => {
    await assert.rejects(() => post({ amountUsdc: 6 }), /amountUsdc is not a valid USDC amount/);
    await assert.rejects(() => post({ amount: null }), /amount is not a valid USDC amount/);
  });

  test("an unparsable amount never reaches the caller", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await assert.rejects(() => guardedCall(caller, "sic_post_task", { amountUsdc: "six" }, { env: {}, chainId: LOCAL }));
    assert.equal(caller.calls.length, 0);
  });

  test("a zero amount is refused by the reservation (production path always has a spend tracker)", async () => {
    // The cap check alone would let zero through, but the reservation refuses a
    // non-positive spend - and SicMcpService always reserves through one.
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(null), caller, { env: {}, chainId: LOCAL });
    await assert.rejects(() => service.callTool("sic_post_task", { amount: "0" }), /non-positive spend/);
    await assert.rejects(() => service.callTool("sic_post_task", { amountUsdc: "0" }), /non-positive spend/);
    assert.equal(caller.calls.length, 0);
  });

  test("parseUsdc handles whole, fractional and malformed values", () => {
    assert.equal(parseUsdc("1"), 1_000_000n);
    assert.equal(parseUsdc("0.5"), 500_000n);
    assert.equal(parseUsdc("5.000001"), 5_000_001n);
    assert.equal(parseUsdc("1.0000001"), null);
    assert.equal(parseUsdc("six"), null);
    assert.equal(parseUsdc("-1"), null);
    // The edges the server also accepts (or rejects): pinned one by one.
    assert.equal(parseUsdc("0"), 0n);
    assert.equal(parseUsdc("0.000001"), 1n, "one base unit is the smallest amount");
    assert.equal(parseUsdc("0.0000001"), null, "a seventh decimal is refused");
    assert.equal(parseUsdc("1e6"), null, "exponent notation is not USDC");
    assert.equal(parseUsdc("1,5"), null, "a comma is not a decimal point");
    assert.equal(parseUsdc("007"), 7_000_000n, "leading zeros are tolerated by the server's parser too");
    assert.equal(parseUsdc(" 1 "), 1_000_000n, "surrounding whitespace is trimmed");
    const huge = "123456789012345678901234567890";
    assert.equal(parseUsdc(huge), BigInt(huge) * 1_000_000n, "no Number precision loss for huge caps");
  });

  test("formatUsdc keeps the sign and pads both sides", () => {
    assert.equal(formatUsdc(0n), "0.000000");
    assert.equal(formatUsdc(1n), "0.000001");
    assert.equal(formatUsdc(10_000_000n), "10.000000");
    assert.equal(formatUsdc(-1n), "-0.000001", "a negative value never renders as 0.0000-1");
    assert.equal(formatUsdc(-1_500_000n), "-1.500000");
  });

  test("cap boundary: exactly the per-task cap passes, one base unit over is refused", async () => {
    await post({ amount: "5000000" });
    await assert.rejects(() => post({ amount: "5000001" }), /5\.000001 USDC/);
  });

  test("direct assertWithinSpendCap: 6 USDC over the default is rejected", () => {
    assert.throws(() => assertWithinSpendCap("sic_post_task", { amountUsdc: "6" }, {}));
    assert.doesNotThrow(() => assertWithinSpendCap("sic_post_task", { amountUsdc: "5" }, {}));
  });
});

describe("reservation outcome (isError vs dryRun)", { concurrency: false }, () => {
  const postWith = (result: { text: string; isError: boolean }, spend: SpendTracker) =>
    guardedCall(mockCaller(result), "sic_post_task", { amountUsdc: "1" }, { env: {}, chainId: LOCAL, spend });

  test("a clean dry run releases the reservation", async () => {
    const spend = new SpendTracker({});
    await postWith({ text: JSON.stringify({ dryRun: true }), isError: false }, spend);
    assert.equal(spend.total, 0n);
  });

  test("an isError keeps the reservation even when the body claims dryRun:true", async () => {
    const spend = new SpendTracker({});
    const result = await postWith({ text: JSON.stringify({ dryRun: true }), isError: true }, spend);
    assert.equal(spend.total, 1_000_000n, "isError wins over dryRun: the amount stays counted");
    assert.match(result.text, /unknown/);
  });

  test("a plain success settles the reservation", async () => {
    const spend = new SpendTracker({});
    await postWith({ text: '{"taskId":"7"}', isError: false }, spend);
    assert.equal(spend.total, 1_000_000n);
  });
});

describe("Base mainnet gate", { concurrency: false }, () => {
  const MAINNET = async () => 8453;

  test("a write on chain 8453 without SIC_MAINNET is refused before the caller", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await assert.rejects(() => guardedCall(caller, "sic_accept", { taskId: "1" }, { env: {}, chainId: MAINNET }), /SIC_MAINNET=true/);
    assert.equal(caller.calls.length, 0);
  });

  test("with SIC_MAINNET=true the same write reaches the caller", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await guardedCall(caller, "sic_accept", { taskId: "1" }, { env: { SIC_MAINNET: "true" }, chainId: MAINNET });
    assert.equal(caller.calls.length, 1);
  });

  test("a local/testnet write needs no flag", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await guardedCall(caller, "sic_claim", { taskId: "1" }, { env: {}, chainId: LOCAL });
    assert.equal(caller.calls.length, 1);
  });

  test("read-only tools are allowed on mainnet without the flag", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await guardedCall(caller, "sic_config", {}, { env: {}, chainId: MAINNET });
    assert.equal(caller.calls.length, 1);
  });

  test("an unreadable chain id fails closed and the message is redacted", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const chainId = async (): Promise<number> => {
      throw new Error(`connect failed for ${KEY}`);
    };
    await assert.rejects(
      () => guardedCall(caller, "sic_accept", { taskId: "1" }, { env: SECRET_ENV, chainId }),
      (error: Error) => error.message.includes("chain id could not be read") && !error.message.includes(KEY) && error.message.includes("[redacted]"),
    );
    assert.equal(caller.calls.length, 0);
  });

  test("direct assertWriteAllowed: invalid chain id values are refused", async () => {
    await assert.rejects(() => assertWriteAllowed({}, async () => Number.NaN), /invalid chain id/);
    await assert.doesNotReject(() => assertWriteAllowed({ SIC_MAINNET: "true" }, MAINNET));
    await assert.doesNotReject(() => assertWriteAllowed({}, LOCAL));
  });
});

describe("rpcChainId (eth_chainId over JSON-RPC)", { concurrency: false }, () => {
  test("parses the hex chain id and sends eth_chainId", async () => {
    let seen: { url: string; body?: string } = { url: "" };
    const fetchImpl = fakeFetch((url, init) => {
      seen = { url, body: String(init?.body) };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2105" }), { status: 200 });
    });
    assert.equal(await rpcChainId("https://rpc.example", fetchImpl), 8453);
    assert.equal(seen.url, "https://rpc.example");
    assert.equal(JSON.parse(seen.body ?? "{}").method, "eth_chainId");
  });

  test("HTTP failures never echo the RPC URL (it may embed a key)", async () => {
    const fetchImpl = fakeFetch(() => new Response("bad gateway", { status: 502 }));
    await assert.rejects(() => rpcChainId("https://rpc.example/v2/secret-key", fetchImpl), (error: Error) => {
      return error.message.includes("502") && !error.message.includes("secret-key");
    });
  });

  test("transport errors drop the URL too", async () => {
    const fetchImpl = fakeFetch(() => {
      throw new Error("getaddrinfo ENOTFOUND https://rpc.example/v2/secret-key");
    });
    await assert.rejects(() => rpcChainId("https://rpc.example/v2/secret-key", fetchImpl), (error: Error) => {
      return !error.message.includes("secret-key") && error.message.includes("[rpc]");
    });
  });

  test("JSON-RPC error payloads surface as RPC error", async () => {
    const fetchImpl = fakeFetch(() => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 200 }));
    await assert.rejects(() => rpcChainId("https://rpc.example", fetchImpl), /RPC error: rate limited/);
  });

  test("RPC request timed out: a fetch that never answers is aborted", async () => {
    const fetchImpl = fakeFetch((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    await assert.rejects(() => rpcChainId("https://rpc.example", fetchImpl, 25), /RPC request timed out after 25 ms/);
  });

  test("RPC request timed out: a body that hangs after the headers is aborted too", async () => {
    const fetchImpl = fakeFetch((_url, init) => {
      const response = {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
          }),
      };
      return response as Response;
    });
    await assert.rejects(() => rpcChainId("https://rpc.example", fetchImpl, 25), /RPC request timed out after 25 ms/);
  });

  test("a body read error is reported without the RPC URL", async () => {
    const fetchImpl = fakeFetch(
      () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error("terminated https://rpc.example/v2/secret-key");
          },
        }) as unknown as Response,
    );
    await assert.rejects(() => rpcChainId("https://rpc.example/v2/secret-key", fetchImpl), (error: Error) => {
      return /could not be read/.test(error.message) && !error.message.includes("secret-key");
    });
  });

  test("a malformed result is refused", async () => {
    const fetchImpl = fakeFetch(() => new Response(JSON.stringify({ result: "mainnet" }), { status: 200 }));
    await assert.rejects(() => rpcChainId("https://rpc.example", fetchImpl), /no usable chain id/);
  });
});

describe("env value redaction", { concurrency: false }, () => {
  test("the private key is hidden with and without 0x, in any case", () => {
    const bare = "ab".repeat(32);
    for (const text of [`key ${KEY}`, `key ${bare}`, `key 0x${bare.toUpperCase()}`]) {
      const out = redactEnvValues(text, SECRET_ENV);
      assert.ok(out.includes("[redacted]"), text);
      assert.ok(!out.toLowerCase().includes(bare), text);
    }
  });

  test("non-secret env values stay readable", () => {
    assert.equal(redactEnvValues("task 7 open", { SIC_ESCROW_ADDRESS: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512" }), "task 7 open");
  });

  test("a 64-hex value is hidden even under a non-secret name", () => {
    const out = redactEnvValues(`payload ${KEY}`, { SOME_VALUE: KEY });
    assert.equal(out, "payload [redacted]");
  });

  test("short values are not treated as secrets (no accidental over-redaction)", () => {
    assert.equal(redactEnvValues("mode true", { SIC_MAINNET: "true" }), "mode true");
  });

  test("a short value under a secret name is still a secret (SIC_API_KEY)", () => {
    const out = redactEnvValues("invalid api key abc123", { SIC_API_KEY: "abc123" });
    assert.equal(out, "invalid api key [redacted]");
  });

  test("a short secret is only redacted as a whole token, so words are not mangled", () => {
    const out = redactEnvValues("key abc but abcdef stays", { GITHUB_TOKEN: "abc" });
    assert.equal(out, "key [redacted] but abcdef stays");
  });

  test("two characters are the boundary: still whole-token only", () => {
    assert.equal(redactEnvValues("ab = 1 but abc stays", { GITHUB_TOKEN: "ab" }), "[redacted] = 1 but abc stays");
  });

  test("a one-character value is never a secret: it would mangle JSON keys and words", () => {
    const text = '{"a": 1, "x": "mode x"}';
    assert.equal(redactEnvValues(text, { SIC_API_KEY: "x", GITHUB_TOKEN: "a" }), text);
  });
});

describe("endpoint URL redaction (SIC_RPC_URL)", { concurrency: false }, () => {
  const RPC_KEY = "AbCdEf0123456789";
  const RPC = `https://base-mainnet.g.alchemy.com/v2/${RPC_KEY}`;
  const ENV: NodeJS.ProcessEnv = { SIC_RPC_URL: RPC };

  test("the host stays for diagnosis, the RPC_KEY in the path is removed", () => {
    const out = redactEnvValues(`connect failed: ${RPC}`, ENV);
    assert.ok(out.includes("base-mainnet.g.alchemy.com"), out);
    assert.ok(!out.includes(RPC_KEY), out);
    assert.ok(out.includes("[redacted]"), out);
  });

  test("a query-string key is removed too", () => {
    const url = `https://rpc.example/?api_key=${RPC_KEY}`;
    const out = redactEnvValues(`fetch ${url} failed`, { SIC_RPC_URL: url });
    assert.ok(!out.includes(RPC_KEY), out);
    assert.ok(out.includes("rpc.example"), out);
  });

  test("a URL with no path or query stays readable (local Anvil)", () => {
    const url = "http://127.0.0.1:18545";
    assert.equal(redactEnvValues(`anvil at ${url}`, { SIC_RPC_URL: url }), `anvil at ${url}`);
  });

  test("guardedCall redacts SIC_RPC_URL from an error message", async () => {
    const caller = mockCaller(() => {
      throw new Error(`transport failed for ${RPC}`);
    });
    await assert.rejects(
      () => guardedCall(caller, "sic_read_task", { taskId: "1" }, { env: ENV, chainId: LOCAL }),
      (error: Error) => !error.message.includes(RPC_KEY) && error.message.includes("base-mainnet.g.alchemy.com"),
    );
  });

  test("guardedCall redacts SIC_RPC_URL from result text", async () => {
    const caller = mockCaller({ text: `config rpcUrl=${RPC}`, isError: false });
    const result = await guardedCall(caller, "sic_config", {}, { env: ENV, chainId: LOCAL });
    assert.ok(!result.text.includes(RPC_KEY), result.text);
    assert.ok(result.text.includes("base-mainnet.g.alchemy.com"), result.text);
  });

  test("a URL-encoded token in SIC_RPC_URL is redacted in both encoded and decoded form", () => {
    const embedded = "AbCd+Ef0123456789";
    const encoded = `https://rpc.example/v2/${encodeURIComponent(embedded)}`; // AbCd%2BEf0123456789
    const env: NodeJS.ProcessEnv = { SIC_RPC_URL: encoded };
    for (const text of [`raw ${encoded}`, `decoded https://rpc.example/v2/${embedded}`]) {
      const out = redactEnvValues(text, env);
      assert.ok(!out.includes("AbCd"), out);
      assert.ok(!out.includes("Ef0123456789"), out);
      assert.ok(out.includes("rpc.example"), out);
    }
  });

  test("the encoded token is redacted when the env URL itself is not encoded", () => {
    const embedded = "AbCd+Ef0123456789";
    const env: NodeJS.ProcessEnv = { SIC_RPC_URL: `https://rpc.example/v2/${embedded}` };
    const out = redactEnvValues(`failed https://rpc.example/v2/${encodeURIComponent(embedded)}`, env);
    assert.ok(!out.includes("AbCd"), out);
    assert.ok(!out.includes("Ef0123456789"), out);
    assert.ok(out.includes("rpc.example"), out);
  });
});

describe("envFlag", { concurrency: false }, () => {
  test("accepts 1, true and yes in any case, rejects everything else", () => {
    for (const raw of ["1", "true", "TRUE", "yes", " Yes "]) assert.equal(envFlag({ SIC_MAINNET: raw }, "SIC_MAINNET"), true, raw);
    for (const raw of ["0", "false", "no", "", "on"]) assert.equal(envFlag({ SIC_MAINNET: raw }, "SIC_MAINNET"), false, raw);
    assert.equal(envFlag({}, "SIC_MAINNET"), false);
  });
});

describe("SicMcpService applies the guards", { concurrency: false }, () => {
  test("an unknown tool is refused through the service", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: {}, chainId: LOCAL });
    await assert.rejects(() => service.callTool("sic_drain_wallet", {}), /Unknown SIC tool/);
    assert.equal(caller.calls.length, 0);
  });

  test("a post above the cap is refused through the service", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: {}, chainId: LOCAL });
    await assert.rejects(() => service.callTool("sic_post_task", { amountUsdc: "6" }), /Refusing to post/);
    assert.equal(caller.calls.length, 0);
  });

  test("a mainnet write without the flag is refused through the service", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: {}, chainId: async () => 8453 });
    await assert.rejects(() => service.callTool("sic_accept", { taskId: "1" }), /SIC_MAINNET=true/);
    assert.equal(caller.calls.length, 0);
  });

  test("caller errors are redacted before they reach the agent", async () => {
    const caller = mockCaller(() => {
      throw new Error(`transport exploded with ${KEY}`);
    });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: SECRET_ENV, chainId: LOCAL });
    await assert.rejects(() => service.callTool("sic_read_task", { taskId: "1" }), (error: Error) => {
      return error.message.includes("[redacted]") && !error.message.includes(KEY);
    });
  });

  test("tool result text is redacted as well", async () => {
    const caller = mockCaller({ text: `debug dump ${KEY}`, isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: SECRET_ENV, chainId: LOCAL });
    const result = await service.callTool("sic_config", {});
    assert.equal(result.text, "debug dump [redacted]");
  });

  test("a read on a local chain passes untouched", async () => {
    const caller = mockCaller({ text: "task 1: Open", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller, { env: {}, chainId: LOCAL });
    const result = await service.callTool("sic_read_task", { taskId: "1" });
    assert.deepEqual(result, { text: "task 1: Open", isError: false });
    assert.deepEqual(caller.calls, [{ name: "sic_read_task", args: { taskId: "1" } }]);
  });
});

describe("service type check (getCaller)", { concurrency: false }, () => {
  const runtimeOf = (service: unknown): IAgentRuntime =>
    ({ getService: (serviceType: string) => (serviceType === SIC_MCP_SERVICE ? service : null) }) as unknown as IAgentRuntime;

  test("a foreign object registered as sic_mcp is refused, never called", () => {
    // The service-name collision: something else answers to "sic_mcp".
    const fake = { callTool: async () => ({ text: "unguarded", isError: false }) };
    assert.throws(() => getCaller(runtimeOf(fake)), /not a SicMcpService/);
  });

  test("the real SicMcpService is accepted", () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(null), caller, { env: {}, chainId: LOCAL });
    assert.equal(getCaller(runtimeOf(service)), service);
  });

  test("a missing service still says it is not registered", () => {
    assert.throws(() => getCaller(runtimeOf(null)), /not registered/);
  });
});

describe("MCP startup errors are redacted", { concurrency: false }, () => {
  const KEY = `0x${"cd".repeat(32)}`;
  const failingConnect = {
    connect: async () => {
      throw new Error(`handshake failed for ${KEY}`);
    },
  };

  test("a connect failure does not echo an env secret", async () => {
    await assert.rejects(
      () => createStdioMcpCaller({ env: { SIC_PRIVATE_KEY: KEY } }, failingConnect),
      (error: Error) => error.message.includes("[redacted]") && !error.message.includes(KEY),
    );
  });

  test("SicMcpService.start redacts a connect failure too", async () => {
    await assert.rejects(
      () => SicMcpService.start(mockRuntime(null), { env: { SIC_PRIVATE_KEY: KEY } }, failingConnect),
      (error: Error) => error.message.includes("[redacted]") && !error.message.includes(KEY),
    );
  });
});

describe("MCP client identity", { concurrency: false }, () => {
  test("the client version comes from the package manifest, not a literal", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(pluginVersion(), manifest.version);
    assert.notEqual(pluginVersion(), "0.0.0", "the manifest was read, not the fallback");
  });
});
