// The demo harness is shared by demo.ts and demo-edge.ts; these tests pin the
// pieces that can be checked without Anvil or an MCP server: amount math,
// formatting, MCP result helpers, balance-delta assertions, transcript
// publishing and deploy-broadcast parsing.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  POSTER_MINT,
  TASK_AMOUNT,
  assertDeltas,
  assertNoFailures,
  assertPinned,
  callTool,
  createTranscript,
  describeRunFailure,
  encodeWord,
  expectExact,
  expectOk,
  expectRevert,
  expectTrue,
  feeOf,
  findRepoRoot,
  firstLine,
  fmt,
  missingDeps,
  missingUpstreamError,
  parseFoundryLock,
  portInUse,
  readDeployedAddresses,
  reasonMatches,
  requireNode,
  run,
  runDemo,
  transcriptStderrSink,
  type Balances,
  type RunOutput,
  type Transcript,
} from "../../scripts/agent-harness.js";
import { mockCaller } from "../mock.js";

const ARGV = ["node", "test"];

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sic-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Real transcript bookkeeping without console noise. */
function quiet(transcript: Transcript): Transcript {
  transcript.log = (line) => {
    transcript.lines.push(line);
  };
  return transcript;
}

function quietTranscript(dir: string, argv: readonly string[] = ARGV): Transcript {
  return quiet(
    createTranscript(
      {
        okOutcome: "OK",
        transcriptPath: path.join(dir, "demo.log"),
        svgPath: path.join(dir, "docs", "demo.svg"),
        svgTitle: "npm run demo - test",
      },
      argv,
    ),
  );
}

describe("harness amounts", () => {
  test("the 1 USDC task splits into the exact contract fee and worker net", () => {
    assert.equal(TASK_AMOUNT, 1_000_000n);
    assert.equal(feeOf(TASK_AMOUNT, 50n), 5_000n);
    assert.equal(TASK_AMOUNT - feeOf(TASK_AMOUNT, 50n), 995_000n);
    assert.equal(POSTER_MINT, 10_000_000_000n);
  });

  test("feeOf follows the fee bps it is given, not a constant", () => {
    assert.equal(feeOf(TASK_AMOUNT, 0n), 0n);
    assert.equal(feeOf(TASK_AMOUNT, 100n), 10_000n);
    assert.equal(feeOf(600_000n, 50n), 3_000n);
  });

  test("feeOf truncates a non-integer division like the contract (never rounds up)", () => {
    // 1_000_001 * 50 / 10_000 = 5000.005: floor keeps 5000, a ceil mutant would take 5001.
    assert.equal(feeOf(1_000_001n, 50n), 5_000n);
    // 999_999 * 50 / 10_000 = 4999.995
    assert.equal(feeOf(999_999n, 50n), 4_999n);
    // 1 unit of 1 bps is below one base unit: no fee at all.
    assert.equal(feeOf(1n, 1n), 0n);
  });

  test("fmt renders signed USDC with fixed six decimals", () => {
    assert.equal(fmt(0n), "0.000000");
    assert.equal(fmt(5_000n), "0.005000");
    assert.equal(fmt(-995_000n), "-0.995000");
    assert.equal(fmt(10_000_000_000n), "10000.000000");
  });

  test("firstLine trims the first line and tolerates CRLF and empty text", () => {
    assert.equal(firstLine("a\r\nb"), "a");
    assert.equal(firstLine("  x  \n"), "x");
    assert.equal(firstLine(""), "");
  });
});

describe("harness MCP helpers", () => {
  test("callTool forwards name and args and parses JSON output", async () => {
    const caller = mockCaller({ text: '{"taskId":"7"}', isError: false });
    const result = await callTool(caller, "sic_read_task", { taskId: "7" });
    assert.deepEqual(result.json, { taskId: "7" });
    assert.equal(result.isError, false);
    assert.deepEqual(caller.calls, [{ name: "sic_read_task", args: { taskId: "7" } }]);
  });

  test("callTool keeps non-JSON output as text with a null json", async () => {
    const result = await callTool(mockCaller({ text: "not json", isError: true }), "sic_config", {});
    assert.equal(result.text, "not json");
    assert.equal(result.json, null);
    assert.equal(result.isError, true);
  });

  test("expectOk refuses an error result and a non-JSON result", () => {
    assert.throws(() => expectOk("read", { text: "boom", isError: true, json: null }), /read failed: boom/);
    assert.throws(() => expectOk("read", { text: "plain", isError: false, json: null }), /non-JSON/);
    assert.deepEqual(expectOk("read", { text: "{}", isError: false, json: {} }), {});
  });

  test("expectRevert logs a decoded reason when the MCP exposes one", (t) => {
    const transcript = quietTranscript(tempDir(t));
    expectRevert(
      transcript,
      "claim own task",
      { text: "call failed in claimTask: reverted with reason: PosterCannotWork", isError: true, json: null },
      "claimTask",
      "PosterCannotWork",
    );
    assert.equal(transcript.lines.at(-1), "negative claim own task: reverted in claimTask with PosterCannotWork");
  });

  test("expectRevert throws when no revert reason is available", (t) => {
    const transcript = quietTranscript(tempDir(t));
    assert.throws(
      () =>
        expectRevert(
          transcript,
          "finalize early",
          { text: "call failed in finalizeTask", isError: true, json: null },
          "finalizeTask",
          "ReviewWindowNotElapsed",
        ),
      /no revert reason available/,
    );
    assert.throws(
      () => expectRevert(transcript, "n", { text: "reverted in refundTask", isError: true, json: null }, "finalizeTask", "X", "X"),
      /does not mention finalizeTask/,
    );
    assert.throws(
      () => expectRevert(transcript, "n", { text: "{}", isError: false, json: {} }, "finalizeTask", "X"),
      /expected a revert/,
    );
  });

  test("expectRevert accepts an independently verified reason and rejects a mismatch", (t) => {
    const transcript = quietTranscript(tempDir(t));
    expectRevert(
      transcript,
      "finalize early",
      { text: "The contract function \"finalizeTask\" reverted.", isError: true, json: null },
      "finalizeTask",
      "ReviewWindowNotElapsed",
      "ReviewWindowNotElapsed",
    );
    assert.equal(transcript.lines.at(-1), "negative finalize early: reverted in finalizeTask with ReviewWindowNotElapsed");
    assert.throws(
      () =>
        expectRevert(
          transcript,
          "n",
          { text: "The contract function \"finalizeTask\" reverted.", isError: true, json: null },
          "finalizeTask",
          "ReviewWindowNotElapsed",
          "InvalidStatus(2)",
        ),
      /reverted with InvalidStatus\(2\), expected ReviewWindowNotElapsed/,
    );
  });

  test("reasonMatches accepts the error name with decoded arguments", () => {
    assert.equal(reasonMatches("InvalidStatus", "InvalidStatus"), true);
    assert.equal(reasonMatches("InvalidStatus(2)", "InvalidStatus"), true);
    assert.equal(reasonMatches("NotArbiter", "InvalidStatus"), false);
    assert.equal(reasonMatches("InvalidStatus", "Invalid"), false);
  });

  test("encodeWord pads numbers left and fixed bytes right", () => {
    assert.equal(encodeWord(1n), `${"0".repeat(63)}1`);
    assert.equal(encodeWord("0x01"), `01${"0".repeat(62)}`);
    assert.throws(() => encodeWord(-1n), /negative/);
    assert.throws(() => encodeWord("12"), /0x-hex/);
    assert.throws(() => encodeWord(`0x${"f".repeat(65)}`), /32-byte word/);
  });

  test("expectExact and expectTrue record failures and keep logging", (t) => {
    const transcript = quietTranscript(tempDir(t));
    expectExact(transcript, "worker delta", 995_000n, 995_000n);
    expectExact(transcript, "escrow delta", 1n, 0n);
    expectTrue(transcript, "status accepted", false);
    assert.deepEqual(transcript.failures, ["escrow delta", "status accepted"]);
    assert.equal(transcript.lines[0], "assert worker delta: expected 0.995000 got 0.995000 OK");
    assert.equal(transcript.lines[1], "assert escrow delta: expected 0.000000 got 0.000001 FAIL");
    assert.equal(transcript.lines[2], "assert status accepted: FAIL");
  });

  test("assertNoFailures throws with every failed label", (t) => {
    const transcript = quietTranscript(tempDir(t));
    assertNoFailures(transcript);
    expectTrue(transcript, "first", false);
    expectTrue(transcript, "second", false);
    assert.throws(() => assertNoFailures(transcript), /Assertions failed: first, second/);
  });

  test("assertDeltas checks each signed delta and conservation", (t) => {
    const transcript = quietTranscript(tempDir(t));
    const start: Balances = { poster: 10n, worker: 0n, treasury: 0n, escrow: 0n };
    const end: Balances = { poster: 9n, worker: 1n, treasury: 0n, escrow: 0n };
    assertDeltas(transcript, start, end, { poster: -1n, worker: 1n, treasury: 0n, escrow: 0n });
    assert.deepEqual(transcript.failures, []);
    assertDeltas(transcript, start, end, { poster: -2n, worker: 1n, treasury: 0n, escrow: 0n });
    assert.deepEqual(transcript.failures, ["poster delta"]);
  });
});

describe("run()", () => {
  test("a timeout names the stage and keeps the collected output", async () => {
    await assert.rejects(
      () =>
        run(process.execPath, ["-e", "console.log('partial out'); console.error('partial err'); setTimeout(() => {}, 60000)"], {
          timeoutMs: 1_000,
          stage: "slow stage",
        }),
      (error: Error) => {
        assert.match(error.message, /slow stage \(.*-e/);
        assert.match(error.message, /timed out after 1000 ms/);
        assert.doesNotMatch(error.message, /exited with -1/);
        assert.match(error.message, /partial err/, "the stderr collected before the kill is kept");
        return true;
      },
    );
  });

  test("a normal run still resolves with its output", async () => {
    const { stdout, stderr } = await run(process.execPath, ["-e", "console.log('out'); console.error('err')"], { timeoutMs: 30_000 });
    assert.match(stdout, /out/);
    assert.match(stderr, /err/);
  });

  test("a spawn failure keeps the output collected so far", () => {
    const timeout: RunOutput = { code: -1, stdout: "console line", stderr: "", timedOut: true };
    assert.match(describeRunFailure("forge deploy (forge script)", timeout, 600_000), /forge deploy \(forge script\) timed out after 600000 ms/);
    assert.match(describeRunFailure("forge deploy (forge script)", timeout, 600_000), /console line/);
    const spawnFailure: RunOutput = { code: -1, stdout: "chunk before the error", stderr: "warn", spawnError: "spawn nope ENOENT" };
    const message = describeRunFailure("nope", spawnFailure);
    assert.match(message, /nope failed to run: spawn nope ENOENT/);
    assert.match(message, /chunk before the error|warn/);
    const killed: RunOutput = { code: -1, stdout: "", stderr: "", signal: "SIGKILL" };
    assert.match(describeRunFailure("worker", killed), /worker was killed by SIGKILL/);
    assert.match(describeRunFailure("worker", { code: 3, stdout: "oops", stderr: "" }), /worker exited with 3\noops/);
  });
});

describe("missing prerequisites", () => {
  test("the missing upstream checkout points at setup:demo", () => {
    assert.match(missingUpstreamError().message, /npm run setup:demo/);
    assert.match(missingUpstreamError("C:\\demo\\upstream").message, /C:\\demo\\upstream/);
  });
});

describe("readDeployedAddresses", () => {
  const USDC = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const ESCROW = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

  function broadcast(root: string, transactions: unknown[]): void {
    const dir = path.join(root, "broadcast", "DeployLocal.s.sol", "31337");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "run-latest.json"), JSON.stringify({ transactions }));
  }

  test("reads MockUSDC and SICEscrow from the latest broadcast", (t) => {
    const root = tempDir(t);
    broadcast(root, [
      { transactionType: "CREATE", contractName: "MockUSDC", contractAddress: USDC },
      { transactionType: "CALL", contractName: "SICEscrow" },
      { transactionType: "CREATE", contractName: "SICEscrow", contractAddress: ESCROW },
    ]);
    assert.deepEqual(readDeployedAddresses(root), { usdc: USDC, escrow: ESCROW });
  });

  test("fails loudly when the broadcast is missing or incomplete", (t) => {
    const root = tempDir(t);
    assert.throws(() => readDeployedAddresses(root), /No deploy broadcast/);
    broadcast(root, [{ transactionType: "CREATE", contractName: "MockUSDC", contractAddress: USDC }]);
    assert.throws(() => readDeployedAddresses(root), /missing MockUSDC or SICEscrow/);
  });
});

describe("findRepoRoot (standalone vs monorepo)", () => {
  test("a standalone clone roots at the package directory", (t) => {
    const root = tempDir(t);
    mkdirSync(path.join(root, ".git"));
    assert.equal(findRepoRoot(root), root);
  });

  test("a monorepo checkout roots at the top-level checkout, not the package", (t) => {
    const root = tempDir(t);
    mkdirSync(path.join(root, ".git"));
    const pkg = path.join(root, "local", "integrations", "elizaos");
    mkdirSync(pkg, { recursive: true });
    assert.equal(findRepoRoot(pkg), root);
  });

  test("nothing above is a checkout: fall back to the start directory", (t) => {
    const dir = tempDir(t);
    assert.equal(findRepoRoot(dir, () => false), dir);
  });

  test("a .git file (worktree) is a checkout marker too", (t) => {
    const root = tempDir(t);
    writeFileSync(path.join(root, ".git"), "gitdir: elsewhere\n");
    const nested = path.join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    assert.equal(findRepoRoot(nested), root);
  });
});

describe("setup:demo pinned dependencies", () => {
  test("parseFoundryLock reads tag objects, revs and plain strings", () => {
    const lock = {
      "lib/forge-std": { tag: { name: "v1.11.0", rev: "8e40513d678f392f398620b3ef2b418648b33e89" } },
      "lib/openzeppelin-contracts": { rev: "e4f70216d759d8e6a64144a9e1f7bbeed78e7079" },
      "lib/other": "v2.0.1",
    };
    assert.deepEqual(parseFoundryLock(lock), [
      { name: "forge-std", tag: "v1.11.0", rev: "8e40513d678f392f398620b3ef2b418648b33e89" },
      { name: "openzeppelin-contracts", rev: "e4f70216d759d8e6a64144a9e1f7bbeed78e7079" },
      { name: "other", tag: "v2.0.1" },
    ]);
  });

  test("parseFoundryLock tolerates a missing or malformed lock", () => {
    assert.deepEqual(parseFoundryLock(null), []);
    assert.deepEqual(parseFoundryLock("nope"), []);
    assert.deepEqual(parseFoundryLock({ "lib/x": {} }), [{ name: "x" }]);
  });

  test("missingDeps completes a partially populated lib/ instead of skipping it", (t) => {
    const lib = path.join(tempDir(t), "lib");
    mkdirSync(path.join(lib, "forge-std"), { recursive: true });
    writeFileSync(path.join(lib, "forge-std", "foundry.txt"), "present");
    mkdirSync(path.join(lib, "openzeppelin-contracts"), { recursive: true }); // present but empty
    mkdirSync(path.join(lib, "interrupted", ".git"), { recursive: true }); // only .git: interrupted install
    const deps = [{ name: "forge-std" }, { name: "openzeppelin-contracts" }, { name: "interrupted" }, { name: "missing" }];
    assert.deepEqual(
      missingDeps(lib, deps).map((dep) => dep.name),
      ["openzeppelin-contracts", "interrupted", "missing"],
    );
  });

  test("assertPinned enforces the locked rev, not just the tag name", () => {
    const rev = "8e40513d678f392f398620b3ef2b418648b33e89";
    assertPinned({ name: "forge-std", tag: "v1.11.0", rev }, `${rev}\n`);
    assertPinned({ name: "forge-std", tag: "v1.11.0", rev }, rev.toUpperCase());
    assertPinned({ name: "unpinned" }, "whatever");
    assert.throws(
      () => assertPinned({ name: "forge-std", rev }, "1111111111111111111111111111111111111111"),
      /Foundry dependency forge-std is checked out at 1111111111111111111111111111111111111111, but foundry\.lock pins 8e40513d678f392f398620b3ef2b418648b33e89\./,
    );
  });
});

describe("requireNode", () => {
  test("accepts this runtime and refuses an impossible floor", () => {
    requireNode(24);
    assert.throws(() => requireNode(999), /Node\.js >= 999 is required/);
  });

  test("the Node floor is enforced at install time too (engine-strict)", () => {
    // engines.node only warns by default; .npmrc makes npm ci/install refuse.
    const npmrc = readFileSync(new URL("../../.npmrc", import.meta.url), "utf8");
    assert.match(npmrc, /^engine-strict=true$/m);
  });
});

describe("portInUse", () => {
  test("detects a listening server and a released port", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    assert.equal(await portInUse(port), true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(await portInUse(port), false);
  });
});

describe("transcript publishing", () => {
  test("a passing outcome writes the transcript with its outcome line and the SVG", (t) => {
    const dir = tempDir(t);
    const transcript = quietTranscript(dir);
    transcript.log("line one");
    transcript.flush("OK");
    assert.equal(readFileSync(path.join(dir, "demo.log"), "utf8"), "line one\noutcome: OK\n");
    const svg = readFileSync(path.join(dir, "docs", "demo.svg"), "utf8");
    assert.ok(svg.includes("npm run demo - test"));
    assert.ok(svg.includes("line one"));
  });

  test("a failed outcome never overwrites the tracked artifacts", (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, "demo.log"), "GOOD RUN\n");
    const transcript = quietTranscript(dir);
    transcript.log("bad run");
    transcript.flush("FAILED: boom");
    assert.equal(readFileSync(path.join(dir, "demo.log"), "utf8"), "GOOD RUN\n");
    assert.equal(existsSync(path.join(dir, "docs", "demo.svg")), false);
  });

  test("--no-write keeps the artifacts untouched even on success", (t) => {
    const dir = tempDir(t);
    const transcript = quietTranscript(dir, ["node", "test", "--no-write"]);
    transcript.flush("OK");
    assert.equal(existsSync(path.join(dir, "demo.log")), false);
  });

  test("a failed outcome leaves a .failed.log with the outcome, and never touches the tracked files", (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, "demo.log"), "GOOD RUN\n");
    const transcript = quietTranscript(dir);
    transcript.log("bad run line");
    transcript.flush("FAILED: boom");
    assert.equal(readFileSync(path.join(dir, "demo.log"), "utf8"), "GOOD RUN\n");
    const failed = readFileSync(path.join(dir, "demo.log.failed.log"), "utf8");
    assert.match(failed, /bad run line/);
    assert.match(failed, /outcome: FAILED: boom/);
  });

  test("MCP child stderr becomes transcript lines and reaches the flushed file", (t) => {
    const dir = tempDir(t);
    const transcript = quietTranscript(dir);
    transcriptStderrSink(transcript)("[mcp poster] signing failed\n[mcp poster] second\n");
    assert.deepEqual(transcript.lines, ["[mcp poster] signing failed", "[mcp poster] second"]);
    transcript.flush("OK");
    assert.match(readFileSync(path.join(dir, "demo.log"), "utf8"), /\[mcp poster\] signing failed\n\[mcp poster\] second\n/);
  });
});

describe("runDemo", () => {
  test("a passing body publishes and exits 0; a failing body exits 1 and publishes nothing", async (t) => {
    const dir = tempDir(t);
    const previous = process.exitCode;
    t.after(() => {
      process.exitCode = previous;
    });

    await runDemo(quietTranscript(dir), async () => {});
    assert.equal(process.exitCode, 0);
    assert.match(readFileSync(path.join(dir, "demo.log"), "utf8"), /outcome: OK\n$/);

    await runDemo(quietTranscript(dir), async () => {
      throw new Error("boom\nsecond line");
    });
    assert.equal(process.exitCode, 1);
    assert.match(readFileSync(path.join(dir, "demo.log"), "utf8"), /outcome: OK\n$/);
  });
});
