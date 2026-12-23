// Consumer smoke as a test: the package must work as an installed dependency,
// not only in the dev checkout. scripts/qc/install-check.mjs packs the plugin,
// installs it with sic-escrow-mcp in a clean temp project and starts the MCP
// service through the public API; this test only asserts that scenario passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

test("packed plugin starts the MCP service in a clean consumer project", { timeout: 15 * 60 * 1000 }, () => {
  const result = spawnSync(process.execPath, ["scripts/qc/install-check.mjs"], {
    cwd: packageRoot,
    stdio: "inherit",
  });
  assert.equal(result.status, 0, "install-check must exit 0 (pack -> install -> import -> start)");
});
