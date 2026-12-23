/**
 * Bootstraps the demo prerequisites so a fresh clone can run `npm run demo`:
 * clones the upstream sic-escrow checkout into <repo>/work/upstream/sic-escrow
 * when it is missing and installs the Foundry dependencies pinned in its
 * foundry.lock. `forge install` alone is not enough: with a lockfile and an
 * empty lib/ it is a no-op, and it skips a partially populated lib/.
 * Idempotent: only missing pieces are installed.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  FOUNDRY_DEP_REPOS,
  REPO_ROOT,
  UPSTREAM_REPO,
  UPSTREAM_ROOT,
  assertPinned,
  missingDeps,
  parseFoundryLock,
  requireNode,
  requireTool,
  run,
  type FoundryDep,
} from "./agent-harness.js";

const lib = path.join(UPSTREAM_ROOT, "lib");
const lockPath = path.join(UPSTREAM_ROOT, "foundry.lock");

/** Installs one pinned dep with plain git: tag first (shallow), rev second, default branch as a last resort. */
async function installDep(dep: FoundryDep): Promise<void> {
  const url = FOUNDRY_DEP_REPOS[dep.name];
  const target = path.join(lib, dep.name);
  if (!url) {
    console.warn(`WARNING: no known repository for Foundry dependency "${dep.name}" (${target}); install it manually.`);
    return;
  }
  if (dep.tag) {
    const pin = dep.rev ? `${dep.tag} (${dep.rev})` : dep.tag;
    console.log(`installing ${dep.name}@${pin} - pinned by foundry.lock`);
    let cloned = false;
    try {
      await run("git", ["clone", "--depth", "1", "--branch", dep.tag, url, target], { timeoutMs: 600_000 });
      cloned = true;
    } catch {
      console.warn(`WARNING: could not clone ${dep.name} at tag ${dep.tag}; trying the pinned rev.`);
      rmSync(target, { recursive: true, force: true });
    }
    if (cloned) {
      // A tag can move: the checkout must match the rev the lock pins, not just the tag name.
      try {
        const { stdout } = await run("git", ["-C", target, "rev-parse", "HEAD"], { timeoutMs: 120_000 });
        assertPinned(dep, stdout);
      } catch (error) {
        rmSync(target, { recursive: true, force: true });
        throw error;
      }
      return;
    }
  }
  if (dep.rev) {
    console.log(`installing ${dep.name}@${dep.rev} - pinned by foundry.lock`);
    try {
      await run("git", ["clone", url, target], { timeoutMs: 600_000 });
      await run("git", ["-C", target, "checkout", dep.rev], { timeoutMs: 120_000 });
      return;
    } catch {
      rmSync(target, { recursive: true, force: true });
    }
  }
  console.warn(
    `WARNING: the foundry.lock pin for ${dep.name} could not be reproduced; installing the default branch instead (accepted risk, see README).`,
  );
  await run("git", ["clone", "--depth", "1", url, target], { timeoutMs: 600_000 });
}

requireNode();
await requireTool("git");

if (existsSync(UPSTREAM_ROOT)) {
  console.log(`upstream checkout already present (${UPSTREAM_ROOT})`);
} else {
  console.log(`cloning ${UPSTREAM_REPO} -> ${UPSTREAM_ROOT}`);
  await run("git", ["clone", "--depth", "1", UPSTREAM_REPO, UPSTREAM_ROOT], { cwd: REPO_ROOT, timeoutMs: 600_000 });
}

const deps = existsSync(lockPath) ? parseFoundryLock(JSON.parse(readFileSync(lockPath, "utf8"))) : [];
if (deps.length === 0) console.warn(`WARNING: no pinned Foundry dependencies found in ${lockPath}.`);
const missing = missingDeps(lib, deps);
if (missing.length === 0) {
  console.log(`demo prerequisites already present (${UPSTREAM_ROOT})`);
} else {
  for (const dep of missing) await installDep(dep);
  console.log("setup:demo done");
}
