/**
 * Bootstraps the demo prerequisites so a fresh clone can run `npm run demo`:
 * clones the upstream sic-escrow checkout into work/upstream/sic-escrow when it
 * is missing and installs its Foundry dependencies (forge install) when lib/ is
 * empty. Idempotent: does nothing when both are already present.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, run, setupSteps, UPSTREAM_REPO, UPSTREAM_ROOT } from "./agent-harness.js";

const lib = path.join(UPSTREAM_ROOT, "lib");
const libEntries = () => (existsSync(lib) ? readdirSync(lib).length : 0);

const steps = setupSteps(existsSync(UPSTREAM_ROOT), libEntries());
if (steps.length === 0) {
  console.log(`demo prerequisites already present (${UPSTREAM_ROOT})`);
} else {
  for (const step of steps) {
    if (step === "clone") {
      console.log(`cloning ${UPSTREAM_REPO} -> ${UPSTREAM_ROOT}`);
      await run("git", ["clone", "--depth", "1", UPSTREAM_REPO, UPSTREAM_ROOT], { cwd: REPO_ROOT, timeoutMs: 600_000 });
    } else {
      console.log("installing upstream Foundry dependencies (forge install)");
      await run("forge", ["install"], { cwd: UPSTREAM_ROOT, timeoutMs: 900_000 });
    }
  }
  console.log("setup:demo done");
}
