// docs-as-code: every checkable claim in README.md / SECURITY.md / docs/*.md
// carries a `<!-- claim: ID -->` marker and has a machine check here (a
// constant, a limit, a real guarded call - never a comparison against the doc
// text). A marker without a check fails; so does a check no marker references.
// Claims that cannot be verified offline are registered as accepted risks
// with a reason, never silently trusted.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { McpToolCaller } from "../src/mcp.js";
import { DEFAULT_MCP_TIMEOUT_MS, MAX_TIMER_MS, mcpChildEnv, mcpTimeoutMs, SIC_MCP_PACKAGE, sicMcpEntry, sicMcpServerParams } from "../src/mcp.js";
import {
  BASE_MAINNET_CHAIN_ID,
  DEFAULT_MAX_TASK_USDC,
  DEFAULT_MAX_TOTAL_USDC,
  DEFAULT_RPC_TIMEOUT_MS,
  SIC_TOOL_NAMES,
  SIC_WRITE_TOOL_NAMES,
  guardedCall,
  redactEnvValues,
  rpcChainId,
  rpcTimeoutMs,
  spendCapBaseUnits,
  totalSpendCapBaseUnits,
  SpendTracker,
} from "../src/guards.js";
import { sicSettingsFromRuntime } from "../src/service.js";
import { createSicPlugin, type SicPluginRole } from "../src/plugin.js";
import { DEFAULT_LOCK_TIMEOUT_MS, lockTimeoutMs } from "../src/guards/spend.js";
import { mainnetCallerOptions } from "../scripts/mainnet-check.js";
import { expectRevert } from "../scripts/agent-harness.js";
import { transcriptToSvg } from "../scripts/render-svg.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC_FILES = [
  "README.md",
  "SECURITY.md",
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
  files?: string[];
  repository?: { url?: string };
  scripts?: Record<string, string>;
};
const CI_WORKFLOW = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");

/**
 * The workflow's actual `run:` commands, comments stripped: a commented-out
 * step is not a step (the old check matched text anywhere in the file).
 */
function ciRunCommands(workflow: string): string[] {
  const lines = workflow.split(/\r?\n/);
  const commands: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/(^|\s)#.*$/, "");
    const match = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(line);
    if (!match) continue;
    const indent = match[1].length;
    const value = match[2].trim();
    if (/^[|>][-+]?$/.test(value)) {
      // Block scalar: every following line indented deeper is part of the command.
      const block: string[] = [];
      for (index++; index < lines.length; index++) {
        const next = lines[index];
        if (next.trim() === "") {
          block.push("");
          continue;
        }
        if (next.length - next.trimStart().length <= indent) {
          index--;
          break;
        }
        block.push(next.trim());
      }
      commands.push(block.join("\n"));
    } else {
      commands.push(value.replace(/^['"]|['"]$/g, ""));
    }
  }
  return commands;
}

const CI_COMMANDS = ciRunCommands(CI_WORKFLOW);

/** XML entities used by the SVG renderer, unescaped when its title is read back. */
function unescapeXml(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (all, name: string) => named[name] ?? all);
}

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
  "mainnet-chain-id-8453": check(async () => {
    assert.equal(BASE_MAINNET_CHAIN_ID, 8453);
    // The documented gate is behaviour, not the constant: a write on chain 8453
    // without the opt-in is refused before the MCP call, with it the same call
    // goes through, and another chain needs no opt-in.
    const call = callerOf(async () => ({ text: JSON.stringify({ dryRun: true }), isError: false }));
    await assert.rejects(() => guardedCall(call, "sic_post_task", ONE_USDC, { env: {}, chainId: async () => 8453 }), /SIC_MAINNET=true/);
    const allowed = await guardedCall(call, "sic_post_task", ONE_USDC, { env: { SIC_MAINNET: "true" }, chainId: async () => 8453 });
    assert.equal(allowed.isError, false);
    await guardedCall(call, "sic_post_task", ONE_USDC, { env: {}, chainId: async () => 31337 });
  }),
  "mcp-timeout-60s": check(() => {
    assert.equal(DEFAULT_MCP_TIMEOUT_MS, 60_000);
    assert.equal(mcpTimeoutMs({}), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "not-a-number" }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "1500" }), 1500);
    // The boundary is behaviour, not prose: the last delay setTimeout can
    // represent is accepted. A value above the Node timer limit would fire
    // after 1 ms and disable the timeout, so it falls back to the safe default
    // instead of being passed to setTimeout.
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: String(MAX_TIMER_MS) }), MAX_TIMER_MS);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: String(MAX_TIMER_MS + 1) }), 60_000);
  }),
  "rpc-timeout-15s": check(async () => {
    assert.equal(DEFAULT_RPC_TIMEOUT_MS, 15_000);
    assert.equal(rpcTimeoutMs({}), 15_000);
    // Unusable values keep the safe default; a value above the Node timer limit
    // would otherwise fire after 1 ms and disable the timeout net.
    for (const raw of ["not-a-number", "0", "-5", "2147483648"]) {
      assert.equal(rpcTimeoutMs({ SIC_RPC_TIMEOUT_MS: raw }), 15_000, raw);
    }
    assert.equal(rpcTimeoutMs({ SIC_RPC_TIMEOUT_MS: "2147483647" }), 2_147_483_647, "the last representable delay");
    assert.equal(rpcTimeoutMs({ SIC_RPC_TIMEOUT_MS: "2500" }), 2_500, "a valid value overrides the default");
    // A direct caller cannot hand the timer a delay it cannot represent either.
    const fetchImpl = (async () => new Response(JSON.stringify({ result: "0x2105" }), { status: 200 })) as unknown as typeof fetch;
    assert.equal(await rpcChainId("https://rpc.example", fetchImpl, Number.POSITIVE_INFINITY), 8453);
    assert.equal(await rpcChainId("https://rpc.example", fetchImpl, Number.NaN), 8453);
  }),
  "lock-timeout-35s": check(() => {
    assert.equal(DEFAULT_LOCK_TIMEOUT_MS, 35_000);
    assert.equal(lockTimeoutMs({}), 35_000);
    for (const raw of ["not-a-number", "0", "-5"]) assert.equal(lockTimeoutMs({ SIC_LOCK_TIMEOUT_MS: raw }), 35_000, raw);
    assert.equal(lockTimeoutMs({ SIC_LOCK_TIMEOUT_MS: "2500" }), 2_500);
  }),
  "node-floor-24": check(() => assert.equal(PACKAGE_JSON.engines?.node, ">=24")),
  "private-key-not-from-settings": check(() => {
    // Character settings are plugin config: a signing key there is ignored.
    const key = `0x${"ab".repeat(32)}`;
    const settings: Record<string, string> = { SIC_PRIVATE_KEY: key, SIC_RPC_URL: "http://127.0.0.1:8545" };
    const runtime = {
      character: { settings },
      getSetting: (name: string) => settings[name] ?? null,
    } as unknown as Parameters<typeof sicSettingsFromRuntime>[0];
    assert.deepEqual(sicSettingsFromRuntime(runtime), { SIC_RPC_URL: "http://127.0.0.1:8545" });
  }),
  "mcp-pinned-010": check(() => assert.equal(PACKAGE_JSON.dependencies?.["sic-escrow-mcp"], "0.1.0")),
  "npx-sic-escrow-mcp": check(() => {
    // The bounty rules ask for the literal command; it must also name the
    // package the plugin really installs (its bin resolves in node_modules).
    const commands = [...(DOCS.get("README.md") ?? "").matchAll(/\bnpx\s+-y\s+(\S+)/g)].map((match) => match[1]);
    assert.ok(commands.length > 0, "README.md must show `npx -y sic-escrow-mcp`");
    for (const name of commands) assert.equal(name, SIC_MCP_PACKAGE, `README.md runs npx ${name}, not ${SIC_MCP_PACKAGE}`);
    const entry = sicMcpEntry();
    assert.ok(existsSync(entry), `the npx package's bin must be installed: ${entry}`);
  }),
  "mainnet-check-npx": check(() => {
    // `sicMcpServerParams` defaults command to process.execPath: flags built
    // for npx (-y, package) must never be handed to node.
    const params = sicMcpServerParams(mainnetCallerOptions({ SIC_RPC_URL: "http://127.0.0.1:8545" }));
    const expectedNpx = process.platform === "win32" ? "npx.cmd" : "npx";
    assert.equal(params.command, expectedNpx);
    assert.notEqual(params.command, process.execPath);
    assert.deepEqual(params.args, ["-y", `sic-escrow-mcp@${PACKAGE_JSON.dependencies?.["sic-escrow-mcp"]}`]);
    // The documented command must carry the pin too: a bare package name in
    // docs/usage.md would install whatever latest is at the time.
    const shown = [...(DOCS.get("docs/usage.md") ?? "").matchAll(/\bnpx\s+-y\s+([^\s`]+)/g)].map((match) => match[1]);
    assert.ok(shown.length > 0, "docs/usage.md must show the mainnet npx command");
    for (const command of shown) assert.equal(command, `sic-escrow-mcp@${PACKAGE_JSON.dependencies?.["sic-escrow-mcp"]}`);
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
  "iserror-wins-over-dryrun": check(async () => {
    // The body claims a dry run, but the call failed: isError is read first, so
    // the amount stays counted - a failed call's body is no proof of no-send.
    const spend = new SpendTracker({});
    const result = await guardedCall(
      callerOf(async () => ({ text: JSON.stringify({ dryRun: true }), isError: true })),
      "sic_post_task",
      ONE_USDC,
      { ...GUARDED_ENV, spend },
    );
    assert.equal(spend.total, 1_000_000n);
    assert.match(result.text, /unknown/);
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
  "proxy-env-forwarded": check(() => {
    // A proxy is how a locked-down network reaches the RPC, so the child gets
    // it - but never NODE_TLS_REJECT_UNAUTHORIZED, and a proxy URL is redacted
    // like any endpoint (a proxy password is a secret).
    const child = mcpChildEnv({
      HTTP_PROXY: "http://proxy.example:3128",
      HTTPS_PROXY: "http://proxy.example:3128",
      NO_PROXY: "localhost",
      NODE_EXTRA_CA_CERTS: "ca.pem",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    });
    assert.equal(child.HTTP_PROXY, "http://proxy.example:3128");
    assert.equal(child.HTTPS_PROXY, "http://proxy.example:3128");
    assert.equal(child.NO_PROXY, "localhost");
    assert.equal(child.NODE_EXTRA_CA_CERTS, "ca.pem");
    assert.equal(child.NODE_TLS_REJECT_UNAUTHORIZED, undefined, "disabling TLS verification is never forwarded");
    const proxy = "http://user:pass@proxy.example:8080/path?token=x";
    assert.equal(redactEnvValues(`via ${proxy}`, { HTTPS_PROXY: proxy }), "via http://proxy.example:8080/[redacted]");
  }),
  "redact-short-whole-token": check(() => {
    assert.equal(redactEnvValues("key abc but abcdef stays", { GITHUB_TOKEN: "abc" }), "key [redacted] but abcdef stays");
  }),

  // package contents
  "readme-tarball-files": check(() => {
    // npm publishes exactly files[] (plus the always-included package.json):
    // a README list that drifts from the manifest promises docs that are not shipped.
    const line = (DOCS.get("README.md") ?? "").split(/\r?\n/).find((text) => text.includes("lists the tarball:")) ?? "";
    const match = /lists the tarball: (.+?)\.\s/.exec(line);
    assert.ok(match, "README.md must state what `npm pack --dry-run` lists");
    const listed = [...match[1].matchAll(/`([^`]+)`/g)].map((entry) => entry[1].replace(/\/$/, ""));
    const manifest = (PACKAGE_JSON.files ?? []).map((entry) => entry.replace(/\/$/, ""));
    assert.deepEqual(listed, manifest, "README.md tarball list must equal package.json files[]");
  }),
  "prepack-builds": check(() => {
    // npm runs prepack before packing/publishing: without it a stale dist/ ships silently.
    assert.equal(PACKAGE_JSON.scripts?.prepack, "npm run build");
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
    const required = ["npm ci", "npm run typecheck", "npm test", "npm run test:invariants", "npm run build", "npm pack --dry-run", "npm run test:consumer"];
    for (const step of required) {
      const found = CI_COMMANDS.some((command) =>
        command.split(/\r?\n/).some((line) => line.trim() === step || line.trim().startsWith(`${step} `)),
      );
      assert.ok(found, `ci.yml has no run step for ${step}`);
    }
    // A step that names a missing script is still a broken claim.
    assert.ok(PACKAGE_JSON.scripts?.["test:invariants"], "package.json must define test:invariants");
  }),
  "demo-transcript-format": check(() => {
    // A committed transcript is a passing run of the *current* harness, so a
    // stale artifact cannot survive: every negative line must be exactly what
    // expectRevert logs today, and only a passing run is published. The old
    // "(MCP exposes no reason; contract cause: ...)" format fails here.
    const negativeLine = (label: string, fn: string, reason: string): string => {
      const lines: string[] = [];
      expectRevert(
        { lines, failures: [], okOutcome: "", log: (line) => lines.push(line), flush: () => {} },
        label,
        { text: `The contract function "${fn}" reverted.`, isError: true, json: null },
        fn,
        reason,
        reason,
      );
      return lines[0];
    };
    for (const { transcript, outcome } of [
      { transcript: "logs/demo-transcript.log", outcome: "ALL ASSERTIONS PASSED" },
      { transcript: "logs/demo-edge-transcript.log", outcome: "ALL EDGE SCENARIOS PASSED" },
    ]) {
      const lines = readFileSync(path.join(ROOT, transcript), "utf8").split(/\r?\n/);
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      assert.equal(lines[lines.length - 1], `outcome: ${outcome}`, `${transcript}: only a passing run is published`);
      for (const line of lines) {
        if (line.startsWith("assert ")) assert.ok(line.endsWith(" OK"), `${transcript}: failed assertion in a committed transcript: ${line}`);
        if (!line.startsWith("negative ")) continue;
        const match = /^negative (.+): reverted in (\w+) with (\S+)$/.exec(line);
        assert.ok(match, `${transcript}: negative line is not in the current harness format: ${line}`);
        assert.match(match[3], /^[A-Za-z_][A-Za-z0-9_]*(\(\d+\))?$/, `${transcript}: revert reason ${match[3]}`);
        assert.equal(line, negativeLine(match[1], match[2], match[3]), `${transcript}: regenerate it with npm run demo / demo:edge`);
      }
    }
  }),
  "demo-svg-fresh": check(() => {
    // The SVGs are rendered from the committed transcripts, so freshness is
    // checkable offline. The title is read back from the SVG, so renaming a
    // demo is not a false alarm - but a transcript or renderer change is.
    for (const { transcript, svg } of [
      { transcript: "logs/demo-transcript.log", svg: "docs/demo.svg" },
      { transcript: "logs/demo-edge-transcript.log", svg: "docs/demo-edge.svg" },
    ]) {
      const committed = readFileSync(path.join(ROOT, svg), "utf8").replace(/\r\n/g, "\n");
      const lines = readFileSync(path.join(ROOT, transcript), "utf8").split(/\r?\n/);
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      const title = /<text x="76" y="22\.5" fill="#9da5b4">([^<]*)<\/text>/.exec(committed)?.[1];
      const expected = transcriptToSvg(lines, title === undefined ? {} : { title: unescapeXml(title) });
      assert.equal(committed, expected, `${svg} is stale: regenerate it from ${transcript} with npm run svg`);
    }
  }),

  // security policy
  "security-advisory-url": check(() => {
    // The report channel must be the repo the package actually lives in.
    const repository = PACKAGE_JSON.repository?.url ?? "";
    const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(repository);
    assert.ok(match, `package.json repository is not a GitHub URL: ${repository}`);
    const expected = `https://github.com/${match[1]}/${match[2]}/security/advisories/new`;
    assert.ok((DOCS.get("SECURITY.md") ?? "").includes(expected), `SECURITY.md must point at ${expected}`);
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
  "security-supported-versions": acceptedRisk(
    "Whether an npm release exists is external state: the doc says none yet (README: not published). Re-check when publishing.",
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
