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
  FEE,
  POSTER_MINT,
  TASK_AMOUNT,
  WORKER_NET,
  assertDeltas,
  assertNoFailures,
  callTool,
  createTranscript,
  expectExact,
  expectOk,
  expectRevert,
  expectTrue,
  firstLine,
  fmt,
  portInUse,
  readDeployedAddresses,
  runDemo,
  setupSteps,
  type Balances,
  type Transcript,
} from "../scripts/agent-harness.js";
import { mockCaller } from "./mock.js";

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
    assert.equal(FEE, 5_000n);
    assert.equal(WORKER_NET, 995_000n);
    assert.equal(POSTER_MINT, 10_000_000_000n);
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

  test("expectRevert accepts a revert without a decoded reason and rejects a wrong function", (t) => {
    const transcript = quietTranscript(tempDir(t));
    expectRevert(
      transcript,
      "finalize early",
      { text: "call failed in finalizeTask", isError: true, json: null },
      "finalizeTask",
      "ReviewWindowNotElapsed",
    );
    assert.match(transcript.lines.at(-1) ?? "", /MCP exposes no reason; contract cause: ReviewWindowNotElapsed/);
    assert.throws(
      () => expectRevert(transcript, "n", { text: "reverted in refundTask", isError: true, json: null }, "finalizeTask", "X"),
      /does not mention finalizeTask/,
    );
    assert.throws(
      () => expectRevert(transcript, "n", { text: "{}", isError: false, json: {} }, "finalizeTask", "X"),
      /expected a revert/,
    );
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

describe("setupSteps (setup:demo bootstrap)", () => {
  test("only what is missing is bootstrapped", () => {
    assert.deepEqual(setupSteps(true, 3), []);
    assert.deepEqual(setupSteps(true, 0), ["forge-install"]);
    assert.deepEqual(setupSteps(false, 0), ["clone", "forge-install"]);
    assert.deepEqual(setupSteps(false, 2), ["clone"]);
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
