// Invariants I18-I19 for the two guard guarantees that had no probe: the Base
// mainnet gate for write tools and the 64-hex redaction boundary. The real
// guardedCall and the real redaction run here; only the MCP caller is a mock.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { guardedCall, redactEnvValues } from "../../src/guards.js";
import { mockCaller } from "../mock.js";
import { LOCAL_CHAIN, REAL } from "./helpers.js";

const MAINNET = async () => 8453;
const KEY = `0x${"ab".repeat(32)}`; // 32 bytes of hex: the shape of a private key
const BARE_KEY = KEY.slice(2);
const SECRET_ENV = { SIC_PRIVATE_KEY: KEY };

describe("I18-I19: mainnet gate and redaction", { concurrency: false }, () => {
  test("I18: a write on Base mainnet is refused without SIC_MAINNET=true", async () => {
    const caller = mockCaller(REAL);
    await assert.rejects(
      () => guardedCall(caller, "sic_post_task", { amountUsdc: "1" }, { env: {}, chainId: MAINNET }),
      /Base mainnet \(chain 8453\) without SIC_MAINNET=true/,
    );
    assert.equal(caller.calls.length, 0, "the write never reaches the caller");
  });

  test("I18b: SIC_MAINNET=true unblocks the write; a read-only tool is not gated", async () => {
    const caller = mockCaller(REAL);
    await guardedCall(caller, "sic_post_task", { amountUsdc: "1" }, { env: { SIC_MAINNET: "true" }, chainId: MAINNET });
    assert.equal(caller.calls.length, 1, "an explicit opt-in lets the write through");
    const read = mockCaller({ text: "config ok", isError: false });
    await guardedCall(read, "sic_config", {}, { env: {}, chainId: MAINNET });
    assert.equal(read.calls.length, 1, "a read-only tool is not behind the mainnet gate");
  });

  test("I18c: an unreadable or invalid chain id refuses the write (fail closed)", async () => {
    const caller = mockCaller(REAL);
    await assert.rejects(
      () =>
        guardedCall(caller, "sic_post_task", { amountUsdc: "1" }, {
          env: {},
          chainId: async () => {
            throw new Error("rpc down");
          },
        }),
      /chain id could not be read \(rpc down\)/,
    );
    await assert.rejects(
      () => guardedCall(caller, "sic_post_task", { amountUsdc: "1" }, { env: {}, chainId: async () => 0 }),
      /invalid chain id/,
    );
    assert.equal(caller.calls.length, 0, "a write is never sent blind");
  });

  test("N12 (negative control, fake): a gate-less path sends the write on mainnet", async () => {
    const caller = mockCaller(REAL);
    await caller.callTool("sic_post_task", { amountUsdc: "1" }); // the gate is not applied
    assert.equal(caller.calls.length, 1, "without the gate the mainnet write reaches the caller, so I18 would fail");
  });

  test("I19: a 64-hex secret env value is redacted from the result text in every form", async () => {
    const echoed = `key=${KEY} bare=${BARE_KEY} upper=${KEY.toUpperCase()}`;
    const caller = mockCaller({ text: echoed, isError: false });
    const result = await guardedCall(caller, "sic_config", {}, { env: SECRET_ENV, chainId: LOCAL_CHAIN });
    assert.doesNotMatch(result.text.toLowerCase(), new RegExp(BARE_KEY), "no form of the key survives");
    assert.match(result.text, /\[redacted\]/, "the secret position is marked as redacted");
  });

  test("I19b: the secret is redacted from a thrown error too", async () => {
    const caller = mockCaller(() => {
      throw new Error(`the node rejected key ${KEY}`);
    });
    await assert.rejects(
      () => guardedCall(caller, "sic_config", {}, { env: SECRET_ENV, chainId: LOCAL_CHAIN }),
      (error: Error) => !error.message.toLowerCase().includes(BARE_KEY) && /\[redacted\]/.test(error.message),
    );
  });

  test("I19c: any 64-hex env value is redacted, even under a non-secret name", async () => {
    const hash = "cd".repeat(32);
    const caller = mockCaller({ text: `task hash ${hash}`, isError: false });
    const result = await guardedCall(caller, "sic_config", {}, { env: { SIC_TASK_HASH: hash }, chainId: LOCAL_CHAIN });
    assert.doesNotMatch(result.text, new RegExp(hash), "a 64-hex env value is a secret whatever its name");
  });

  test("I19d: a 64-hex string that is not an env value stays readable (boundary)", async () => {
    const txHash = "ef".repeat(32);
    const caller = mockCaller({ text: `tx ${txHash}`, isError: false });
    const result = await guardedCall(caller, "sic_config", {}, { env: {}, chainId: LOCAL_CHAIN });
    assert.match(result.text, new RegExp(txHash), "redaction hides env values, not every 64-hex string");
  });

  test("N13 (negative control, real code, mutated input): an env without the secret leaks it", async () => {
    const leaked = redactEnvValues(`key ${KEY}`, {}); // the guard sees an env without the secret
    assert.match(leaked, new RegExp(BARE_KEY), "without the secret in the env the key is visible, so I19 would fail");
  });
});
