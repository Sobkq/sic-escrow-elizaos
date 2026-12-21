// Guard test: the plugin never sets the mainnet flag, the write flag or a
// private key from its own constants. Those come from the MCP server's
// environment only; the plugin just forwards env unchanged.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sicMcpServerParams } from "../src/mcp.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const GUARDED = ["SIC_MAINNET", "SIC_PRIVATE_KEY", "SIC_MCP_ALLOW_WRITES"] as const;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

function withoutEnv<T>(run: () => T): T {
  const saved = GUARDED.map((name) => [name, process.env[name]] as const);
  for (const name of GUARDED) delete process.env[name];
  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value !== undefined) process.env[name] = value;
    }
  }
}

describe("mainnet / key / write-flag guard", { concurrency: false }, () => {
  test("stdio params inject no SIC_MAINNET, SIC_PRIVATE_KEY or SIC_MCP_ALLOW_WRITES on their own", () => {
    withoutEnv(() => {
      const params = sicMcpServerParams({ env: {} });
      for (const name of GUARDED) assert.equal(params.env?.[name], undefined, name);
    });
  });

  test("env-only: values supplied by the caller's environment pass through unchanged", () => {
    const params = sicMcpServerParams({ env: { SIC_MAINNET: "true", SIC_MCP_ALLOW_WRITES: "true", SIC_PRIVATE_KEY: "test-value" } });
    assert.equal(params.env?.SIC_MAINNET, "true");
    assert.equal(params.env?.SIC_MCP_ALLOW_WRITES, "true");
    assert.equal(params.env?.SIC_PRIVATE_KEY, "test-value");
  });

  test("no source file assigns a guarded env var or embeds a 32-byte key", () => {
    const files = sourceFiles(SRC);
    assert.ok(files.length >= 10, "expected the plugin sources");
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      assert.doesNotMatch(text, /process\.env\.SIC_(MAINNET|PRIVATE_KEY|MCP_ALLOW_WRITES)\s*=[^=]/, file);
      assert.doesNotMatch(text, /0x[0-9a-fA-F]{64}/, file);
    }
  });
});
