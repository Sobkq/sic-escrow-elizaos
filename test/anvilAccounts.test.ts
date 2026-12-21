// Unit tests for the Anvil account parser used by the demo: format-tolerant,
// order-independent, and loud when a key has no address (review 0003 note 5).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseAnvilAccounts } from "../scripts/anvil-accounts.js";

const ADDRESS = (index: number) => `0x${index.toString(16).padStart(2, "0")}${"11".repeat(19)}`;
const KEY = (index: number) => `0x${index.toString(16).padStart(2, "0")}${"ab".repeat(31)}`;

describe("parseAnvilAccounts", { concurrency: false }, () => {
  test("parses the standard anvil layout", () => {
    const output = [
      "Available Accounts",
      "==================",
      `(0) ${ADDRESS(0)} (10000.000000000000000000 ETH)`,
      `(1) ${ADDRESS(1)} (10000.000000000000000000 ETH)`,
      "",
      "Private Keys",
      "==================",
      `(0) ${KEY(0)}`,
      `(1) ${KEY(1)}`,
      "",
    ].join("\n");
    assert.deepEqual(parseAnvilAccounts(output), [
      { address: ADDRESS(0), privateKey: KEY(0) },
      { address: ADDRESS(1), privateKey: KEY(1) },
    ]);
  });

  test("joins by index regardless of section order, indentation or extra text", () => {
    const output = [
      "  Private Keys",
      `    (3) ${KEY(3)}`,
      "  Available Accounts",
      `    (3) ${ADDRESS(3)} (10000 ETH) extra words`,
    ].join("\n");
    assert.deepEqual(parseAnvilAccounts(output), [{ address: ADDRESS(3), privateKey: KEY(3) }]);
  });

  test("throws when a private key has no matching address line", () => {
    assert.throws(() => parseAnvilAccounts(`(2) ${KEY(2)}`), /without a matching address/);
  });

  test("returns no accounts for empty output", () => {
    assert.deepEqual(parseAnvilAccounts(""), []);
  });
});
