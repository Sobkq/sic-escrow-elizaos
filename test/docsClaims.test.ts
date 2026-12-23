// docs-as-code: every checkable claim in README.md / docs/*.md carries a
// `<!-- claim: ID -->` marker and has a machine check here (a constant, a
// limit, a real guarded call - never a comparison against the doc text).
// A marker without a check fails; so does a check no marker references.
// Claims that cannot be verified offline are registered as accepted risks
// with a reason, never silently trusted.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { McpToolCaller, McpToolResult } from "../src/mcp.js";
import { DEFAULT_MCP_TIMEOUT_MS, mcpTimeoutMs } from "../src/mcp.js";
import {
  BASE_MAINNET_CHAIN_ID,
  DEFAULT_MAX_TASK_USDC,
  DEFAULT_MAX_TOTAL_USDC,
  DEFAULT_RPC_TIMEOUT_MS,
  SIC_TOOL_NAMES,
  SIC_WRITE_TOOL_NAMES,
  guardedCall,
  redactEnvValues,
  rpcTimeoutMs,
  spendCapBaseUnits,
  totalSpendCapBaseUnits,
  SpendTracker,
} from "../src/guards.js";
import { createSicPlugin, type SicPluginRole } from "../src/plugin.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC_FILES = [
  "README.md",
  ...readdirSync(path.join(ROOT, "docs"))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => `docs/${file}`),
];
const DOCS = new Map(DOC_FILES.map((file) => [file, readFileSync(path.join(ROOT, file), "utf8")]));
const CLAIM_MARKER = /<!--\s*claim:\s*([a-z0-9][a-z0-9-]*)\s*-->/g;

function markerIds(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [file, text] of DOCS) {
    for (const match of text.matchAll(CLAIM_MARKER)) {
      const id = match[1];
      const files = found.get(id) ?? [];
      if (!files.includes(file)) files.push(file);
      found.set(id, files);
    }
  }
  return found;
}

type Claim = { check: () => void | Promise<void> } | { acceptedRisk: string };

const check = (fn: () => void | Promise<void>): Claim => ({ check: fn });
const acceptedRisk = (reason: string): Claim => ({ acceptedRisk: reason });

const PACKAGE_JSON = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
  engines?: { node?: string };
  dependencies?: Record<string, string>;
};
const CI_WORKFLOW = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");

/** Addresses the docs are allowed to show; shape is checked, on-chain truth is an accepted risk. */
const KNOWN_ADDRESSES = new Set([
  "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512", // Anvil escrow (DeployLocal)
  "0x5FbDB2315678afecb367f032d93F642f64180aa3", // Anvil USDC (DeployLocal)
  "0x6a156bb17046cb941b79ac7691b242163f98a472", // Base mainnet escrow
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base mainnet USDC
]);

const ONE_USDC = { amount: "1000000" };
const GUARDED_ENV = { env: {}, chainId: async () => 31337 };

function callerOf(callTool: McpToolCaller["callTool"]): McpToolCaller {
  return { listTools: async () => [], close: async () => {}, callTool };
}

const HEX_64 = "ab".repeat(32);

const CLAIMS: Record<string, Claim> = {
  // limits and defaults
  "max-task-default-5": check(() => {
    assert.equal(DEFAULT_MAX_TASK_USDC, "5");
    assert.equal(spendCapBaseUnits({}), 5_000_000n);
  }),
  "max-total-default-10": check(() => {
    assert.equal(DEFAULT_MAX_TOTAL_USDC, "10");
    assert.equal(totalSpendCapBaseUnits({}), 10_000_000n);
  }),
  "mainnet-chain-id-8453": check(() => assert.equal(BASE_MAINNET_CHAIN_ID, 8453)),
  "mcp-timeout-60s": check(() => {
    assert.equal(DEFAULT_MCP_TIMEOUT_MS, 60_000);
    assert.equal(mcpTimeoutMs({}), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "not-a-number" }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "1500" }), 1500);
  }),
  "rpc-timeout-15s": check(() => {
    assert.equal(DEFAULT_RPC_TIMEOUT_MS, 15_000);
    assert.equal(rpcTimeoutMs({}), 15_000);
  }),
  "node-floor-24": check(() => assert.equal(PACKAGE_JSON.engines?.node, ">=24")),
  "mcp-pinned-010": check(() => assert.equal(PACKAGE_JSON.dependencies?.["sic-escrow-mcp"], "0.1.0")),
  "npx-sic-escrow-mcp": check(() => {
    // The bounty rules ask for the literal command, not just a link to the npm page.
    assert.ok(DOCS.get("README.md")?.includes("npx -y sic-escrow-mcp"), "README.md must show `npx -y sic-escrow-mcp`");
    assert.ok("sic-escrow-mcp" in (PACKAGE_JSON.dependencies ?? {}), "the npx package is the pinned dependency");
  }),

  // action counts
  "actions-15": check(() => {
    assert.equal(SIC_TOOL_NAMES.length, 15);
    assert.equal(createSicPlugin().actions?.length, 15);
  }),
  "read-actions-5": check(() => {
    assert.equal(SIC_TOOL_NAMES.length - SIC_WRITE_TOOL_NAMES.size, 5);
    assert.equal(createSicPlugin({ role: "read-only" }).actions?.length, 5);
  }),
  "write-actions-10": check(() => assert.equal(SIC_WRITE_TOOL_NAMES.size, 10)),
  "role-action-counts": check(() => {
    const expected: Record<SicPluginRole, number> = { "read-only": 5, worker: 8, poster: 12, arbiter: 6, all: 15 };
    for (const [role, count] of Object.entries(expected)) {
      assert.equal(createSicPlugin({ role: role as SicPluginRole }).actions?.length, count, role);
    }
    assert.throws(() => createSicPlugin({ role: "nope" as SicPluginRole }));
  }),

  // isError / spend semantics (after 0021: a failed call never releases a reservation)
  "success-settles-reservation": check(async () => {
    const spend = new SpendTracker({});
    await guardedCall(callerOf(async () => ({ text: JSON.stringify({ taskId: "7" }), isError: false })), "sic_post_task", ONE_USDC, { ...GUARDED_ENV, spend });
    assert.equal(spend.total, 1_000_000n);
  }),
  "dryrun-releases-reservation": check(async () => {
    const spend = new SpendTracker({});
    await guardedCall(callerOf(async () => ({ text: JSON.stringify({ dryRun: true }), isError: false })), "sic_post_task", ONE_USDC, { ...GUARDED_ENV, spend });
    assert.equal(spend.total, 0n);
  }),
  "iserror-keeps-reservation": check(async () => {
    const spend = new SpendTracker({});
    const result = await guardedCall(callerOf(async () => ({ text: "server error", isError: true })), "sic_post_task", ONE_USDC, { ...GUARDED_ENV, spend });
    assert.equal(spend.total, 1_000_000n);
    assert.match(result.text, /unknown/);
  }),
  "transport-error-keeps-reservation": check(async () => {
    const spend = new SpendTracker({});
    await assert.rejects(() =>
      guardedCall(callerOf(async () => { throw new Error("socket closed"); }), "sic_post_task", ONE_USDC, { ...GUARDED_ENV, spend }),
    );
    assert.equal(spend.total, 1_000_000n);
  }),

  // redaction boundary
  "redact-64hex-env-value": check(() => {
    const out = redactEnvValues(`value ${HEX_64}`, { SOME_VALUE: HEX_64 });
    assert.ok(!out.includes(HEX_64), out);
    assert.match(out, /\[redacted\]/);
  }),
  "redact-64hex-not-env": check(() => {
    assert.equal(redactEnvValues(`value ${HEX_64}`, {}), `value ${HEX_64}`);
  }),
  "redact-auth-not-author": check(() => {
    const env = { GIT_AUTHOR_NAME: "Jan Kowalski", GIT_AUTHOR_EMAIL: "jan@example.com" };
    const text = "author Jan Kowalski <jan@example.com>";
    assert.equal(redactEnvValues(text, env), text);
  }),
  "redact-auth-secret": check(() => {
    const env = { AUTH: "supersecretvalue", AUTH_TOKEN: "another-secret-value", HTTP_AUTHORIZATION: "Bearer abcdefghijkl" };
    const out = redactEnvValues("a supersecretvalue b another-secret-value c Bearer abcdefghijkl", env);
    for (const secret of Object.values(env)) assert.ok(!out.includes(secret), `${secret} -> ${out}`);
  }),
  "redact-endpoint-origin": check(() => {
    const url = "https://rpc.example/v2/supersecrettoken";
    const out = redactEnvValues(`rpc ${url} failed`, { SIC_RPC_URL: url });
    assert.match(out, /https:\/\/rpc\.example\/\[redacted\]/);
    assert.ok(!out.includes("supersecrettoken"), out);
  }),
  "redact-short-whole-token": check(() => {
    assert.equal(redactEnvValues("key abc but abcdef stays", { GITHUB_TOKEN: "abc" }), "key [redacted] but abcdef stays");
  }),

  // documented literals
  "documented-addresses-well-formed": check(() => {
    for (const [file, text] of DOCS) {
      for (const match of text.matchAll(/0x[0-9a-fA-F]+/g)) {
        const value = match[0];
        if (value.length < 42) continue;
        assert.match(value, /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/, `${file}: ${value} is not a 20- or 32-byte hex value`);
        if (value.length === 42) assert.ok(KNOWN_ADDRESSES.has(value), `${file}: unknown address ${value}`);
      }
    }
  }),
  "ci-steps": check(() => {
    for (const step of ["npm ci", "npm run typecheck", "npm test", "npm run build", "npm pack --dry-run"]) {
      assert.ok(CI_WORKFLOW.includes(step), `ci.yml does not run ${step}`);
    }
  }),

  // accepted risks: explicitly unverified, never guessed
  "mainnet-addresses-truth": acceptedRisk(
    "Live Base deployment addresses are external state (verified 2026-12-21); the test checks their shape, not their on-chain identity.",
  ),
  "mainnet-check-output": acceptedRisk(
    "The quoted mainnet:check output is a dated snapshot of a live chain read; it cannot be reproduced offline.",
  ),
  "demo-usdc-deltas": acceptedRisk(
    "Exact USDC deltas need Foundry + Anvil and the upstream checkout; npm run demo asserts them, not this offline unit suite.",
  ),
  "ci-green-node-24-26": acceptedRisk(
    "Green CI on GitHub is external state; the offline check only reads the workflow steps.",
  ),
};

const MARKERS = markerIds();

test("every claim marker has a machine check", () => {
  for (const [id, files] of MARKERS) {
    assert.ok(id in CLAIMS, `claim ${id} (${files.join(", ")}) has no check`);
  }
});

test("every registered claim is referenced by a marker", () => {
  for (const id of Object.keys(CLAIMS)) {
    assert.ok(MARKERS.has(id), `claim ${id} is registered but no doc carries its marker`);
  }
});

test("every accepted risk states a reason", () => {
  for (const [id, claim] of Object.entries(CLAIMS)) {
    if ("acceptedRisk" in claim) assert.ok(claim.acceptedRisk.length > 20, `${id} needs a real reason`);
  }
});

for (const [id, claim] of Object.entries(CLAIMS)) {
  test(`claim ${id}`, async () => {
    if ("acceptedRisk" in claim) return; // documented gap, asserted by the reason test above
    await claim.check();
  });
}
